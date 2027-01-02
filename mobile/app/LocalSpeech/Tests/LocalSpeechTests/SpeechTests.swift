import AVFoundation
import Foundation
import XCTest
@testable import LocalSpeech

private actor Parts {
    var parts = [SpeechPart]()
    func add(_ part: SpeechPart) { parts.append(part) }
}

final class SpeechTests: XCTestCase {
    func testContinuousSampleRateConversion() throws {
        for (rate, channels) in [(48_000.0, 2), (44_100.0, 1), (16_000.0, 1)] {
            let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: rate, channels: AVAudioChannelCount(channels)))
            let converter = try SpeechConverter(format)
            let n = AVAudioFrameCount(rate / 20)
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: n))
            let planes = try XCTUnwrap(buffer.floatChannelData)
            buffer.frameLength = n
            for c in 0..<channels {
                for i in 0..<Int(n) {
                    planes[c][i] = c == channels - 1 ? Float(sin(Double(i) * 440 * 2 * .pi / rate)) : 0
                }
            }
            var result: [Float] = []
            for _ in 0..<100 { result += try converter.next(buffer) }
            XCTAssertEqual(result.count, 80_000, accuracy: 64)
            XCTAssertTrue(result.allSatisfy(\.isFinite))
            XCTAssertGreaterThan(result.reduce(0) { $0 + abs($1) } / Float(result.count), 0.2)
        }
    }

    func testWindowsPreserveAudioAndOrder() throws {
        for live in [true, false] {
            var buffer = SpeechWindows(live: live)
            var clip = [Float](repeating: 0, count: 1_040_019)
            for i in clip.indices where i % 24_800 < 19_000 { clip[i] = Float(i % 257) / 512 }
            var windows = [[Float]]()
            for start in stride(from: 0, to: clip.count, by: 5743) {
                windows += buffer.append(Array(clip[start..<min(start + 5743, clip.count)]))
            }
            if let final = buffer.finish() { windows.append(final) }
            XCTAssertNil(buffer.finish())
            XCTAssertTrue(windows.allSatisfy { !$0.isEmpty && $0.count <= 16_000 * (live ? 9 : 25) })
            XCTAssertEqual(windows.flatMap { $0 }, clip)
        }
    }

    func testFileKeepsShortTailWithLastUtterance() {
        // A short, nearly silent tail on its own can produce a new phrase.
        var file = SpeechWindows(live: false)
        let rate = Transcriber.sampleRate
        let speech = [Float](repeating: 0.25, count: 4 * rate)
        let hush = [Float](repeating: 0.0001, count: 3 * rate)
        XCTAssertTrue(file.append(speech).isEmpty)
        XCTAssertTrue(file.append(hush).isEmpty)
        XCTAssertTrue(file.finish() == speech + hush)
    }

    func testFileStillSeparatesSpeakersAfterAPause() {
        var file = SpeechWindows(live: false)
        let rate = Transcriber.sampleRate
        let first = [Float](repeating: 0.25, count: 5 * rate)
        let second = [Float](repeating: 0.1, count: 4 * rate)
        let recording = first + [Float](repeating: 0, count: rate) + second
        var parts = file.append(recording)
        if let end = file.finish() { parts.append(end) }
        XCTAssertEqual(parts.count, 2)
        XCTAssertEqual(parts.flatMap { $0 }, recording)
        XCTAssertGreaterThanOrEqual(parts.first?.count ?? 0, first.count)
        XCTAssertGreaterThanOrEqual(parts.last?.count ?? 0, second.count)
    }

    func testBriefSilentJoinBetweenLanguagesInAFile() {
        let rate = Transcriber.sampleRate
        let speech = [Float](repeating: 0.15, count: 5 * rate + 129)
        for floor: Float in [0, 0.001] {
            let recording = speech + [Float](repeating: floor, count: rate / 4) + speech
            var file = SpeechWindows(live: false)
            var parts = [[Float]]()
            for start in stride(from: 0, to: recording.count, by: 1131) {
                parts += file.append(Array(recording[start..<min(start + 1131, recording.count)]))
            }
            if let end = file.finish() { parts.append(end) }
            XCTAssertEqual(parts.count, floor == 0 ? 2 : 1)
            XCTAssertTrue(parts.flatMap { $0 } == recording)
        }
    }

    func testRepeatedDropoutsUseTheLongerPause() {
        let hop = 320
        let tone = [Float](repeating: 0.15, count: 49 * hop)
        var recording = [Float]()
        for _ in 0..<6 { recording += tone + [Float](repeating: 0, count: hop) }
        recording += [Float](repeating: 0, count: 11 * hop)
        for _ in 0..<4 { recording += tone }
        var file = SpeechWindows(live: false)
        XCTAssertTrue(file.append(recording).isEmpty)
        XCTAssertTrue(file.finish() == recording)
    }

    func testLongFileDoesNotStrandTheLastSamples() {
        let rate = Transcriber.sampleRate
        let samples = [Float](repeating: 0.15, count: rate * 25 + 1)
        var file = SpeechWindows(live: false)
        var parts = file.append(Array(samples.dropLast()))
        parts += file.append([samples.last!])
        if let tail = file.finish() { parts.append(tail) }
        XCTAssertEqual(parts.count, 2)
        XCTAssertTrue(parts.allSatisfy { (3 * rate ... 25 * rate).contains($0.count) })
        XCTAssertTrue(parts.flatMap { $0 } == samples)
    }

    func testChannelMixKeepsBothSidesOfCallsAndOppositePolarity() throws {
        let mono = try Transcriber.mono([0.75, -0.25], channels: 1)
        XCTAssertEqual(try Transcriber.mono([0.75, 0, -0.25, 0], channels: 2), mono)
        XCTAssertEqual(try Transcriber.mono([0, 0.75, 0, -0.25], channels: 2), mono)
        XCTAssertEqual(try Transcriber.mono([0.75, -0.75, -0.25, 0.25], channels: 2), mono)
        XCTAssertEqual(try Transcriber.mono([0.75, -0.76, -0.25, 0.26], channels: 2), mono)
        XCTAssertEqual(try Transcriber.mono([1, 0, 0, 0.5], channels: 2), [0.5, 0.25])
        XCTAssertEqual(try Transcriber.mono([0, 0, 0], channels: 3), [0])
        XCTAssertThrowsError(try Transcriber.mono([1], channels: 2))
        XCTAssertThrowsError(try Transcriber.mono([0, .infinity], channels: 2))
        XCTAssertThrowsError(try Transcriber.mono([0], channels: 0))
        XCTAssertThrowsError(try Transcriber.mono([.nan], channels: 1))
    }

    func testRunawaySegments() {
        XCTAssertFalse(Transcriber.repeats("That was very, very, very quiet."))
        XCTAssertTrue(Transcriber.repeats(String(repeating: "Keep going. ", count: 8)))
        XCTAssertTrue(Transcriber.repeats(String(repeating: "测试。", count: 20)))
        XCTAssertFalse(Transcriber.repeats((0..<90).map(String.init).joined(separator: " ")))
    }

    func testPauseEndsSpeech() {
        var buffer = SpeechWindows(live: true)
        XCTAssertTrue(buffer.append([Float](repeating: 0.4, count: 32_000)).isEmpty)
        XCTAssertEqual(buffer.append([Float](repeating: 0, count: 16_000)).count, 1)
    }

    func testNoModelAndCancellation() async throws {
        let pack = SpeechPack(folder: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        XCTAssertFalse(pack.installed)
        let speech = Transcriber(pack: pack)
        let samples = [Float](repeating: 0.1, count: 16_000)
        do { _ = try await speech.decode(samples, live: false); XCTFail("missing model") } catch SpeechFailure.missingModel {}
        speech.cancel()
        do { _ = try await speech.decode(samples, live: true); XCTFail("cancel") } catch is CancellationError {}
    }

    func testUntrustedImport() async throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let file = tmp.appendingPathComponent("broken.cavvyspeech")
        try Data([0, 1]).write(to: file)
        let pack = SpeechPack(folder: tmp.appendingPathComponent("installed"))
        do { try await pack.install(from: file); XCTFail("invalid size") } catch SpeechFailure.wrongPack {}
        XCTAssertFalse(pack.installed)
        let input = try FileHandle(forReadingFrom: file)
        defer { try? input.close() }
        XCTAssertThrowsError(try SpeechPack.copy(input, to: tmp.appendingPathComponent("copy"), count: 2, accepted: ["wrong"]))
    }

    /// Optional public fixtures stay outside the source tree. This also checks
    /// replacing a working installation and rejecting a later broken import.
    func testPackAndRecording() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let src = env["CAVVY_TEST_SPEECH_PACK"], let files = env["CAVVY_TEST_SPEECH_AUDIO"] else {
            throw XCTSkip("Supply a local Compact test pack and public test recordings")
        }
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let pack = SpeechPack(folder: tmp.appendingPathComponent("model"))
        defer { try? FileManager.default.removeItem(at: tmp) }
        let url = URL(fileURLWithPath: src)
        try await pack.install(from: url)
        try await pack.install(from: url)
        let audio = URL(fileURLWithPath: files)
        do { try await pack.install(from: audio.appendingPathComponent("one.wav")); XCTFail("bad update") }
        catch SpeechFailure.wrongPack {}
        XCTAssertTrue(pack.installed)
        let reader = Transcriber(pack: pack)
        for name in ["one.wav", "fr.wav", "silence.wav", "inverted.wav", "left-only.wav", "right-only.wav", "recording.webm"] {
            let result = Parts()
            try await reader.transcribe(file: audio.appendingPathComponent(name)) { await result.add($0) }
            let parts = await result.parts
            XCTAssertTrue(parts.allSatisfy { $0.replaces == nil })
            if name == "silence.wav" { XCTAssertTrue(parts.isEmpty) }
            else if name == "fr.wav" { XCTAssertEqual(parts.first?.language, "fr") }
            else {
                XCTAssertEqual(parts.first?.language, "en")
                XCTAssertTrue(parts.contains { $0.text.localizedCaseInsensitiveContains("festival") })
            }
        }
        let file = try AVAudioFile(forReading: audio.appendingPathComponent("one.wav"))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 2_048))
        let converter = try SpeechConverter(file.processingFormat)
        let (stream, sink) = AsyncThrowingStream<[Float], Error>.makeStream()
        while file.framePosition < file.length {
            try file.read(into: buffer)
            sink.yield(try converter.next(buffer))
        }
        sink.finish()
        let live = Parts()
        try await reader.transcribe(live: stream) { await live.add($0) }
        let draft = await live.parts
        let review = try XCTUnwrap(draft.last)
        XCTAssertEqual(review.replaces, draft.count - 1)
        XCTAssertGreaterThan(draft.count, 2)
        XCTAssertTrue(draft.dropLast().allSatisfy { $0.replaces == nil })
        XCTAssertTrue(review.text.localizedCaseInsensitiveContains("festival"))
        XCTAssertTrue(review.text.localizedCaseInsensitiveContains("children"))
        XCTAssertFalse(review.text.localizedCaseInsensitiveContains("areas. for"))
    }
}
