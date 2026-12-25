// What's kept of the conversations looked at (mobile/core/src/saved.ts), a file for each under its machine's name: apart
// from the core's other storage, which is read whole as the app starts. In Caches: iOS may clear it, and it isn't backed up.

import Foundation

enum Drawer {
    /// As many as are worth finding again; the ones kept longest ago go first.
    private static let most = 60
    private static let folder = URL.cachesDirectory.appending(path: "conversations")
    private static func plain(_ s: String) -> String { Data(s.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_") }
    private static func at(_ machine: String, _ name: String) -> URL { folder.appending(path: plain(machine)).appending(path: plain(name)) }

    static func put(_ machine: String, _ name: String, _ text: String) throws {
        let f = at(machine, name)
        try FileManager.default.createDirectory(at: f.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(text.utf8).write(to: f, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        let all = files()
        for f in all.sorted(by: { $0.at > $1.at }).dropFirst(most) { try? FileManager.default.removeItem(at: f.url) }
    }
    static func get(_ machine: String, _ name: String) -> String? { try? String(contentsOf: at(machine, name), encoding: .utf8) }
    /// One, or everything of a machine's (no `name`).
    static func forget(_ machine: String, _ name: String?) {
        guard let name else { return discard(folder.appending(path: plain(machine))) }
        if !machine.isEmpty { return discard(at(machine, name)) }
        for f in files() where f.url.lastPathComponent == plain(name) { discard(f.url) }
    }
    /// Nothing of `machine`'s but these.
    static func only(_ machine: String, _ names: [String]) {
        let keep = Set(names.map(plain))
        for f in files() where f.url.deletingLastPathComponent().lastPathComponent == plain(machine) && !keep.contains(f.url.lastPathComponent) { discard(f.url) }
    }
    private static func discard(_ u: URL) { try? FileManager.default.removeItem(at: u) }
    private static func files() -> [(url: URL, at: Date)] {
        let m = FileManager.default
        return ((try? m.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []).flatMap { (try? m.contentsOfDirectory(at: $0, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] }
            .map { ($0, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast) }
    }
}
