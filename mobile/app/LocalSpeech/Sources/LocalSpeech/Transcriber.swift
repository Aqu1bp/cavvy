import Foundation
import whisper

public struct SpeechPart: Sendable {
    public let text: String
    public let language: String
    public let replaces: Int?

    public init(text: String, language: String, replaces: Int? = nil) {
        self.text = text
        self.language = language
        self.replaces = replaces
    }
}

/// One context per recording, isolated from whatever comes next. A cancel must also
/// reach whisper_full while it is running, without waiting for the actor to return.
private final class StopFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    var set: Bool { lock.withLock { stopped } }
    func cancel() { lock.withLock { stopped = true } }
}

public actor Transcriber {
    // A cancelled encoder can finish its current native call before it sees
    // the stop flag. Do not load a second model on top of it in that interval.
    private static let lane = DispatchSerialQueue(label: "dev.cavvy.speech", qos: .userInitiated)
    public nonisolated var unownedExecutor: UnownedSerialExecutor { Self.lane.asUnownedSerialExecutor() }

    public static let sampleRate = 16_000
    public static let languages: [String] = (0...whisper_lang_max_id()).compactMap { i in
        whisper_lang_str(i).map { String(cString: $0) }
    }

    private let pack: SpeechPack
    private let language: String
    private let quiet: Bool
    nonisolated private let stop = StopFlag()
    private var context: OpaquePointer?
    private var detector: OpaquePointer?

    public init(pack: SpeechPack = .init(), language: String = "auto", quiet: Bool = false) {
        self.pack = pack
        self.language = language
        self.quiet = quiet
    }

    deinit {
        if let context { whisper_free(context) }
        if let detector { whisper_vad_free(detector) }
    }

    public nonisolated func cancel() { stop.cancel() }

    private func check() throws {
        if stop.set || Task.isCancelled { throw CancellationError() }
    }

    private func load() throws {
        guard context == nil else { return }
        guard pack.installed else { throw SpeechFailure.missingModel }
        guard language == "auto" || Self.languages.contains(language) else { throw SpeechFailure.decode }
        whisper_log_set({ _, _, _ in }, nil)
        if !quiet && detector == nil {
            var vad = whisper_vad_default_context_params()
            vad.use_gpu = false
            vad.n_threads = 1
            detector = whisper_vad_init_from_file_with_params(pack.vad.path, vad)
            guard detector != nil else { throw SpeechFailure.engine }
        }
        try check()
        var params = whisper_context_default_params()
        #if targetEnvironment(simulator)
        // MTLSimDevice traps in ggml_metal_buffer_set_tensor on this model.
        // The simulated device must never try to map it into GPU buffers.
        params.use_gpu = false
        #endif
        context = whisper_init_from_file_with_params(pack.model.path, params)
        guard context != nil else { throw SpeechFailure.engine }
    }

    private func voice(_ detector: OpaquePointer, _ samples: [Float]) throws -> Bool {
        let n = samples.count
        let window = n < 3 * Self.sampleRate ? 4 : 12
        let threshold: Float = n < Self.sampleRate ? 0.06 : (n < 3 * Self.sampleRate ? 0.20 : 0.45)
        func heard(_ audio: [Float]) throws -> Bool {
            guard whisper_vad_detect_speech(detector, audio, Int32(n)),
                  let probabilities = whisper_vad_probs(detector) else { throw SpeechFailure.decode }
            let size = min((n + 511) / 512, Int(whisper_vad_n_probs(detector)))
            let width = min(size, window)
            guard width > 0 else { return false }
            var sum: Float = 0
            for i in 0..<size {
                sum += probabilities[i]
                if i >= width { sum -= probabilities[i - width] }
                if i + 1 >= width && sum >= threshold * Float(width) { return true }
            }
            return false
        }
        if try heard(samples) { return true }
        // Listen again at a predictable gain. The decoder always hears the original.
        let dc = samples.reduce(0, +) / Float(n)
        let peak = samples.reduce(Float.zero) { max($0, abs($1 - dc)) }
        guard peak > 0.0000001 else { return false }
        let scale = min(64, max(1, 0.55 / peak))
        return try heard(samples.map { min(1, max(-1, ($0 - dc) * scale)) })
    }

    /// A bounded mono, 16 kHz window. Automatic detection is independent across pauses.
    public func decode(_ samples: [Float], live: Bool) throws -> SpeechPart? {
        try check()
        guard !samples.isEmpty, samples.count <= 30 * Self.sampleRate,
              samples.allSatisfy(\.isFinite) else { throw SpeechFailure.decode }
        guard samples.count >= 16, samples.contains(where: { $0 != 0 }) else { return nil }
        try load()
        guard let context else { throw SpeechFailure.engine }
        if let detector, try !voice(detector, samples) { return nil }
        try check()
        if let part = try recognize(context, samples, greedy: live, retry: false) {
            if !Self.repeats(part.text) { return part }
            // The alternate search strategy and timestamp prefix change the
            // decoding path. If both loop, report a gap rather than invent text.
            if let retry = try recognize(context, samples, greedy: !live, retry: true), !Self.repeats(retry.text) {
                return retry
            }
            throw SpeechFailure.repetition
        }
        return nil
    }

    // Compare UTF-8 bytes, as in the Compact path of the Mac recognizer.
    static func repeats(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        guard bytes.count >= 82 else { return false }
        for step in 1...min(160, bytes.count / 7) {
            let limit = max(82, step * (step < 10 ? 13 : 7)) - step
            var run = 0
            for i in step..<bytes.count {
                run = bytes[i] == bytes[i - step] ? run + 1 : 0
                if run >= limit { return true }
            }
        }
        return false
    }

    private func recognize(_ context: OpaquePointer, _ samples: [Float], greedy: Bool, retry: Bool) throws -> SpeechPart? {
        try check()
        var params = whisper_full_default_params(greedy ? WHISPER_SAMPLING_GREEDY : WHISPER_SAMPLING_BEAM_SEARCH)
        params.n_threads = Int32(min(4, max(1, ProcessInfo.processInfo.activeProcessorCount - 1)))
        params.greedy.best_of = 1
        params.beam_search.beam_size = 5
        params.temperature_inc = 0
        params.no_context = true
        params.no_timestamps = !retry
        params.print_progress = false
        params.print_realtime = false
        params.print_timestamps = false
        params.translate = false
        params.abort_callback_user_data = Unmanaged.passUnretained(stop).toOpaque()
        params.abort_callback = { pointer in
            guard let pointer else { return true }
            return Unmanaged<StopFlag>.fromOpaque(pointer).takeUnretainedValue().set
        }
        var audio = samples
        if audio.count < Self.sampleRate {
            audio.append(contentsOf: repeatElement(0, count: Self.sampleRate - audio.count))
        }
        let result = language.withCString { code in
            params.language = code
            return audio.withUnsafeBufferPointer { buf in
                whisper_full(context, params, buf.baseAddress, Int32(buf.count))
            }
        }
        try check()
        guard result == 0 else { throw SpeechFailure.decode }
        var text = ""
        for i in 0..<whisper_full_n_segments(context) {
            if let s = whisper_full_get_segment_text(context, i) { text += String(cString: s) }
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let code = whisper_lang_str(whisper_full_lang_id(context)).map { String(cString: $0) } ?? language
        return SpeechPart(text: text, language: code)
    }
}
