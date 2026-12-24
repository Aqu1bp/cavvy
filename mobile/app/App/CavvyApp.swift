import SafariServices
import SwiftUI

@main struct CavvyApp: App {
    @State private var store = Store.shared
    @Environment(\.scenePhase) private var phase
    init() {
        Store.shared.start()
        Alerts.start()
        Background.start()
        Guesses.off()
        AnswerIntent.act = { id, ask, allow in await Alerts.answer(id, ask, allow) }
    }
    var body: some Scene {
        WindowGroup {
            Root().environment(store)
                .onOpenURL { u in if u.host == "pair" { store.scanned = u.absoluteString; store.sheet("pair") } else if u.host == "session" { store.show(u.lastPathComponent) } else { debugGo(u) } }
                // Midnight: Today is Yesterday.
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in if phase == .active { store.shown(true) } }
        }
        .onChange(of: phase) { was, now in
            if now == .inactive, was == .active { Background.heard() }
            if now == .active { Background.back(); store.shown(true); Alerts.check(); Alerts.seen(); Background.opened(); Island.sync() } else if now == .background { Alerts.seen(); Background.linger(); store.shown(false); Background.ask() }
        }
    }
}

/// The grey word iOS guesses comes next is part of a field's text: it would be sent, and kept, as if typed. Off in every field, as it starts being edited.
@MainActor private enum Guesses {
    static func off() {
        for n in [UITextView.textDidBeginEditingNotification, UITextField.textDidBeginEditingNotification] {
            NotificationCenter.default.addObserver(forName: n, object: nil, queue: nil) { note in
                nonisolated(unsafe) let field = note.object
                MainActor.assumeIsolated {
                    if let f = field as? UITextView, f.inlinePredictionType != .no { f.inlinePredictionType = .no; f.reloadInputViews() }
                    if let f = field as? UITextField, f.inlinePredictionType != .no { f.inlinePredictionType = .no; f.reloadInputViews() }
                }
            }
        }
    }
}

/// Straight to a screen, in a debug build in the simulator (on a phone, any page could open one): cavvy://go/browser, cavvy://page/git, cavvy://sheet/models.
@MainActor private func debugGo(_ u: URL) {
    #if DEBUG && targetEnvironment(simulator)
    let st = Store.shared, id = st.current ?? "", n = u.lastPathComponent
    var q: [String: Any] = Dictionary((URLComponents(url: u, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "" as Any) }, uniquingKeysWith: { a, _ in a })
    if q["key"] != nil { q["key"] = st.machines.first?["key"].str }
    if u.host == "act" { st.act(n, (try? JSONSerialization.jsonObject(with: Data((q["p"] as? String ?? "{}").utf8)) as? [String: Any]) ?? [:]) }
    else if u.host == "page" { if !id.isEmpty, q["id"] == nil { q["id"] = id }; st.nav.go(.page(n, jsonText(q))) }
    else if u.host == "sheet" { if !id.isEmpty { q["id"] = id }; st.sheet(n, q) }
    else if u.host == "home" { st.nav.path = [] }
    else if u.host == "turn" { for case let s as UIWindowScene in UIApplication.shared.connectedScenes { s.requestGeometryUpdate(.iOS(interfaceOrientations: n == "side" ? .landscapeRight : .portrait)) } }
    else if u.host == "session" { st.nav.path = [.session(n)] }
    else if u.host == "go" {
        let r: Route? = switch n { case "changes": .changes(id); case "folder": .changes(""); case "files": .files(id); case "search": .search(id); case "browser": .browser(id); case "simulator": .simulator(id); case "work": .work(id); case "aside": .aside(id); case "terminal": .terminal(jsonText(["id": id])); case "new": .new; case "settings": .settings; case "usage": .usage; case "archived": .archived; case "pulls": .github("pr"); case "issues": .github("issue"); case "item": .item(q["p"] as? String ?? ""); case "appearance": .appearance; case "file": .file(id, q["path"] as? String ?? "", nil); default: nil }
        if n == "changes" { st.act("changes.open", ["id": id, "scope": "session"]) }
        if n == "pulls" || n == "issues" { st.act("gh.enter", ["session": id].filter { !$0.value.isEmpty }) }
        if let r { st.nav.go(r) }
    }
    #endif
}

struct Root: View {
    @Environment(Store.self) private var store
    @Environment(\.colorScheme) private var system
    /// The session the stack is in, whatever's over it.
    private var session: String? { for case .session(let id) in store.nav.path { return id }; return nil }
    var body: some View {
        @Bindable var nav = store.nav
        @Bindable var store = store
        let p = store.theme.palette(store.theme.forced ?? store.scheme ?? system)
        NavigationStack(path: $nav.path) {
            Home().navigationDestination(for: Route.self) { Screen(route: $0) }
        }
        .environment(\.nav, nav).scrollEdgeEffectStyle(.soft, for: .all)
        .modifier(SheetHost())
        .environment(\.p, p)
        .tint(p.fg)
        .preferredColorScheme(store.theme.forced ?? store.scheme)
        .animation(.smooth(duration: 0.5), value: store.theme)
        .sensoryFeedback(.warning, trigger: store.needs.count) { a, b in b > a }
        .onChange(of: session) { _, id in if let id { store.current = id; store.act("activate", ["id": id]); Alerts.clear(id) } else { store.current = nil; store.act("leave") } }
        .fullScreenCover(isPresented: .init(get: { store.page != nil }, set: { if !$0 { store.page = nil } })) { if let u = store.page { Safari(url: u).ignoresSafeArea() } }
        .fullScreenCover(isPresented: .init(get: { !Viewer.shared.images.isEmpty }, set: { if !$0 { Viewer.shared.images = [] } })) { ViewerScreen() }
    }
}
private struct Safari: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context _: Context) -> SFSafariViewController { SFSafariViewController(url: url) }
    func updateUIViewController(_: SFSafariViewController, context _: Context) {}
}

struct Screen: View {
    let route: Route
    var body: some View {
        switch route {
        case .session(let id): SessionScreen(id: id).id(id)
        case .new: StartScreen()
        case .changes(let id): ChangesScreen(id: id)
        case .files(let id): FilesScreen(id: id)
        case .file(let id, let path, let line): FileScreen(id: id, path: path, line: line).id(path)
        case .search(let id): SearchScreen(id: id)
        case .browser(let id): BrowserScreen(id: id)
        case .simulator(let id): SimulatorScreen(id: id)
        case .work(let id): WorkScreen(id: id)
        case .agent(let id, let a): AgentScreen(id: id, agent: a)
        case .aside(let id): AsideScreen(id: id)
        case .step(let id, let ids): StepView(session: id, ids: ids)
        case .worked(let id, let at): WorkedView(session: id, at: J.parse(at))
        case .terminal(let at): TerminalScreen(at: J.parse(at).v as? [String: Any] ?? [:])
        case .page(let n, let ps): PageView(name: n, params: J.parse(ps).v as? [String: Any] ?? [:])
        case .settings: PageView(name: "settings", params: [:])
        case .appearance: AppearanceView()
        case .archived: ArchivedScreen()
        case .usage: UsageScreen()
        case .github(let k): GithubScreen(kind: k)
        case .item(let at): GithubItem(at: J.parse(at)).id(at)
        }
    }
}
