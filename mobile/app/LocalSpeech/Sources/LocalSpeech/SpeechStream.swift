import AVFoundation
import Foundation
import UniformTypeIdentifiers

/// Split at a pause, keeping every sample. Live speech gets a shorter first
/// window. The speech detector, not the pause threshold, decides what to keep.
public struct SpeechWindows {
    private var samples: [Float] = []
    private var offset = 0
    private var energy: Float = 0
    private var still = 0
    private var silent = 0
    private var gaps = 0
    private var first = true
    private var best = (end: 0, energy: Float.infinity)
    private let live: Bool

    public init(live: Bool) { self.live = live }

    public mutating func append(_ block: [Float]) -> [[Float]] {
        samples += block
        var windows: [[Float]] = []
        let hop = 320 // 20 ms
        // Avoid decoding a short trailing breath as a separate utterance.
        // File reads can look ahead without delaying the microphone. Leave
        // room for the whole tail within the 25-second file window.
        let tail = live ? 0 : 3 * Transcriber.sampleRate
        while offset + hop + tail <= samples.count {
            let frame = samples[offset..<(offset + hop)]
            let power = frame.reduce(Float.zero) { $0 + $1 * $1 } / Float(hop)
            energy = max(power, energy * 0.987)
            still = power < max(energy * 0.006, 1e-9) ? still + 1 : 0
            if !live {
                silent = power < 1e-9 ? silent + 1 : 0
                if silent == 1 { gaps += 1 }
            }
            offset += hop
            let limit = (live ? (first ? 5 : 9) : 25) * Transcriber.sampleRate - tail
            let minPause = live ? 21 : 35
            let ready = offset >= (live ? 1 : 3) * Transcriber.sampleRate && still >= minPause
            // A brief silent join can separate languages in an edited file.
            // On calls with frequent dropouts, wait for the usual pause.
            let joined = offset >= 5 * Transcriber.sampleRate && silent >= 11 && gaps <= 5
            if ready || joined { windows.append(cut(offset)); continue }
            if offset >= limit - Transcriber.sampleRate && power <= best.energy { best = (offset, power) }
            if offset >= limit { windows.append(cut(best.end)) }
        }
        return windows
    }

    private mutating func cut(_ end: Int) -> [Float] {
        let result = Array(samples.prefix(end))
        samples.removeFirst(end)
        first = false
        offset = 0
        still = 0
        silent = 0
        gaps = 0
        energy = 0
        best = (0, .infinity)
        return result
    }

    public mutating func finish() -> [Float]? { samples.isEmpty ? nil : cut(samples.count) }
}

/// A file or recording can outlast a single section the model can't read.
/// Only live input needs to keep recent samples for the optional review.
actor SpeechTranscript {
    typealias Decode = @Sendable ([Float], Bool) async throws -> SpeechPart?
    private let live: Bool
    private let decode: Decode
    private let update: @Sendable (SpeechPart) async -> Void
    private let uncertain: (@Sendable (Int) async -> Void)?
    private var offset = 0
    private var samples = [Float]()
    private var previews = [SpeechPart]()
    private var count = 0

    init(live: Bool, decode: @escaping Decode, uncertain: (@Sendable (Int) async -> Void)?,
         update: @escaping @Sendable (SpeechPart) async -> Void) {
        self.live = live
        self.decode = decode
        self.uncertain = uncertain
        self.update = update
    }

    func accept(_ window: [Float]) async throws {
        try Task.checkCancellation()
        let start = offset
        offset += window.count
        if live, samples.count + window.count > 25 * Transcriber.sampleRate { try await finish() }
        let part: SpeechPart?
        do {
            part = try await decode(window, live)
        } catch SpeechFailure.repetition {
            guard let uncertain else { throw SpeechFailure.repetition }
            // No later revision may reach across this boundary.
            if live { try await finish() }
            try Task.checkCancellation()
            await uncertain(start / Transcriber.sampleRate)
            try await recover(window)
            return
        }
        if live {
            samples += window
            count += 1
            if let part { previews.append(part) }
        }
        if let part { await update(part) }
        if samples.count >= 18 * Transcriber.sampleRate || count >= 24 { try await finish() }
    }

    /// Both searches repeated themselves. Try smaller, nonoverlapping pieces
    /// once. A piece that still loops never becomes text or triggers recursion.
    private func recover(_ window: [Float]) async throws {
        try Task.checkCancellation()
        var split = SpeechWindows(live: true)
        var pieces = split.append(window)
        if let end = split.finish() { pieces.append(end) }
        guard pieces.count > 1 else { return }
        for piece in pieces {
            try Task.checkCancellation()
            do {
                if let part = try await decode(piece, live) { await update(part) }
            } catch SpeechFailure.repetition { continue }
        }
    }

    func finish() async throws {
        defer {
            samples.removeAll(keepingCapacity: true)
            previews.removeAll()
            count = 0
        }
        try Task.checkCancellation()
        guard count > 1, samples.count >= 3 * Transcriber.sampleRate, let first = previews.first,
              previews.allSatisfy({ $0.language == first.language }) else { return }
        let bytes = previews.reduce(0) { $0 + $1.text.utf8.count }
        do {
            guard let whole = try await decode(samples, false), whole.text.utf8.count * 5 >= bytes * 3 else { return }
            try Task.checkCancellation()
            await update(SpeechPart(text: whole.text, language: whole.language, replaces: previews.count))
        } catch SpeechFailure.decode, SpeechFailure.repetition {
            // An optional second pass can fail, leaving usable previews in place.
        }
    }
}

extension Transcriber {
    public func transcribe(live: AsyncThrowingStream<[Float], Error>, onUncertain: (@Sendable (Int) async -> Void)? = nil,
                           update: @escaping @Sendable (SpeechPart) async -> Void) async throws {
        let transcript = SpeechTranscript(live: true, decode: { try await self.decode($0, live: $1) },
                                          uncertain: onUncertain, update: update)
        try await windows(live: live) { try await transcript.accept($0) }
        try await transcript.finish()
    }

    public func windows(live: AsyncThrowingStream<[Float], Error>, consume: @Sendable ([Float]) async throws -> Void) async throws {
        var pending = SpeechWindows(live: true)
        for try await block in live {
            try Task.checkCancellation()
            for window in pending.append(block) { try await consume(window) }
        }
        try Task.checkCancellation()
        if let window = pending.finish() { try await consume(window) }
    }

    public func transcribe(file: URL, onUncertain: (@Sendable (Int) async -> Void)? = nil,
                           update: @escaping @Sendable (SpeechPart) async -> Void) async throws {
        let transcript = SpeechTranscript(live: false, decode: { try await self.decode($0, live: $1) },
                                          uncertain: onUncertain, update: update)
        try await windows(file: file) { try await transcript.accept($0) }
    }

    /// Decode the first audio track without creating a full-length PCM file.
    public func windows(file: URL, consume: @Sendable ([Float]) async throws -> Void) async throws {
        guard file.isFileURL else { throw SpeechFailure.emptyFile }
        let scoped = file.startAccessingSecurityScopedResource()
        defer { if scoped { file.stopAccessingSecurityScopedResource() } }
        let values = try file.resourceValues(forKeys: [.isRegularFileKey, .contentTypeKey])
        guard values.isRegularFile == true, let type = values.contentType,
              type.conforms(to: .audio) || type.conforms(to: .movie) else { throw SpeechFailure.emptyFile }
        if file.pathExtension.lowercased() == "webm" {
            let voice = try WebMVoice(file)
            var pending = SpeechWindows(live: false)
            while let samples = try voice.next() {
                for window in pending.append(samples) { try await consume(window) }
            }
            try Task.checkCancellation()
            if let window = pending.finish() { try await consume(window) }
            return
        }
        let asset = AVURLAsset(url: file, options: [
            AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue
        ])
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else { throw SpeechFailure.emptyFile }
        let reader = try AVAssetReader(asset: asset)
        let format: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: Self.sampleRate,
            AVLinearPCMIsFloatKey: true, AVLinearPCMBitDepthKey: 32, AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: format)
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw SpeechFailure.emptyFile }
        reader.add(output)
        guard reader.startReading() else { throw SpeechFailure.emptyFile }
        defer { reader.cancelReading() }
        var pending = SpeechWindows(live: false)
        var received = false
        while let samples = try Self.read(output) {
            try Task.checkCancellation()
            if samples.isEmpty { continue }
            received = true
            for window in pending.append(samples) { try await consume(window) }
        }
        try Task.checkCancellation()
        guard received && reader.status == .completed else { throw SpeechFailure.emptyFile }
        if let window = pending.finish() { try await consume(window) }
    }

    private static func read(_ output: AVAssetReaderTrackOutput) throws -> [Float]? {
        try autoreleasepool {
            guard let buffer = output.copyNextSampleBuffer() else { return nil }
            guard let bytes = CMSampleBufferGetDataBuffer(buffer),
                  let format = CMSampleBufferGetFormatDescription(buffer),
                  let info = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
                  info.mSampleRate == Double(Self.sampleRate), info.mFormatID == kAudioFormatLinearPCM,
                  info.mFormatFlags & kAudioFormatFlagIsFloat != 0,
                  info.mFormatFlags & (kAudioFormatFlagIsNonInterleaved | kAudioFormatFlagIsBigEndian) == 0,
                  (1...32).contains(info.mChannelsPerFrame), info.mBitsPerChannel == 32,
                  info.mBytesPerFrame == 4 * info.mChannelsPerFrame else { throw SpeechFailure.emptyFile }
            let size = CMBlockBufferGetDataLength(bytes)
            guard size % 4 == 0 && size <= 16 << 20 else { throw SpeechFailure.emptyFile }
            if size == 0 { return [] }
            var samples = [Float](repeating: 0, count: size / 4)
            let result = samples.withUnsafeMutableBytes {
                CMBlockBufferCopyDataBytes(bytes, atOffset: 0, dataLength: size, destination: $0.baseAddress!)
            }
            guard result == kCMBlockBufferNoErr else { throw SpeechFailure.emptyFile }
            return try mono(samples, channels: Int(info.mChannelsPerFrame))
        }
    }

    /// A call may have a different speaker on each channel. Mix active channels
    /// together, keeping one intact if opposite polarities would erase the speech.
    static func mono(_ samples: [Float], channels: Int) throws -> [Float] {
        guard (1...32).contains(channels), samples.count.isMultiple(of: channels),
              samples.allSatisfy(\.isFinite) else { throw SpeechFailure.emptyFile }
        guard channels > 1, !samples.isEmpty else { return samples }
        var power = [Double](repeating: 0, count: channels)
        var combined = 0.0
        var mix = [Float](repeating: 0, count: samples.count / channels)
        for frame in mix.indices {
            var sum = 0.0
            for channel in 0..<channels {
                let value = Double(samples[frame * channels + channel])
                power[channel] += value * value
                sum += value
            }
            combined += sum * sum
            mix[frame] = Float(sum)
        }
        let loudest = power.indices.max { power[$0] < power[$1] }!
        if combined < 0.05 * power.reduce(0, +) {
            // In compressed stereo the louder side may switch with each
            // packet. When the two sides cancel, keep the same polarity.
            let keep = channels == 2 ? 0 : loudest
            for frame in mix.indices { mix[frame] = samples[frame * channels + keep] }
        } else {
            let active = power.filter { $0 > 0.001 * power[loudest] }.count
            let scale = Float(max(1, active))
            for frame in mix.indices { mix[frame] /= scale }
        }
        guard mix.allSatisfy(\.isFinite) else { throw SpeechFailure.emptyFile }
        return mix
    }
}
