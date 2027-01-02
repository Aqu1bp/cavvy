import CryptoKit
import Foundation

public enum SpeechFailure: LocalizedError {
    case missingModel, wrongPack, storage, engine, decode, repetition, emptyFile, unsupported, tooMuchAudio
    public var errorDescription: String? {
        switch self {
        case .missingModel: return "Import a Compact speech model first."
        case .wrongPack: return "Choose a complete Cavvy Compact model."
        case .storage: return "Check available space and try the import again."
        case .engine: return "Couldn’t open Compact. Try importing it again."
        case .decode: return "Couldn’t finish that recording. Try a shorter clip."
        case .repetition: return "Some speech couldn’t be transcribed."
        case .emptyFile: return "Choose a local recording with an audio track."
        case .unsupported: return "Can’t read this format. Try an M4A or WAV file."
        case .tooMuchAudio: return "Transcription fell behind. Try a shorter recording."
        }
    }
}

/// A .cavvyspeech file contains the original Q5 file followed by Silero, without
/// compression. Never hand arbitrary bytes from a file picker to either native parser.
public struct SpeechPack: Sendable {
    static let models: Set<String> = [
        "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2", // Whisper large-v3-turbo Q5_0
        "2d362d9cc64cf79d98a1e8349b95f9472b26b36fde847276bdc5c9384402ef77", // Compact
    ]
    static let detector = "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987"
    static let speechBytes = 574_041_195, detectorBytes = 885_098
    let folder: URL
    var model: URL { folder.appendingPathComponent("model.bin") }
    var vad: URL { folder.appendingPathComponent("silero.bin") }

    public init() {
        folder = URL.applicationSupportDirectory.appendingPathComponent("Offline Speech", isDirectory: true)
    }

    init(folder: URL) { self.folder = folder }

    public var installed: Bool {
        guard let hash = try? String(contentsOf: folder.appendingPathComponent("checked"), encoding: .utf8),
              Self.models.contains(hash) else { return false }
        return (try? model.resourceValues(forKeys: [.fileSizeKey]).fileSize) == Self.speechBytes &&
            (try? vad.resourceValues(forKeys: [.fileSizeKey]).fileSize) == Self.detectorBytes
    }

    public func install(from source: URL) async throws {
        let scope = source.startAccessingSecurityScopedResource()
        defer { if scope { source.stopAccessingSecurityScopedResource() } }
        guard source.isFileURL, (try? source.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
              (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) == Self.speechBytes + Self.detectorBytes,
              let input = try? FileHandle(forReadingFrom: source) else { throw SpeechFailure.wrongPack }
        defer { try? input.close() }
        let fm = FileManager.default
        var incoming = folder.deletingLastPathComponent().appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: incoming, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: incoming) }
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try incoming.setResourceValues(flags)
        let next = SpeechPack(folder: incoming)
        let hash = try Self.copy(input, to: next.model, count: Self.speechBytes, accepted: Self.models)
        _ = try Self.copy(input, to: next.vad, count: Self.detectorBytes, accepted: [Self.detector])
        guard try input.read(upToCount: 1)?.isEmpty != false else { throw SpeechFailure.wrongPack }
        try hash.write(to: incoming.appendingPathComponent("checked"), atomically: true, encoding: .utf8)
        try Task.checkCancellation()
        if fm.fileExists(atPath: folder.path) {
            _ = try fm.replaceItemAt(folder, withItemAt: incoming)
        } else {
            try fm.moveItem(at: incoming, to: folder)
        }
    }

    static func copy(_ input: FileHandle, to url: URL, count: Int, accepted: Set<String>) throws -> String {
        guard FileManager.default.createFile(atPath: url.path, contents: nil) else { throw SpeechFailure.storage }
        let output = try FileHandle(forWritingTo: url)
        defer { try? output.close() }
        var remaining = count
        var hasher = SHA256()
        while remaining > 0 {
            try Task.checkCancellation()
            guard let block = try autoreleasepool(invoking: { try input.read(upToCount: min(remaining, 1 << 20)) }),
                  !block.isEmpty else { throw SpeechFailure.wrongPack }
            remaining -= block.count
            hasher.update(data: block)
            try output.write(contentsOf: block)
        }
        let hash = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard accepted.contains(hash) else { throw SpeechFailure.wrongPack }
        return hash
    }
}
