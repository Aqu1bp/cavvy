import SwiftUI

@main struct CavvyApp: App {
    @State private var store = Store.shared
    @Environment(\.scenePhase) private var phase
    init() {
        AnswerIntent.act = { id, allow in
            guard let s = Store.shared.sessions.first(where: { $0.id.uuidString == id }) else { return }
            Engine.answer(s, allow ? .allow : .deny); try? await Task.sleep(for: .seconds(0.2))
        }
    }
    var body: some Scene {
        WindowGroup {
            Root().environment(store)
                .task {
                    guard store.sessions.isEmpty else { return }
                    Task { await Island.sweep(); Island.swept = true; Island.sync() }; Engine.instant = true; store.seed(); try? await Task.sleep(for: .seconds(0.12)); Engine.instant = false; store.ready = true
                    // Launch straight to a screen, for screenshots: -open sso | hooks | search | changes | settings | appearance | new
                    let o = UserDefaults.standard.string(forKey: "open") ?? ""
                    switch o {
                    case "sso": store.path = [.session(store.sessions[0])]
                    case "hooks": store.path = [.session(store.sessions[1])]
                    case "flaky": store.path = [.session(store.sessions[2])]
                    case "search": store.path = [.session(store.sessions[5])]
                    case "changes": store.path = [.session(store.sessions[5]), .changes(store.sessions[5], nil)]
                    case "settings": store.path = [.settings]
                    case "appearance": store.path = [.settings, .appearance]
                    case "plan": store.newSession(); if case .session(let s)? = store.path.last { s.mode = .plan; Engine.send("Let field reports be written offline", to: s) }
                    case "new": store.newSession()
                    default: break
                    }
                    #if DEBUG
                    // For a capture script: the screen is up.
                    try? await Task.sleep(for: .seconds(0.6)); try? Data().write(to: .temporaryDirectory.appending(path: "ready"))
                    #endif
                }
        }
        .onChange(of: phase) { _, now in
            if now == .active { Island.sync() }
            // The script plays on for a while with the app away, so the Live Activity has something to show.
            if now == .background { var id = UIBackgroundTaskIdentifier.invalid; id = UIApplication.shared.beginBackgroundTask { UIApplication.shared.endBackgroundTask(id) } }
        }
    }
}

struct Root: View {
    @Environment(Store.self) private var store
    @Environment(\.colorScheme) private var system
    var body: some View {
        @Bindable var store = store
        let p = store.theme.palette(store.theme.forced ?? store.scheme ?? system)
        NavigationStack(path: $store.path) {
            Group { if store.ready { Home() } else { p.ground.ignoresSafeArea() } }
                .navigationDestination(for: Route.self) { r in
                    switch r {
                    case .session(let s): SessionView(s: s).id(s.id)
                    case .changes(let s, let f): ChangesView(s: s, open: f)
                    case .settings: SettingsView()
                    case .appearance: AppearanceView()
                    }
                }
        }
        .environment(\.p, p)
        .tint(p.fg)
        .preferredColorScheme(store.theme.forced ?? store.scheme)
        .animation(.smooth(duration: 0.5), value: store.theme)
        .sensoryFeedback(.warning, trigger: store.needs.count) { a, b in b > a }
    }
}
