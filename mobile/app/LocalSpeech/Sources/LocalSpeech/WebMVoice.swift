import AVFoundation
import Foundation

/// A browser voice note can have an Opus track that the system decoder
/// understands in a WebM container that AVAssetReader cannot open. Read the
/// first audio track locally. No video decode, network references or temp files.
/// EBML sizes follow RFC 8794. Block and SimpleBlock follow RFC 9559, section 10.
final class WebMVoice {
    private let file: FileHandle
    private var offset = 0
    private var buffer = Data()
    private var start = 0
    private var segment = 0
    private var cluster: Int?
    private var track: Int?
    private var decoder: Opus?
    private var received = false
    private let invalid = SpeechFailure.unsupported

    init(_ url: URL) throws {
        file = try FileHandle(forReadingFrom: url)
        guard let end = Int(exactly: try file.seekToEnd()) else { throw invalid }
        let header = try element(end)
        guard header.id == 0x1a45dfa3 else { throw invalid }
        var webm = false
        try fields(header.end) { item in
            if item.id == 0x4282 { webm = try bytes(item.end, limit: 16) == Data("webm".utf8) }
        }
        guard webm else { throw invalid }
        let body = try element(end)
        guard body.id == 0x18538067, body.end == end else { throw invalid }
        segment = body.end
    }

    deinit { try? file.close() }

    private func byte(_ end: Int) throws -> UInt8 {
        guard offset < end else { throw invalid }
        if offset - start >= buffer.count {
            try file.seek(toOffset: UInt64(offset))
            guard let chunk = try file.read(upToCount: 65_536), !chunk.isEmpty else { throw invalid }
            start = offset
            buffer = chunk
        }
        defer { offset += 1 }
        return buffer[offset - start]
    }

    private func bytes(_ end: Int, limit: Int) throws -> Data {
        guard (1...limit).contains(end - offset) else { throw invalid }
        var result = Data(capacity: end - offset)
        while offset < end { result.append(try byte(end)) }
        return result
    }

    private func integer(_ end: Int) throws -> Int {
        guard (1...8).contains(end - offset) else { throw invalid }
        var value: UInt64 = 0
        while offset < end { value = value << 8 | UInt64(try byte(end)) }
        guard let n = Int(exactly: value) else { throw invalid }
        return n
    }

    private func vint(_ end: Int, id: Bool = false) throws -> Int {
        let first = try byte(end)
        let extra = first.leadingZeroBitCount
        guard extra < (id ? 4 : 8) else { throw invalid }
        var value = Int(id ? first : first & (0x7f >> extra))
        for _ in 0..<extra { value = value << 8 | Int(try byte(end)) }
        if !id, value == (1 << (7 * (extra + 1))) - 1 { return -1 }
        return value
    }

    private typealias Element = (id: Int, end: Int)
    private func element(_ end: Int) throws -> Element {
        try Task.checkCancellation()
        let id = try vint(end, id: true)
        let size = try vint(end)
        // MediaRecorder uses unknown sizes for a streaming segment or cluster.
        if size < 0 {
            guard id == 0x18538067 || id == 0x1f43b675 else { throw invalid }
            return (id, end)
        }
        guard size <= end - offset else { throw invalid }
        return (id, offset + size)
    }

    private func fields(_ end: Int, _ consume: (Element) throws -> Void) throws {
        while offset < end {
            let item = try element(end)
            try consume(item)
            offset = item.end
        }
    }

    private func tracks(_ end: Int) throws {
        try fields(end) { entry in
            guard entry.id == 0xae, track == nil else { return }
            var kind = 0, number = 0, encoded = false
            var codec = Data(), header = Data()
            try fields(entry.end) { field in
                switch field.id {
                case 0xd7: number = try integer(field.end)
                case 0x83: kind = try integer(field.end)
                case 0x86: codec = try bytes(field.end, limit: 128)
                case 0x63a2:
                    if field.end - offset == 19 { header = try bytes(field.end, limit: 19) }
                case 0x6d80: encoded = true
                default: break
                }
            }
            guard kind == 2 else { return }
            guard number > 0, !encoded, codec == Data("A_OPUS".utf8) else { throw invalid }
            decoder = try Opus(header)
            track = number
        }
    }

    private func block(_ end: Int) throws -> Data? {
        guard let track else { throw invalid }
        guard try vint(end) == track else { return nil }
        guard end - offset >= 3 else { throw invalid }
        offset += 2 // Relative timestamp
        // Browser voice notes use a single packet per block, without lacing.
        guard try byte(end) & 6 == 0 else { throw invalid }
        return try bytes(end, limit: Opus.limit)
    }

    func next() throws -> [Float]? {
        while offset < segment {
            if offset == cluster { cluster = nil }
            let item = try element(cluster ?? segment)
            var packet: Data?
            var padding = 0
            switch item.id {
            case 0x1654ae6b:
                guard cluster == nil, track == nil else { throw invalid }
                try tracks(item.end)
            case 0x1f43b675:
                guard track != nil else { throw invalid }
                cluster = item.end
                continue
            case 0xa3:
                guard cluster != nil else { throw invalid }
                packet = try block(item.end)
            case 0xa0:
                guard cluster != nil else { throw invalid }
                try fields(item.end) { field in
                    if field.id == 0xa1 {
                        guard packet == nil else { throw invalid }
                        packet = try block(field.end)
                    } else if field.id == 0x75a2 {
                        let nanoseconds = try integer(field.end)
                        guard nanoseconds <= 120_000_000 else { throw invalid }
                        padding = (nanoseconds + 31_250) / 62_500
                    }
                }
            case 0x18538067, 0x1a45dfa3: throw invalid
            default: break
            }
            offset = item.end
            if let packet, let decoder {
                let result = try decoder.samples(packet, padding)
                if result.isEmpty { continue }
                received = true
                return result
            }
        }
        guard received else { throw invalid }
        return nil
    }
}

private final class Opus {
    static let limit = 8192
    private let converter: AVAudioConverter
    private let input: AVAudioCompressedBuffer
    private let output: AVAudioPCMBuffer
    private var skip: Int
    private let channels: Int
    private var initial = true

    init(_ header: Data) throws {
        guard header.count == 19, header.starts(with: "OpusHead".utf8), header[8] == 1,
              (1...2).contains(header[9]), header[18] == 0 else { throw SpeechFailure.unsupported }
        channels = Int(header[9])
        skip = (Int(header[10]) + 256 * Int(header[11]) + 1) / 3
        var source = AudioStreamBasicDescription(mSampleRate: 16000, mFormatID: kAudioFormatOpus,
            mFormatFlags: 0, mBytesPerPacket: 0, mFramesPerPacket: 0, mBytesPerFrame: 0,
            mChannelsPerFrame: UInt32(channels), mBitsPerChannel: 0, mReserved: 0)
        guard let from = AVAudioFormat(streamDescription: &source),
              let to = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: UInt32(channels), interleaved: true),
              let converter = AVAudioConverter(from: from, to: to),
              let output = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: 1920) else { throw SpeechFailure.unsupported }
        input = AVAudioCompressedBuffer(format: from, packetCapacity: 1, maximumPacketSize: Self.limit)
        self.converter = converter
        self.output = output
    }

    func samples(_ packet: Data, _ padding: Int) throws -> [Float] {
        guard !packet.isEmpty, packet.count <= Self.limit, let description = input.packetDescriptions else {
            throw SpeechFailure.unsupported
        }
        packet.copyBytes(to: input.data.assumingMemoryBound(to: UInt8.self), count: packet.count)
        input.packetCount = 1
        input.byteLength = UInt32(packet.count)
        description[0] = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: input.byteLength)
        var supplied = false
        var error: NSError?
        output.frameLength = 0
        let status = converter.convert(to: output, error: &error) { [input] _, state in
            if supplied {
                state.pointee = .noDataNow
                return nil
            }
            supplied = true
            state.pointee = .haveData
            return input
        }
        guard supplied, status != .error, error == nil, let data = output.floatChannelData else {
            throw SpeechFailure.unsupported
        }
        let count = Int(output.frameLength)
        // The system can already have removed part of the initial codec delay.
        if initial {
            initial = false
            let mode = Int(packet[0] >> 3)
            let frames = mode >= 16 ? 40 << (mode % 4) : mode >= 12 ? 160 << (mode % 2) : [160, 320, 640, 960][mode % 4]
            let code = packet[0] & 3
            let packets = code == 0 ? 1 : code < 3 ? 2 : (packet.count >= 2 ? Int(packet[1] & 63) : 0)
            guard packets > 0, frames * packets <= 1920 else { throw SpeechFailure.unsupported }
            skip = max(0, skip - max(0, frames * packets - count))
        }
        let dropped = min(count, skip)
        skip -= dropped
        guard count - dropped >= padding else { throw SpeechFailure.unsupported }
        let raw = UnsafeBufferPointer(start: data[0].advanced(by: dropped * channels), count: (count - dropped - padding) * channels)
        return try Transcriber.mono(Array(raw), channels: channels)
    }
}
