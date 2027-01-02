import AVFoundation

/// A converter belongs to one tap. Resample continuously across callbacks so
/// neither the number of channels nor the microphone's clock affects playback.
public final class SpeechConverter {
    private let converter: AVAudioConverter
    private let rate: Double

    public init(_ format: AVAudioFormat) throws {
        guard format.sampleRate >= 8_000, format.channelCount > 0,
              let target = AVAudioFormat(standardFormatWithSampleRate: Double(Transcriber.sampleRate), channels: 1),
              let converter = AVAudioConverter(from: format, to: target) else { throw SpeechFailure.decode }
        self.converter = converter
        converter.primeMethod = .none
        converter.downmix = format.channelCount > 1
        rate = target.sampleRate / format.sampleRate
    }

    public func next(_ buffer: AVAudioPCMBuffer) throws -> [Float] {
        guard buffer.frameLength > 0 else { return [] }
        let frames = AVAudioFrameCount(ceil(Double(buffer.frameLength) * rate)) + 128
        guard let out = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: frames) else {
            throw SpeechFailure.decode
        }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, state in
            if supplied {
                state.pointee = .noDataNow
                return nil
            }
            supplied = true
            state.pointee = .haveData
            return buffer
        }
        guard status != .error, error == nil, let channel = out.floatChannelData else { throw SpeechFailure.decode }
        return Array(UnsafeBufferPointer(start: channel[0], count: Int(out.frameLength)))
    }
}
