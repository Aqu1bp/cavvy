import AVFoundation
import LocalSpeech
import SwiftUI

/// This sheet owns its transcript. The composer is updated only by Insert.
@MainActor @Observable final class SpeechDraft {
    enum Phase: Equatable { case idle, installing, connecting, starting, recording(Date), reading, finishing }
    private(set) var phase = Phase.idle
    private(set) var installed = SpeechPack().installed
    var destination: SpeechMac? {
        didSet {
            if destination == nil, language != "auto", !Transcriber.languages.contains(language) {
                language = "auto"
            }
        }
    }
    private(set) var text = ""
    private var recent = [String]()
    private var spoken = ""
    private var prefix: String?
    private var edits = 0
    var language = "auto"
    var quiet = false
    var lastLanguage = ""
    var warning = ""
    var denied = false
    var rules = SpeechVocabulary.read()
    private var recorder: SpeechRecorder?
    private var decoder: Transcriber?
    private var work: Task<Void, Never>?
    private var generation = 0
    private var received = false

    var busy: Bool { phase != .idle }

    func edit(_ value: String) {
        if prefix == nil, !spoken.isEmpty, text.hasSuffix(spoken) {
            prefix = String(text.dropLast(spoken.count))
        }
        text = value
        recent.removeAll()
        edits += 1
    }

    /// Only on opening Vocabulary, for a short edit within recent speech.
    func suggestion() async -> [String: String]? {
        guard let prefix, text.hasPrefix(prefix), spoken.utf16.count <= 4096 else { return nil }
        let edited = text.dropFirst(prefix.count)
        guard edited.utf16.count <= 4096 else { return nil }
        let result = await Store.shared.run("speechSuggestion", ["spoken": spoken, "edited": String(edited)])
        return result.v as? [String: String]
    }

    func install(_ url: URL) {
        guard !busy else { return }
        let token = begin(.installing)
        work = Task { [weak self] in
            guard let self, generation == token, !Task.isCancelled else { return }
            do {
                try await SpeechPack().install(from: url)
                guard generation == token else { return }
                installed = SpeechPack().installed
                finish()
            } catch {
                guard generation == token else { return }
                fail(error as? SpeechFailure ?? .storage)
            }
        }
    }

    func read(_ file: URL? = nil, on mac: SpeechMac? = nil) {
        guard installed || mac != nil, destination == mac, !busy else { return }
        let next: Phase = file == nil ? .starting : .reading
        let token = begin(mac == nil ? next : .connecting)
        let reader = Transcriber(language: language, quiet: quiet)
        decoder = reader
        work = Task { [weak self] in
            guard let self, generation == token, !Task.isCancelled else { return }
            let update: @Sendable (SpeechPart) async -> Void = { [weak self] part in
                await self?.append(part, token)
            }
            let uncertain: @Sendable (Int) async -> Void = { [weak self] second in
                await self?.markUncertain(second, token)
            }
            do {
                let channel: MacSpeech?
                if let mac {
                    channel = try await MacSpeech.open(mac, language: language, quiet: quiet, live: file == nil)
                } else { channel = nil }
                defer { channel?.close() }
                guard generation == token, !Task.isCancelled else { return }
                phase = next
                var omitted = false
                if let file {
                    if let channel { omitted = try await channel.transcribe(.file(file), reader: reader, update: update) }
                    else { try await reader.transcribe(file: file, onUncertain: uncertain, update: update) }
                } else {
                    let mic = SpeechRecorder()
                    recorder = mic
                    let stream = try await mic.start { [weak self] error in
                        if let self, token == self.generation { self.fail(error) }
                    }
                    guard generation == token else { mic.stop(); return }
                    phase = .recording(Date())
                    if let channel { omitted = try await channel.transcribe(.microphone(stream), reader: reader, update: update) }
                    else { try await reader.transcribe(live: stream, onUncertain: uncertain, update: update) }
                }
                guard generation == token else { return }
                if omitted { warning = "Some speech could not be transcribed." }
                else if !received, warning.isEmpty { warning = quiet ? "No speech found." : "No speech found. Try Quiet speech." }
                finish()
            } catch {
                guard generation == token else { return }
                fail(error)
            }
        }
    }

    private func markUncertain(_ second: Int, _ token: Int) {
        guard token == generation, warning.isEmpty else { return }
        let time = String(format: "%d:%02d", second / 60, second % 60)
        warning = "Check for missing speech near \(time)."
    }

    private func begin(_ next: Phase) -> Int {
        generation += 1
        received = false
        recent.removeAll()
        denied = false
        warning = ""
        lastLanguage = ""
        phase = next
        return generation
    }

    private func append(_ part: SpeechPart, _ token: Int) async {
        var value: [String: Any] = ["text": part.text, "language": part.language]
        if let n = part.replaces { value["replaces"] = n }
        while token == generation {
            // Only the join and the previews under review need to go to the local core.
            let version = edits
            let size = part.replaces == nil ? 2 : recent.reduce(2) { $0 + $1.count }
            let patch = await Store.shared.run("speechPatch", [
                "before": String(text.suffix(size)), "part": value, "recent": recent, "rules": rules,
            ])
            guard token == generation, !patch.skipped.bool else { return }
            if edits != version {
                if part.replaces != nil { return }
                continue
            }
            guard let add = patch.add.string, let erase = patch.erase.string else { return fail(SpeechFailure.decode) }
            if !erase.isEmpty {
                guard text.utf8.suffix(erase.utf8.count).elementsEqual(erase.utf8) else { return }
                let start = text.utf8.index(text.endIndex, offsetBy: -erase.utf8.count)
                guard start.samePosition(in: text) != nil else { return }
                text.removeSubrange(start...)
            }
            received = true
            recent = patch.recent.strings
            spoken = recent.isEmpty ? add : recent.suffix(4).joined()
            prefix = nil
            text += add
            lastLanguage = part.language
            return
        }
    }

    func stop() {
        if case .recording = phase {
            recorder?.stop()
            phase = .finishing
        } else {
            finish()
        }
    }

    func interrupt() {
        if case .recording = phase { fail(SpeechRecorder.Problem.interrupted) }
    }

    func background() {
        if busy { fail(SpeechRecorder.Problem.interrupted) }
    }

    func finish() {
        generation += 1
        recent.removeAll()
        destination = nil
        recorder?.stop()
        recorder = nil
        decoder?.cancel()
        decoder = nil
        work?.cancel()
        work = nil
        phase = .idle
    }

    private func fail(_ error: Error) {
        let remote = destination != nil
        finish()
        switch error {
        case SpeechRecorder.Problem.denied:
            denied = true
            warning = "Allow microphone access in Settings."
        case SpeechRecorder.Problem.unavailable:
            warning = "Couldn’t start the microphone. Check your audio input."
        case SpeechRecorder.Problem.interrupted:
            warning = "Interrupted. Start again to continue."
        case let link as LinkError:
            warning = link.message
        case let speech as SpeechFailure:
            warning = speech.localizedDescription
        default:
            warning = remote ? "Lost the direct connection to the Mac." : "Couldn’t read that recording. Try a local audio file."
        }
    }
}

/// Corrections are explicit, device-local and separate from the model, so a
/// model update keeps them. No recording or complete draft is written here.
enum SpeechVocabulary {
    typealias Rules = [[String: String]]
    private static let file = URL.applicationSupportDirectory.appending(path: "Speech Vocabulary/words.json")

    static func read() -> Rules {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode(Rules.self, from: data)) ?? []
    }

    static func save(_ value: Rules) throws {
        var folder = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        try JSONEncoder().encode(value).write(to: file, options: [.atomic, .completeFileProtection])
    }
}
