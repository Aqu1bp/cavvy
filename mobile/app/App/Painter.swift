import JavaScriptCore
import SwiftUI

/// Colours code as the window does, with its own highlighter (mobile/core/src/paint.ts), on a thread of its own: the
/// core has nothing to wait for while a long file is read. Started by the first code shown; let go when memory's short.
final class Painter: @unchecked Sendable {
    static let shared = Painter()
    /// Each line as lengths and kinds in turn.
    typealias Lines = [[Int]]
    private final class Box { let lines: Lines?; init(_ l: Lines?) { lines = l } }
    private let kept: NSCache<NSString, Box> = { let c = NSCache<NSString, Box>(); c.countLimit = 300; c.totalCostLimit = 4_000_000; return c }()
    private let more = DispatchSemaphore(value: 0), lock = NSLock()
    private var jobs: [(String, String, @Sendable (Lines?) -> Void)] = []
    private var drop = false
    private var js: JSContext?

    private init() {
        let t = Thread { [self] in while true { more.wait(); autoreleasepool { next() } } }
        // Its grammars nest deep.
        t.name = "cavvy.paint"; t.stackSize = 8 << 20; t.qualityOfService = .userInitiated; t.start()
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { [self] _ in lock.withLock { drop = true }; more.signal() }
    }
    private func next() {
        let (job, off) = lock.withLock { let d = drop; drop = false; return (jobs.isEmpty ? nil : jobs.removeFirst(), d) }
        if off { js = nil }
        guard let (code, lang, done) = job else { return }
        if js == nil, let c = JSContext(), let s = Bundle.main.url(forResource: "paint", withExtension: "js", subdirectory: "Script").flatMap({ try? String(contentsOf: $0, encoding: .utf8) }) { c.name = "Cavvy paint"; c.evaluateScript(s); js = c }
        var said: Lines?
        let back: @convention(block) (String) -> Void = { said = (J.parse($0).v as? [[NSNumber]])?.map { $0.map(\.intValue) } }
        // Nothing it waits on but its own promises, which are done by the time this returns.
        js?.objectForKeyedSubscript("paint")?.call(withArguments: [code, lang, JSValue(object: back, in: js)!])
        kept.setObject(.init(said), forKey: Self.key(code, lang), cost: code.utf16.count)
        done(said)
    }
    private static func key(_ code: String, _ lang: String) -> NSString { "\(lang)\n\(code)" as NSString }
    /// Known already: `.some(nil)` when it's a language it has no grammar for.
    func known(_ code: String, _ lang: String) -> Lines?? { kept.object(forKey: Self.key(code, lang)).map(\.lines) }
    /// `lang`: a language, or the file it's from.
    func lines(_ code: String, _ lang: String) async -> Lines? {
        if lang.isEmpty || code.utf16.count > 200_000 { return nil }
        if let k = known(code, lang) { return k }
        return await withCheckedContinuation { k in lock.withLock { jobs.append((code, lang, { k.resume(returning: $0) })) }; more.signal() }
    }
}

/// Code as its lines are coloured: plain until they are, and the ones it had while more of it is being written.
struct Coloured<C: View>: View {
    var code: String, lang: String
    @ViewBuilder var content: (Painter.Lines?) -> C
    @State private var got: Painter.Lines?
    var body: some View {
        content((Painter.shared.known(code, lang) ?? nil) ?? got)
            .task(id: "\(lang)\n\(code)") {
                let l = await Painter.shared.lines(code, lang)
                if !Task.isCancelled, l != nil || got != nil { got = l }
            }
    }
}

/// A line in its colours. `runs` is another line's when they don't add up to this one: then it's plain.
@MainActor func paint(_ line: String, _ runs: [Int]?, _ p: Palette, _ size: CGFloat) -> AttributedString {
    var a = AttributedString(line.isEmpty ? " " : line); a.font = .code(size); a.foregroundColor = p.fg
    guard let runs, !line.isEmpty, stride(from: 0, to: runs.count, by: 2).reduce(0, { $0 + runs[$1] }) == line.utf16.count else { return a }
    let key = "\(p.scene.rawValue)\(p.dark)\(size)\(runs)\(line)" as NSString
    if let k = painted.object(forKey: key) { return k.a }
    var out = AttributedString(), at = line.utf16.startIndex
    for i in stride(from: 0, to: runs.count - 1, by: 2) {
        let end = line.utf16.index(at, offsetBy: runs[i])
        var x = AttributedString(String(line[at..<end])); x.foregroundColor = switch runs[i + 1] { case 1: p.kw; case 2: p.str; case 3: p.fn; case 4: p.com; case 5: p.typ; case 6: p.fg2; default: p.fg }
        out += x; at = end
    }
    out.font = .code(size); painted.setObject(.init(out), forKey: key); return out
}
@MainActor private let painted: NSCache<NSString, Painted> = { let c = NSCache<NSString, Painted>(); c.countLimit = 6000; return c }()
private final class Painted { let a: AttributedString; init(_ a: AttributedString) { self.a = a } }
