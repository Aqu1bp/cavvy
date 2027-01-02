import Foundation
import XCTest
@testable import LocalSpeech

final class WebMTests: XCTestCase {
    private func element(_ id: [UInt8], _ value: [UInt8]) -> [UInt8] {
        precondition(value.count < 127)
        return id + [0x80 | UInt8(value.count)] + value
    }

    /// One streaming segment with an unknown-length cluster and a silent Opus frame.
    private func voice(flags: UInt8 = 0x80, kind: UInt8 = 2, codec: String = "A_OPUS", payload: [UInt8] = [0xf8, 0xff, 0xfe]) -> Data {
        let header = element([0x1a, 0x45, 0xdf, 0xa3], element([0x42, 0x82], Array("webm".utf8)))
        let segment: [UInt8] = [0x18, 0x53, 0x80, 0x67, 0xff]
        let opus: [UInt8] = Array("OpusHead".utf8) + [1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]
        let number = element([0xd7], [1]) + element([0x83], [kind])
        let info = element([0x86], Array(codec.utf8)) + element([0x63, 0xa2], opus)
        let tracks = element([0x16, 0x54, 0xae, 0x6b], element([0xae], number + info))
        let cluster: [UInt8] = [0x1f, 0x43, 0xb6, 0x75, 0xff]
        let block = element([0xa3], [0x81, 0, 0, flags] + payload)
        return Data(header + segment + tracks + cluster + block)
    }

    private func read(_ data: Data) throws -> [Float] {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".webm")
        defer { try? FileManager.default.removeItem(at: path) }
        try data.write(to: path)
        let reader = try WebMVoice(path)
        var values = [Float]()
        while let block = try reader.next() { values += block }
        return values
    }

    func testStreamingNote() throws {
        let samples = try read(voice())
        XCTAssertFalse(samples.isEmpty)
        XCTAssertLessThanOrEqual(samples.count, 320)
        XCTAssertTrue(samples.allSatisfy { abs($0) < 0.0001 })
    }

    func testIncompleteOrUnsupportedRecording() {
        XCTAssertThrowsError(try read(Data()))
        XCTAssertThrowsError(try read(voice().dropLast()))
        XCTAssertThrowsError(try read(voice(kind: 1)))
        XCTAssertThrowsError(try read(voice(codec: "A_VORBIS")))
        XCTAssertThrowsError(try read(voice(flags: 0x86)))
        XCTAssertThrowsError(try read(voice(payload: [])))
        XCTAssertThrowsError(try read(voice() + [0xa3, 0xff]))
        XCTAssertThrowsError(try read(voice() + [0xa3, 0x00]))
    }
}
