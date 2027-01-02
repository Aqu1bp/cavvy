import XCTest
@testable import LocalSpeech

private let rate = Transcriber.sampleRate
private func clip(_ seconds: Int) -> [Float] { Array(repeating: 0.1, count: seconds * rate) }

private actor Events {
    var starts: [Int] = []
    var words: [String] = []
    var calls: [Int] = []
    func warn(_ t: Int) { starts.append(t) }
    func edit(_ text: String) { words[0] = text }
    func append(_ p: SpeechPart) {
        if let count = p.replaces { words.removeLast(count) }
        words.append(p.text)
    }
    func decode(_ samples: [Float], _ live: Bool) throws -> SpeechPart? {
        let length = samples.count / rate
        calls.append(length)
        switch length {
        case 3, 6, 9, 20: throw SpeechFailure.repetition
        case 1: throw SpeechFailure.engine
        case 2: throw SpeechFailure.decode
        case 4: return nil
        case 15: return SpeechPart(text: "seven and eight", language: "en")
        default: return SpeechPart(text: (live ? "live " : "file ") + String(length), language: "en")
        }
    }

    nonisolated func transcript(live: Bool = false) -> SpeechTranscript {
        SpeechTranscript(live: live, decode: { try await self.decode($0, $1) },
                         uncertain: { await self.warn($0) }, update: { await self.append($0) })
    }
}

final class TranscriptTests: XCTestCase {
    func testRepeatDoesNotLoseLaterWordsOrReprocessTheWholeFile() async throws {
        let log = Events()
        let file = log.transcript()
        // The middle 20-second window splits into 5, 9 and 6. Only the first works.
        for n in [7, 4, 20, 8] { try await file.accept(clip(n)) }
        let times = await log.starts, calls = await log.calls, words = await log.words
        XCTAssertEqual(times, [11])
        XCTAssertEqual(calls, [7, 4, 20, 5, 9, 6, 8])
        XCTAssertEqual(words, ["file 7", "file 5", "file 8"])
    }

    func testShortRepeatAndLaterReviewNeverEraseEarlierSpeech() async throws {
        let log = Events()
        let live = log.transcript(live: true)
        try await live.accept(clip(5))
        await log.edit("edited")
        for n in [3, 7, 8] { try await live.accept(clip(n)) }
        try await live.finish()
        let times = await log.starts, calls = await log.calls, words = await log.words
        XCTAssertEqual(times, [5])
        XCTAssertEqual(calls, [5, 3, 7, 8, 15])
        XCTAssertEqual(words, ["edited", "seven and eight"])
    }

    func testOptionalReviewThatLoopsKeepsAllPreviews() async throws {
        let log = Events()
        let live = log.transcript(live: true)
        for n in [7, 8, 5] { try await live.accept(clip(n)) }
        try await live.finish()
        let times = await log.starts, words = await log.words
        XCTAssertTrue(times.isEmpty)
        XCTAssertEqual(words, ["live 7", "live 8", "live 5"])
    }

    func testOnlyRepetitionWithAWarningCanContinue() async throws {
        let log = Events()
        let file = log.transcript()
        do { try await file.accept(clip(1)); XCTFail("engine failure") } catch SpeechFailure.engine {}
        do { try await file.accept(clip(2)); XCTFail("decoder failure") } catch SpeechFailure.decode {}
        let silent = SpeechTranscript(live: false, decode: { try await log.decode($0, $1) },
                                      uncertain: nil, update: { await log.append($0) })
        do { try await silent.accept(clip(20)); XCTFail("silent gap") } catch SpeechFailure.repetition {}
        let times = await log.starts, words = await log.words
        XCTAssertTrue(times.isEmpty)
        XCTAssertTrue(words.isEmpty)
    }

    func testCancelStopsBeforeTheNextPiece() async throws {
        let log = Events()
        let file = SpeechTranscript(live: false, decode: { try await log.decode($0, $1) },
                                    uncertain: { await log.warn($0) }, update: { part in
            await log.append(part)
            withUnsafeCurrentTask { $0?.cancel() }
        })
        let job = Task { try await file.accept(clip(20)) }
        do { try await job.value; XCTFail("cancellation") } catch is CancellationError {}
        let calls = await log.calls
        XCTAssertEqual(calls, [20, 5])
    }
}
