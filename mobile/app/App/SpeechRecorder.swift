import AVFoundation
import LocalSpeech

/// The session is active only between an explicit Record and Stop. Decoding
/// can drain its small bounded queue after the microphone is released.
@MainActor final class SpeechRecorder {
    enum Problem: Error { case denied, unavailable, interrupted }
    typealias Samples = AsyncThrowingStream<[Float], Error>

    private let engine = AVAudioEngine()
    private var stream: Samples.Continuation?
    private var active = false

    func start(onFailure: @escaping @MainActor @Sendable (Error) -> Void) async throws -> Samples {
        try Task.checkCancellation()
        guard await AVAudioApplication.requestRecordPermission() else { throw Problem.denied }
        try Task.checkCancellation()
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement)
            try session.setActive(true)
            active = true
            let node = engine.inputNode
            let format = node.outputFormat(forBus: 0)
            let converter = try SpeechConverter(format)
            let (audio, sink) = Samples.makeStream(bufferingPolicy: .bufferingOldest(320))
            stream = sink
            node.installTap(onBus: 0, bufferSize: 2048, format: format,
                            block: Self.tap(converter, sink, onFailure))
            engine.prepare()
            try engine.start()
            return audio
        } catch {
            stop()
            throw Problem.unavailable
        }
    }

    private nonisolated static func tap(
        _ converter: SpeechConverter, _ sink: Samples.Continuation,
        _ failure: @escaping @MainActor @Sendable (Error) -> Void
    ) -> AVAudioNodeTapBlock {
        { buffer, _ in
            do {
                if case .dropped = sink.yield(try converter.next(buffer)) { throw SpeechFailure.tooMuchAudio }
            } catch {
                sink.finish(throwing: error)
                Task { @MainActor in failure(error) }
            }
        }
    }

    func stop() {
        if let stream {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            stream.finish()
            self.stream = nil
        }
        if active {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            active = false
        }
    }
}
