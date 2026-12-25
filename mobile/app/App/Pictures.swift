import SwiftUI

/// A picture a machine has, as it was asked for: decoded (nil: it can't be drawn), whether it's all of it, and which bytes of the file it's of.
struct Got: Sendable { let im: UIImage?; let whole: Bool; var version: String? }

/// Pictures from the machines. Asked for once however many places draw one, and kept for a while: gone back to, a
/// conversation has its own at once.
@MainActor enum Shown {
    private final class Kept { let got: [Got]; init(_ g: [Got]) { got = g } }
    private static let kept: NSCache<NSString, Kept> = { let c = NSCache<NSString, Kept>(); c.totalCostLimit = 96 << 20; return c }()
    private static var coming: [String: Task<[Got], Error>] = [:]

    static func had(_ key: String) -> [Got]? { kept.object(forKey: key as NSString)?.got }

    /// What the core's `name` gives, by `key` (what it's kept as, when it's kept). `none`: it had no pictures.
    static func fetch(_ name: String, _ p: [String: Any], key: String, keep: Bool = true) async throws -> [Got] {
        if keep, let k = had(key) { return k }
        if let t = coming[key] { return try await t.value }
        let ask = jsonText(p)
        let t = Task { () async throws -> [Got] in
            let r = try await Store.engine.call(name, J.parse(ask).v as? [String: Any] ?? [:])
            // One, several, or an address alone (a thumbnail).
            let all: [J] = r.data.exists ? [r] : r.string != nil ? [r] : r.list
            var out: [Got] = []
            for x in all {
                // One that can't be drawn keeps its place, and the others theirs.
                let im = x.string.map(dataImage) ?? picture(x)
                out.append(Got(im: await im?.byPreparingForDisplay() ?? im, whole: !x["copy"].bool, version: x.version.string))
            }
            if out.allSatisfy({ $0.im == nil }) { throw LinkError(message: "", code: all.isEmpty ? "not_found" : "not_image") }
            return out
        }
        coming[key] = t
        defer { coming[key] = nil }
        let got = try await t.value
        if keep { kept.setObject(Kept(got), forKey: key as NSString, cost: got.compactMap(\.im).reduce(0) { $0 + Int($1.size.width * $1.size.height * $1.scale * $1.scale) * 4 }) }
        return got
    }

    /// As `fetch`, asked again by itself for as long as it's the connection that's in the way. `waits`: it is, or it's asked again.
    static func bring(_ name: String, _ p: [String: Any], session: String, key: String, keep: Bool = true, waits: (Bool) -> Void) async throws -> [Got] {
        var tries = 0
        while true {
            do { return try await fetch(name, p, key: key, keep: keep) } catch {
                try Task.checkCancellation()
                guard let c = (error as? LinkError)?.code, c == "disconnected" || c == "not_open" else { throw error }
                waits(true)
                // First: the conversation's own connection is known to be gone a moment after this one, and there before it answers.
                try await Task.sleep(for: .seconds(min(8, 0.5 * pow(2, Double(tries)))))
                while true {
                    let back = (try? await Store.engine.call("backOn", ["session": session]).bool) ?? true
                    try Task.checkCancellation()
                    if back { break }
                }
                tries += 1
                waits(false)
            }
        }
    }
}

/// Where a picture that isn't here yet stands.
enum Standing: Equatable {
    case loading, waiting, failed(String)
    static let changed = "The file has changed since"
    var words: String { switch self { case .loading: "Loading"; case .waiting: "Waiting for connection"; case .failed(let why): why } }
}
func why(_ e: Error) -> String {
    switch (e as? LinkError)?.code { case "not_found": "Picture not found"; case "not_image": "Not a picture"; case "limit": "Too large to show"; case "changed": Standing.changed; default: "Couldn’t load" }
}

/// Runs `load` once it's within a screen of being seen, and again when `tries` changes.
private struct Near: ViewModifier {
    let tries: Int; let load: () async -> Void
    @State private var near = false
    private struct Turn: Equatable { let near: Bool, tries: Int }
    func body(content: Content) -> some View {
        content.onGeometryChange(for: Bool.self) { g in
            let down = g.bounds(of: .scrollView(axis: .vertical)).map { $0.minY - $0.height < g.size.height && $0.maxY + $0.height > 0 } ?? true
            // A wide table's, and a row of them, too.
            let across = g.bounds(of: .scrollView(axis: .horizontal)).map { $0.minX - $0.width < g.size.width && $0.maxX + $0.width > 0 } ?? true
            return down && across
        } action: { near = $0 }
            .task(id: Turn(near: near, tries: tries)) { if near { await load() } }
    }
}
extension View { func whenNear(_ tries: Int = 0, _ load: @escaping () async -> Void) -> some View { modifier(Near(tries: tries, load: load)) } }

/// A picture in a reply, shown where it's written. `small`: in a table's cell.
struct FilePicture: View {
    @Environment(\.session) private var session
    @Environment(\.said) private var reply
    @Environment(\.p) private var p
    var path: String; var alt: String; var small = false
    @State private var got: Got?
    @State private var at = Standing.loading
    @State private var tries = 0
    /// As this reply showed it: a later one that names the file reads it again.
    private func key(_ closely: Bool) -> String { "\(session)\n\(reply)\n\(path)\n\(closely)" }
    var body: some View {
        Group {
            if let got, let im = got.im {
                Button { open(got) } label: { Image(uiImage: im).resizable().scaledToFit().clipShape(.rect(cornerRadius: small ? 8 : 12, style: .continuous)).frame(maxWidth: small ? 150 : nil, maxHeight: small ? 200 : 320, alignment: .leading) }
                    .buttonStyle(.plain).accessibilityLabel(alt.isEmpty ? "Picture" : alt)
            } else {
                Place(at: at, small: small) { at = .loading; tries += 1 }.accessibilityElement(children: .combine).accessibilityLabel("\(alt.isEmpty ? "Picture" : alt), \(at.words)")
            }
        }.whenNear(tries) { await load() }
    }
    private func open(_ g: Got) {
        let n = session, version = g.version ?? "", k = "\(key(true))\n\(version)", file = path, keep = !reply.isEmpty
        let whole: Viewer.Whole = { waits in try await Shown.bring("fileImage", ["session": n, "path": file, "closely": true, "version": version], session: n, key: k, keep: keep, waits: waits).map(\.im) }
        Viewer.show([g.im], whole: g.whole ? nil : whole)
    }
    private func load() async {
        if got != nil { return }
        do {
            got = try await Shown.bring("fileImage", ["session": session, "path": path], session: session, key: key(false), keep: !reply.isEmpty, waits: { at = $0 ? .waiting : .loading }).first
        } catch { if !Task.isCancelled { at = .failed(why(error)) } }
    }
}

/// Where a picture goes, until it's there: that it's coming, or why it isn't.
private struct Place: View {
    var at: Standing; var small: Bool; var again: () -> Void
    @Environment(\.p) private var p
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: small ? 8 : 12, style: .continuous).fill(p.fill)
            switch at {
            case .loading: Late { Waiting(size: 14) }
            case .waiting: words(small ? "Waiting" : at.words)
            case .failed(let why): Button(action: again) { VStack(spacing: 4) { words(why).foregroundStyle(p.fg2); words("Tap to retry") }.frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(.rect) }.buttonStyle(.plain)
            }
        }.frame(width: small ? 150 : nil, height: small ? 110 : 180).frame(maxWidth: small ? nil : .infinity)
    }
    private func words(_ s: String) -> some View { Text(s).font(.ui(14)).foregroundStyle(p.fg3).multilineTextAlignment(.center) }
}

/// A small picture that didn't come: opened, it says why.
struct Lost: View {
    @Environment(\.p) private var p
    var body: some View { Image(systemName: "photo.badge.exclamationmark").font(.system(size: 18)).foregroundStyle(p.fg3) }
}

/// A `data:` address, or plain base64.
func dataImage(_ s: String) -> UIImage? { Data(base64Encoded: s.hasPrefix("data:") ? String(s[s.index(after: s.firstIndex(of: ",") ?? s.startIndex)...]) : s).flatMap(UIImage.init(data:)) }
func picture(_ r: J) -> UIImage? { Data(base64Encoded: r.data.str).flatMap(UIImage.init(data:)) }
/// `said`: what of the session is being drawn (a reply), by its id. Empty for what isn't a session's, whose pictures aren't kept.
extension EnvironmentValues { @Entry var session = ""; @Entry var said = "" }
