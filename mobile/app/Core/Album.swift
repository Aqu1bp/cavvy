// The pictures of the conversations looked at, as they came: gone back to, they're there at once and aren't sent again. A
// folder for each session under its machine's name, forgotten with it (Drawer.swift). In Caches, as those are.

import CryptoKit
import Foundation

actor Album {
    static let shared = Album()
    struct Page: Codable, Sendable { let data: Data, whole: Bool, version: String? }

    /// All of them together. Past it the ones not looked at for longest go, a fifth at a time.
    private let most: Int
    private let folder: URL
    private var held: Int?
    init(_ folder: URL = URL.cachesDirectory.appending(path: "pictures"), most: Int = 100 << 20) { self.folder = folder; self.most = most }

    private func at(_ machine: String, _ session: String) -> URL { folder.appending(path: Drawer.plain(machine)).appending(path: Drawer.plain(session)) }
    private func file(_ key: String) -> String { SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined() }

    func put(_ machine: String, _ session: String, _ key: String, _ pages: [Page]) {
        let e = PropertyListEncoder(); e.outputFormat = .binary
        // One this large would push out many others.
        guard let d = try? e.encode(pages), d.count <= most / 20 else { return }
        let f = at(machine, session).appending(path: file(key)), was = size(f), had = held ?? files().reduce(0) { $0 + $1.size }
        try? FileManager.default.createDirectory(at: f.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard (try? d.write(to: f, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil else { held = had; return }
        held = had - was + d.count
        if held! > most { tidy() }
    }
    /// What was kept as `key`, under whichever machine.
    func get(_ session: String, _ key: String) -> [Page]? {
        for m in inside(folder) {
            let f = m.appending(path: Drawer.plain(session)).appending(path: file(key))
            guard let d = try? Data(contentsOf: f), let pages = try? PropertyListDecoder().decode([Page].self, from: d) else { continue }
            try? FileManager.default.setAttributes([.modificationDate: Date.now], ofItemAtPath: f.path)
            return pages
        }
        return nil
    }
    /// A session's (under whichever machine, when it isn't said), or everything of a machine's (no `session`).
    func forget(_ machine: String, _ session: String?) {
        if let session { for m in inside(folder) where machine.isEmpty || m.lastPathComponent == Drawer.plain(machine) { discard(m.appending(path: Drawer.plain(session))) } } else { discard(folder.appending(path: Drawer.plain(machine))) }
    }
    /// Nothing of `machine`'s but these sessions'.
    func only(_ machine: String, _ sessions: [String]) {
        let keep = Set(sessions.map(Drawer.plain))
        for s in inside(folder.appending(path: Drawer.plain(machine))) where !keep.contains(s.lastPathComponent) { discard(s) }
    }

    private func tidy() {
        var all = files().sorted { $0.at < $1.at }[...], now = all.reduce(0) { $0 + $1.size }
        while now > most / 5 * 4, let f = all.popFirst() { try? FileManager.default.removeItem(at: f.url); now -= f.size }
        held = now
    }
    private func discard(_ u: URL) { if (try? FileManager.default.removeItem(at: u)) != nil { held = nil } }
    private func inside(_ u: URL) -> [URL] { (try? FileManager.default.contentsOfDirectory(at: u, includingPropertiesForKeys: nil)) ?? [] }
    private func size(_ u: URL) -> Int { (try? FileManager.default.attributesOfItem(atPath: u.path)[.size] as? Int) ?? 0 }
    private func files() -> [(url: URL, at: Date, size: Int)] {
        inside(folder).flatMap(inside).flatMap(inside).map { f in
            let a = try? FileManager.default.attributesOfItem(atPath: f.path)
            return (f, a?[.modificationDate] as? Date ?? .distantPast, a?[.size] as? Int ?? 0)
        }
    }
}
