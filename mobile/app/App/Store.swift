import Network
import Security
import SafariServices
import SwiftUI
import UserNotifications

/// One of the core's views (mobile/core/src/views), kept up to date for as long as something holds this.
@MainActor @Observable final class Live {
    fileprivate(set) var v = J()
    @ObservationIgnored nonisolated let id: String
    private static var n = 0
    init(_ name: String, _ params: [String: Any] = [:], id fixed: String? = nil) {
        Live.n += 1; id = fixed ?? "v\(Live.n)"
        Store.shared.lives[id] = .init(live: self)
        Store.engine.tell("open", [id, name, jsonText(params)])
    }
    deinit { let id = id; Store.engine.tell("close", [id]); Task { @MainActor in Store.shared.lives[id] = nil } }
}

/// Draws from a view: `content` is given what it says, empty until it has said something.
struct Watch<C: View>: View {
    let name: String; var params: [String: Any] = [:]
    /// What in `params` can change while it's up: asked again with them then.
    var key = ""
    @ViewBuilder let content: (J) -> C
    @State private var live: Live?
    var body: some View { content(live?.v ?? J()).onAppear { if live == nil { live = Live(name, params) } }.onChange(of: key) { live = Live(name, params) } }
}

enum Route: Hashable {
    case session(String), new, changes(String), files(String?), file(String?, String, Int?, project: String? = nil), search(String?), browser(String), simulator(String), work(String), agent(String, String), aside(String)
    /// A step of a session's work, and a turn's whole work (or a run of it): what the panel shows.
    case step(String, [String]), worked(String, String)
    case terminal(String), page(String, String), settings, appearance, archived, usage
    /// Pull requests or issues ("pr", "issue"), and one of them.
    case github(String), item(String)
    /// Tasks agents have suggested, and one of them.
    case suggested, task(String)
    /// A page by the core's name for it: a screen of its own where it has one.
    static func to(_ page: String, _ p: J) -> Route {
        switch page {
        case "appearance": .appearance
        case "archived": .archived
        case "usage": .usage
        case "terminal": .terminal(jsonText(p.v ?? [:]))
        default: .page(page, jsonText(p.v ?? [:]))
        }
    }
}

/// Where one stack of screens is: the app's, or a sheet's.
@MainActor @Observable final class Nav {
    nonisolated init() {}
    var path: [Route] = []
    @ObservationIgnored var dismiss: (() -> Void)?
    func go(_ r: Route) { if path.last != r { path.append(r) } }
    func back(_ n: Int = 1) { if path.count >= n { path.removeLast(n) } else { path = []; dismiss?() } }
}
extension EnvironmentValues { @Entry var nav = Nav() }

/// A sheet over the app: one the core asks for, or one opened here.
struct Asked: Identifiable, Equatable {
    let page: String; let params: J; var core = true
    var id: String { "\(core)\(page)\(jsonText(params.v ?? [:]))" }
}

@MainActor @Observable final class Store {
    static let shared = Store()
    struct Weak { weak var live: Live? }
    @ObservationIgnored fileprivate var lives: [String: Weak] = [:]

    // MARK: The core and the connection

    nonisolated static let inbox = Inbox()
    nonisolated private static let listID = "sessions"
    nonisolated static let engine = Engine(folder: URL.applicationSupportDirectory.appending(path: "core"), emitted: { inbox.put($0, $1, $2) }, log: { print("core:", $0) })
    nonisolated static let link = Link(key: { try phoneKey() })

    /// What the core said, taken to the main thread together: a screen redraws once for all of it.
    final class Inbox: @unchecked Sendable {
        private let lock = NSLock()
        private var views: [String: J] = [:], stream: [(String, J)] = [], due = false
        // Keep just the list's original JSON, with the view it belongs to. Leaving
        // the app shouldn't sort and encode hundreds of rows on the main thread.
        private var list: String?
        func put(_ id: String, _ v: J, _ json: String) {
            lock.lock(); defer { lock.unlock() }
            if id == Store.listID { list = json }
            if id.hasPrefix("term:") { stream.append((String(id.dropFirst(5)), v)) } else { views[id] = v }
            if due { return }
            due = true
            DispatchQueue.main.async { [self] in
                lock.lock(); let v = views, s = stream, text = list; views = [:]; stream = []; list = nil; due = false; lock.unlock()
                MainActor.assumeIsolated { Store.shared.heard(v, text); for (tab, out) in s { Terminals.feed(tab, out) } }
            }
        }
    }
    private func heard(_ all: [String: J], _ list: String?) {
        if let list { listText = list }
        for (id, v) in all { guard let l = lives[id]?.live else { lives[id] = nil; continue }; if !held(l, v) { l.v = v } }
        if all[at.id] != nil { follow() }
        if all[asks.id] != nil { asked() }
        if all[outside.id] != nil || all[sessions.id] != nil { Background.heard() }
        if all[outside.id] != nil { Island.sync() }
        if all[sessions.id] != nil {
            Alerts.badge(needs.count)
            if kept != machines.map({ $0["key"].str }) || (keptPartial && !partial) { keepList() }
            if let m = machine, sessions.v.exists, !machines.contains(where: { $0["key"].str == m }) { machine = nil }
        }
    }

    // MARK: The list as it was last seen, until the machines answer

    private static let last = URL.applicationSupportDirectory.appending(path: "list.json")
    /// The core's list while it still waits for a machine, and until when the last one stands in for it.
    @ObservationIgnored private var early: J?
    @ObservationIgnored private var standsUntil: Date?
    var standing: Bool { standsUntil != nil }
    private func stand() {
        guard let t = try? String(contentsOf: Self.last, encoding: .utf8) else { return }
        sessions.v = J.parse(t); kept = machines.map { $0["key"].str }; keptPartial = partial; standsUntil = .now + 3
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [self] in standsUntil = nil; if let e = early { early = nil; sessions.v = e; keepList(); Background.heard() } }
    }
    private func held(_ l: Live, _ v: J) -> Bool {
        guard l === sessions, standsUntil != nil else { return false }
        if v.early.bool, kept == v.machines.list.map({ $0["key"].str }) { early = v; return true }
        early = nil; standsUntil = nil
        return false
    }
    /// The machines in the list as it was last kept: one paired or removed is kept at once, or a start after the app was closed for good still asks for a code.
    @ObservationIgnored private var kept: [String]?
    @ObservationIgnored private var keptPartial = false
    @ObservationIgnored private var listText: String?
    private var partial: Bool { !sessions.v.loaded.bool || sessions.v.early.bool || machines.contains(where: \.partial.bool) }
    private func keepList() {
        guard standsUntil == nil, sessions.v.exists, let listText else { return }
        let keys = machines.map { $0["key"].str }, incomplete = partial
        // Keep a complete list across a short switch during a refresh. Pairing
        // or removing a machine still replaces the previous list immediately.
        if incomplete && !keptPartial && kept == keys { return }
        do {
            try Data(listText.utf8).write(to: Self.last, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            kept = keys; keptPartial = incomplete
        } catch { /* Keep the previous list and try again the next time. */ }
    }

    @ObservationIgnored private(set) var sessions: Live!
    @ObservationIgnored private(set) var toasts: Live!
    @ObservationIgnored private var at: Live!
    @ObservationIgnored private var asks: Live!
    @ObservationIgnored private(set) var outside: Live!
    var rows: [J] { sessions.v.rows.list }
    var machines: [J] { sessions.v.machines.list }
    func row(_ id: String) -> J { let v = sessions.v; for l in [v.rows, v.settled, v.snoozed] { if let r = l.list.first(where: { $0.id.str == id }) { return r } }; return J() }
    var needs: [J] { rows.filter { $0.status.str == "needs" } }
    var busy: Double { min(1, Double(rows.count { $0.status.str == "working" }) / 3) }

    /// Does something by the core's name for it. What went wrong is said as a toast; what it returned is given back.
    @discardableResult func run(_ name: String, _ p: [String: Any] = [:]) async -> J {
        do { return try await Self.engine.call(name, p) } catch {
            let m = (error as? LinkError)?.message ?? "\(error)"
            _ = try? await Self.engine.call("say", ["text": m, "level": "error"])
            return J()
        }
    }
    func act(_ name: String, _ p: [String: Any] = [:]) { Task { await run(name, p) } }
    /// In the order they're said, with nothing to wait for: what's typed, a terminal's keys.
    func tell(_ name: String, _ p: [String: Any] = [:]) { Self.engine.tell("call", [0, name, jsonText(p)]) }

    /// A row's or a button's `do`, with what a control adds, then where it leads.
    func perform(_ d: J, _ extra: [String: Any] = [:], in nav: Nav, closes: Bool = false) {
        var p = d[1].v as? [String: Any] ?? [:]
        if d[0].str == "go" { let page = p.removeValue(forKey: "page") as? String ?? ""; if page == "pair" { sheet("pair") } else { nav.go(.to(page, J(p))) }; return }
        p.merge(extra) { _, new in new }
        Task {
            let r = await run(d[0].str, p)
            if let id = r["open"].string { show(id) }
            else if r["home"].bool { home() }
            else if let n = r["close"].int { nav.back(n) }
            // An issue just made: to it, from the list under the sheet.
            else if r.made.exists { nav.back(); self.nav.item(["on": r.on.str, "cwd": r.cwd.str, "kind": "issue", "number": r.made.int ?? 0]) }
            else if closes { nav.back() }
        }
    }

    // MARK: Where the app is

    let nav = Nav()
    /// The session last on screen.
    var current: String?
    var sheets: [Asked] = []
    /// A side chat's first question, by its session, until it's there; and those on their way. No chat has it as its draft yet.
    var asideText: [String: String] = [:]
    private(set) var asideAsked: Set<String> = []
    func askAside(_ id: String) {
        guard let q = asideText[id], asideAsked.insert(id).inserted else { return }
        Task {
            let clear = await run("aside.ask", ["id": id, "text": q]).bool
            if clear, asideText[id] == q { asideText[id] = nil }
            asideAsked.remove(id)
        }
    }
    /// The new-session screen that's up: a message sent from an earlier one doesn't take it along.
    @ObservationIgnored var writingOn = 0
    /// A pairing link the app was opened with.
    var scanned: String?

    /// To a session, from anywhere: nothing's over it.
    /// What a line's button said to show.
    func said(_ r: J) {
        if let id = r["open"].string { show(id) }
        else if r["home"].bool { if nav.path == [.new] { clear() } else { home() } }
        else if let id = r["id"].string, let r: Route = ["browser": .browser(id), "simulator": .simulator(id)][r["live"].str] { clear(); nav.go(r) }
    }
    func show(_ id: String) { clear(); if nav.path != [.session(id)] { nav.path = [.session(id)] } }
    /// The core shows the fork as it's made. Back on the list by then, it's opened from there, as one asked for there is.
    func fork(_ id: String, _ turn: String? = nil) { Task { if let made = await run("fork", turn.map { ["id": id, "turn": $0] } ?? ["id": id]).open.string, !nav.path.contains(.session(made)) { show(made) } } }
    /// Session `id` is no more: out of its screens.
    func left(_ id: String) { if nav.path.contains(.session(id)) { clear(); nav.path = [] } }
    /// To a new session where the core put it: on that machine, in that folder.
    func home() { clear(); placed = true; nav.path = [.new] }
    @ObservationIgnored var placed = false
    /// To the lists: a session's project's, or the last one's.
    func github(_ kind: String, session: String? = nil, in nav: Nav) { var q: [String: Any] = [:]; q["session"] = session; q["on"] = machine; act("gh.enter", q); nav.go(.github(kind)) }
    func enter(_ id: String) {
        // A tap can land on the saved list before the core has its rows.
        var p = ["id": id]
        if standing { p["on"] = row(id).machine.string }
        act("activate", p)
    }
    private func clear() { for s in sheets { away(s) } }
    /// From New session to what it made. A side chat asked for with it is the core's own and stays; the sheets of the screen it was sent from go.
    func made(_ id: String) { sheets.removeAll { !$0.core }; nav.path = [.session(id)] }
    /// The core went to a session itself: a fork, a new session's first message, a suggestion opened. Not from the list, which opens what it's given.
    private func follow() {
        guard let id = at.v.id.string, !nav.path.contains(.session(id)) else { return }
        if case .session? = nav.path.first { nav.path = [.session(id)] } else if case .github? = nav.path.first { nav.path = [.session(id)] } else if nav.path == [.new] { made(id) } else if nav.path.first == .new { act("leave") }
    }
    func sheet(_ page: String, _ p: [String: Any] = [:]) { let a = Asked(page: page, params: J(p), core: false); if !sheets.contains(a) { sheets.append(a) } }
    func away(_ a: Asked) {
        guard let i = sheets.firstIndex(of: a) else { return }
        for s in sheets[i...] where s.core {
            var p: [String: Any] = ["page": s.page]
            if let seq = s.params.seq.int { p["seq"] = seq }
            act("sheet.away", p)
        }
        sheets.removeSubrange(i...)
    }
    private func asked() {
        // The first covers the rest.
        let up = asks.v.up.list.reversed().map { Asked(page: $0.page.str, params: $0.params) }
        sheets.removeAll { s in s.core && !up.contains(s) }
        for a in up where !sheets.contains(a) { sheets.append(a) }
    }

    // MARK: This phone's own

    var theme: Theme { didSet { UserDefaults.standard.set(theme.id, forKey: "theme") } }
    var scheme: ColorScheme? { didSet { UserDefaults.standard.set(scheme == nil ? "" : scheme == .dark ? "dark" : "light", forKey: "scheme") } }
    var island: Bool { didSet { UserDefaults.standard.set(island, forKey: "island"); Island.sync() } }
    /// The list shows this machine's alone.
    var machine: String?

    init() {
        let d = UserDefaults.standard
        d.register(defaults: ["island": true])
        theme = Theme.all.first { $0.id == d.string(forKey: "theme") } ?? Theme.all[0]
        scheme = d.string(forKey: "scheme") == "dark" ? .dark : d.string(forKey: "scheme") == "light" ? .light : nil
        island = d.bool(forKey: "island")
    }

    func start() {
        guard sessions == nil else { return }
        let e = Self.engine, link = Self.link
        @Sendable func s(_ p: [String: Any], _ k: String) -> String { p[k] as? String ?? "" }
        @Sendable func n(_ p: [String: Any], _ k: String) -> Int { (p[k] as? NSNumber)?.intValue ?? 0 }
        e.on("pair") { try await link.pair(s($0, "url"), name: s($0, "name")) }
        e.on("connect") { try await link.connect(s($0, "id"), relay: $0["relay"] as? String, brings: $0["brings"] as? Bool ?? false) }
        e.on("received") { await link.received(n($0, "port"), ifQuiet: ($0["ifQuiet"] as? NSNumber)?.int64Value) }
        e.on("card") { try await link.card(s($0, "id"), relay: $0["relay"] as? String) }
        e.on("lane") { var r = try await link.connect(s($0, "id"), relay: $0["relay"] as? String, brings: $0["brings"] as? Bool ?? false); r["port"] = await link.pictures(beside: r["port"] as? Int ?? 0); return r }
        e.on("keep") { try Drawer.put(s($0, "in"), s($0, "name"), s($0, "text")); return true }
        e.on("kept") { ["text": Drawer.get(s($0, "in"), s($0, "name")) as Any? ?? NSNull()] }
        e.on("only") { let at = s($0, "in"), names = $0["names"] as? [String] ?? []; Drawer.only(at, names); await Album.shared.only(at, names); return true }
        e.on("forget") { let at = s($0, "in"), name = $0["name"] as? String; Drawer.forget(at, name); await Album.shared.forget(at, name); return true }
        e.on("machines") { try await link.machines(s($0, "id")) }
        e.on("disconnect") { await link.disconnect(s($0, "id")); return true }
        e.on("forward") { try await link.forward(s($0, "id"), relay: $0["relay"] as? String, port: n($0, "port"), local: n($0, "local")) }
        e.on("unforward") { await link.unforward(s($0, "id"), port: n($0, "port")); return true }
        e.on("notify") { await Alerts.say(id: s($0, "id"), title: s($0, "title"), body: s($0, "body"), session: $0["session"] as? String); return true }
        e.on("copy") { let t = s($0, "text"); await MainActor.run { UIPasteboard.general.string = t }; return true }
        e.on("open") { let u = URL(string: s($0, "url")); await MainActor.run { if let u { Store.shared.open(u) } }; return true }
        let js = Bundle.main.url(forResource: "core", withExtension: "js", subdirectory: "Script").flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""
        e.start(script: js, name: UIDevice.current.name, background: UIApplication.shared.applicationState == .background)
        sessions = Live("sessions", id: Self.listID); toasts = Live("toasts"); at = Live("at"); asks = Live("sheets"); outside = Live("outside")
        stand()
        // Wi-Fi to cellular, or a network at all again: tried at once, not when the next try is due.
        network.pathUpdateHandler = { [weak self] path in
            let now = path.status == .satisfied ? path.availableInterfaces.map { (path.usesInterfaceType($0.type) ? "+" : "-") + $0.name }.sorted().joined(separator: " ") : ""
            Task { @MainActor in
                guard let self else { return }
                let was = self.networkWas; self.networkWas = now
                guard let was, was != now else { if now.isEmpty { await link.network(false) }; return }
                await link.network(!now.isEmpty)
                if !now.isEmpty { Self.engine.tell("online", []) }
            }
        }
        network.start(queue: .global(qos: .utility))
    }
    @ObservationIgnored private let network = NWPathMonitor()
    @ObservationIgnored private var networkWas: String?
    /// A page in the app, over what's there: a sign-in that ends on this phone's own port needs the app to stay awake.
    func open(_ u: URL) { if u.scheme == "http" || u.scheme == "https" { present(SFSafariViewController(url: u)) } else { UIApplication.shared.open(u) } }

    /// Midnight: Today is Yesterday.
    func dayTurned() { Self.engine.tell("dayTurned", []) }
    @ObservationIgnored private var front = false
    /// The app is on screen again, or leaves it.
    func shown(_ on: Bool) {
        // A temporary interruption (Control Centre, a system prompt) didn't put us to sleep.
        if on && front { return }
        front = on
        Task { await Self.link.pulse(on) { quiet, none in Self.engine.tell("line", [quiet, none]) } }
        if on {
            Task {
                await Self.link.reopen()
                guard front else { return }
                Self.engine.tell("shown", [true])
                await Self.link.networkChanged()
            }
        }
        else { Self.engine.tell("shown", [false]); Self.engine.settle(); keepList() }
    }
}

/// This phone's key, made once: in the Keychain, on this phone alone.
private func phoneKey() throws -> Data {
    let at: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.cavvy.link", kSecAttrAccount: "key"]
    var out: CFTypeRef?
    if SecItemCopyMatching(at.merging([kSecReturnData: true]) { a, _ in a } as CFDictionary, &out) == errSecSuccess, let d = out as? Data, d.count == 32 { return d }
    var b = Data(count: 32)
    guard b.withUnsafeMutableBytes({ SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }) == errSecSuccess else { throw LinkError(message: "This iPhone couldn't make a key.") }
    let s = SecItemAdd(at.merging([kSecValueData: b, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { a, _ in a } as CFDictionary, nil)
    guard s == errSecSuccess else { throw LinkError(message: "This iPhone couldn't keep its key (\(s)).") }
    return b
}
