import AVFoundation
import SwiftUI

/// The sheets over the app, each over the one before it.
struct SheetHost: ViewModifier {
    var level = 0
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    func body(content: Content) -> some View {
        content.sheet(item: .init(get: { store.sheets.indices.contains(level) ? store.sheets[level] : nil }, set: { n in if n == nil, store.sheets.indices.contains(level) { store.away(store.sheets[level]) } })) { a in
            SheetScreen(a: a).modifier(SheetHost(level: level + 1)).environment(\.p, p).environment(store).preferredColorScheme(p.dark ? .dark : .light)
        }
    }
}

struct SheetScreen: View {
    let a: Asked
    @State private var nav = Nav()
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    private var id: String? { a.params.id.string }
    private var params: [String: Any] { a.params.v as? [String: Any] ?? [:] }
    var body: some View {
        Group {
            switch a.page {
            case "models": ModelSheet(id: id).presentationDragIndicator(.visible)
            case "pair": PairScreen()
            case "select": stack(.large) { ScrollView { SelectText(text: a.params.text.str, code: a.params.code.bool).frame(maxWidth: .infinity).padding(.horizontal, 16) }.background(p.card.ignoresSafeArea()).navigationTitle(a.params.title.string ?? "Select text") }
            case "step": stack(.medium) { StepView(session: a.params.session.str, ids: a.params.ids.strings) }
            case "worked": stack(.medium) { WorkedView(session: a.params.session.str, at: a.params.at) }
            case "steps": stack(.medium) { Watch(name: "session", params: ["id": id ?? ""]) { v in ScrollView { Todos(list: v.steps["list"].list).frame(maxWidth: .infinity, alignment: .leading).padding(24) }.background(p.card.ignoresSafeArea()).navigationTitle(v.steps.exists ? "\(v.steps.done.int ?? 0) of \(v.steps.total.int ?? 0) steps" : "Steps") } }
            case "goal": stack(.medium) { GoalView(id: id ?? "") }
            case "schedules": stack(.medium) { SchedulesView(id: id ?? "") }
            case "history": stack(.large) { HistoryView(id: id) }
            case "suggestion": stack(.large, own: true) { SuggestionEditor(session: a.params.session.str, task: a.params.task.str, page: a.params.page.bool) }
            case "suggested-sort": stack(.height(372), own: true) { SuggestedSort() }
            case "usage": stack(.large, own: true) { UsageScreen() }
            case "appearance": stack(.large) { AppearanceView() }
            case "find": FindSheet()
            case "terminal": stack(.large) { TerminalScreen(at: params) }
            case "aside": stack(.large, own: true) { AsideScreen(id: id ?? "") }
            case "gh-write": stack(.large, own: true) { GithubWrite(at: params) }
            case "work": stack(.large, own: true) { WorkScreen(id: id ?? "") }
            default: stack(a.page == "snooze" ? .height(484) : small.contains(a.page) ? .medium : .large, own: true) { PageView(name: a.page, params: params) }
            }
        }.presentationBackground(p.card).tint(p.fg).onAppear { nav.dismiss = { store.away(a) } }
    }
    private let small: Set = ["trust", "archive", "snooze", "context", "changes-view", "modes", "scripts", "gh-projects", "gh-pick", "gh-edit", "gh-review", "add-machine"]
    /// `own`: what's in it says what happened itself, over its buttons.
    private func stack<C: View>(_ d: PresentationDetent, own: Bool = false, @ViewBuilder _ c: () -> C) -> some View {
        NavigationStack(path: $nav.path) {
            c().safeAreaInset(edge: .bottom) { if !own { ToastView().padding(.horizontal, 16) } }.navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { store.away(a) } } }
                .navigationDestination(for: Route.self) { r in
                    // These have no buttons of their own at the foot to say it over.
                    let bare = switch r { case .step, .worked: true; default: false }
                    Screen(route: r).safeAreaInset(edge: .bottom) { if bare { ToastView().padding(.horizontal, 16) } }
                }
        }
        .scrollEdgeEffectStyle(.soft, for: .all).environment(\.nav, nav).environment(\.inSheet, true).presentationDetents(d == .large ? [.large] : [d, .large]).presentationDragIndicator(d == .large ? .hidden : .visible)
    }
}

/// Text to pick a part of.
private struct SelectText: UIViewRepresentable {
    var text: String; var code = false
    func makeUIView(context _: Context) -> UITextView { let v = UITextView(); v.isEditable = false; v.isScrollEnabled = false; v.backgroundColor = .clear; v.font = code ? UIFont(name: "GeistMono-Regular", size: 13.5) ?? .monospacedSystemFont(ofSize: 13.5, weight: .regular) : UIFont(name: "Geist-Regular", size: 16.5); v.text = text; v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal); return v }
    func updateUIView(_: UITextView, context _: Context) {}
    func sizeThatFits(_ s: ProposedViewSize, uiView: UITextView, context _: Context) -> CGSize? { let w = s.width ?? 340; return .init(width: w, height: uiView.sizeThatFits(.init(width: w, height: .greatestFiniteMagnitude)).height) }
}

private struct GoalView: View {
    var id: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.p) private var p
    var body: some View {
        Watch(name: "goal", params: ["id": id]) { v in
            ScrollView { VStack(alignment: .leading, spacing: 14) {
                Text(v.text.str).font(.ui(18, .medium)).lineSpacing(4).foregroundStyle(p.fg).textSelection(.enabled)
                Text(v.line.str).font(.ui(15)).foregroundStyle(p.fg3)
                ForEach(v.details.strings, id: \.self) { Text($0).font(.ui(15)).lineSpacing(3).foregroundStyle(p.fg2) }
                HStack(spacing: 8) { if v.pausable.bool { Button(v.state.str == "paused" ? "Resume" : "Pause") { Store.shared.act("goal", ["id": id, "do": v.state.str == "paused" ? "resume" : "pause"]) }.buttonStyle(Press(kind: .quiet, height: 46)) }; Button("Clear") { Store.shared.act("goal", ["id": id, "do": "clear"]); dismiss() }.buttonStyle(Press(kind: .danger, height: 46)) }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(24) }.background(p.card.ignoresSafeArea()).navigationTitle("Goal")
        }
    }
}
private struct SchedulesView: View {
    var id: String
    @Environment(\.p) private var p
    var body: some View {
        Watch(name: "schedules", params: ["id": id]) { v in
            ScrollView { VStack(alignment: .leading, spacing: 0) { ForEach(v.rows.list, id: \.id.str) { s in
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) { Text(s.text.str).font(.ui(16)).foregroundStyle(s.paused.bool ? p.fg3 : p.fg).lineLimit(3); if let w = s.when.string { Text(s.paused.bool ? "Paused" : w).font(.ui(14)).foregroundStyle(s.due.bool ? p.warn : p.fg3) } }
                    Spacer(minLength: 4)
                    Menu {
                        if s.kind.str != "resume" { Button(s.paused.bool ? "Resume" : "Pause", systemImage: s.paused.bool ? "play" : "pause") { act(s, s.paused.bool ? "resume" : "pause") } }
                        if s.kind.str != "resume" { Button("Run now", systemImage: "bolt") { act(s, "run") } }
                        Button(s.kind.str == "resume" ? "Don't continue" : "Delete", systemImage: "trash", role: .destructive) { act(s, "delete") }
                    } label: { Image(systemName: "ellipsis").font(.system(size: 15, weight: .semibold)).foregroundStyle(p.fg3).frame(width: 44, height: 44) }.accessibilityLabel("Actions")
                }.padding(.vertical, 10)
                Rectangle().fill(p.line).frame(height: 1)
            } }.padding(.horizontal, 24).padding(.top, 8) }.overlay { if v.rows.exists, v.rows.list.isEmpty { Text("Nothing scheduled").font(.ui(16)).foregroundStyle(p.fg3) } }.background(p.card.ignoresSafeArea()).navigationTitle("Scheduled")
        }
    }
    private func act(_ s: J, _ d: String) { Store.shared.act("schedule", ["id": id, "schedule": s.id.str, "do": d]) }
}

private struct HistoryView: View {
    var id: String?
    @State private var list: [String]?
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    var body: some View {
        ScrollView { LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array((list ?? []).enumerated()), id: \.offset) { _, t in Button { Store.shared.act("fill", (id.map { ["id": $0] } ?? [:]).merging(["text": t]) { a, _ in a }); nav.back() } label: { Text(t).font(.ui(16)).foregroundStyle(p.fg).lineLimit(3).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 13).contentShape(.rect) }.buttonStyle(.plain); Rectangle().fill(p.line).frame(height: 1) }
            if list?.isEmpty == true { Text("No messages yet").font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 80) }
        }.padding(.horizontal, 24) }.background(p.card.ignoresSafeArea()).navigationTitle("Earlier messages")
            .task { list = await Store.shared.run("history", id.map { ["id": $0] } ?? [:]).strings }
    }
}

/// Two panes in one sheet, as on the desktop: the model in use with its effort, then the models.
struct ModelSheet: View {
    var id: String?
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var listing = false
    @State private var matches = J()
    @State private var find = ""
    @State private var tab = ""
    @State private var size = PresentationDetent.height(286)
    /// As tall as what it holds.
    @State private var tall: CGFloat = 286
    /// The model in use has nothing to set: there's only the list, as in the Mac's.
    @State private var bare = false
    @Environment(\.dismiss) private var dismiss
    private var at: [String: Any] { id.map { ["id": $0] } ?? [:] }
    var body: some View {
        Watch(name: "models", params: at) { v in
            Group {
                if listing {
                    list(v).task(id: [v.version.str, find]) {
                        guard let ask = v.ask.string, !find.isEmpty, !Task.isCancelled else { return }
                        let found = await store.run(ask, ["text": find, "version": v.version.str])
                        if !Task.isCancelled { matches = found }
                    }
                } else { effort(v) }
            }
                .onChange(of: v.now.exists ? v.picks.exists || (v.now.efforts.list.isEmpty && !v.now.fastOk.bool) : nil, initial: true) { was, now in
                    guard let now, now != bare else { return }
                    bare = now
                    if now { if was == nil || was == true { size = .fraction(0.76); listing = true } else if !listing { dismiss() } }
                }
        }.presentationDetents(listing ? [.fraction(0.76)] : [.height(tall)], selection: $size).presentationBackground(p.card).tint(p.fg)
            .safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
    }
    private func effort(_ v: J) -> some View {
        let levels = v.now.efforts.list, now = levels.firstIndex { $0.id.str == v.now.step.str }, persistent = v.now.persistent.on.bool
        return VStack(alignment: .leading, spacing: 26) {
            Button { size = .fraction(0.76); withAnimation(.smooth(duration: 0.3)) { listing = true } } label: { HStack(spacing: 12) { AgentMark(agent: v.now.provider.str, size: 24); Text(v.now.name.str).font(.ui(22, .semibold)).foregroundStyle(p.fg).lineLimit(1).minimumScaleFactor(0.7); Image(systemName: "chevron.right").font(.system(size: 14, weight: .semibold)).foregroundStyle(p.fg3); Spacer() }.frame(height: 40).contentShape(.rect) }.buttonStyle(.plain)
            if !levels.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    HStack { Text(persistent ? "Keeps at long tasks, higher usage" : "Effort").font(.ui(persistent ? 14 : 16, .medium)).foregroundStyle(p.fg2).contentTransition(.opacity); Spacer(); Text(persistent ? "Persistent" : now.map { levels[$0].name.str } ?? "Provider's default").foregroundStyle(p.fg).contentTransition(.opacity) }.font(.ui(16, .medium)).lineLimit(1).frame(height: 22)
                    if levels.count > 1 || v.now.persistent.exists { EffortBar(names: levels.map(\.name.str), level: now, persistent: v.now.persistent.exists ? persistent : nil) { i in await store.run("effort", at.merging(["effort": i < levels.count ? levels[i].id.str : "persistent"]) { a, _ in a }) } }
                }.animation(.smooth(duration: 0.2), value: persistent)
            }
            if v.now.fastOk.bool { Toggle(isOn: .init(get: { v.fast.bool }, set: { store.act("fast", at.merging(["on": $0]) { a, _ in a }) })) { HStack(spacing: 8) { Image(systemName: "bolt.fill").font(.system(size: 14)).foregroundStyle(v.fast.bool ? p.warn : p.fg3); Text("Fast mode").font(.ui(16, .medium)).foregroundStyle(p.fg) } }.tint(p.ok) }
        }.padding(.horizontal, 24).padding(.top, 30).padding(.bottom, 22).onGeometryChange(for: CGFloat.self) { $0.size.height } action: { h in if h > 60, h.rounded() != tall { tall = h.rounded(); if !listing { size = .height(tall) } } }.frame(maxHeight: .infinity, alignment: .top).transition(.opacity)
    }
    private func rows(_ groups: [J], inOrder refs: [String]) -> [(J, J)] {
        guard !refs.isEmpty else { return [] }
        var byRef: [String: (J, J)] = [:]
        for g in groups {
            for m in g.models.list { byRef[m.ref.str] = (g, m) }
        }
        return refs.compactMap { byRef[$0] }
    }
    private func matching(_ groups: [J], version: String) -> [(J, J)] {
        guard matches.text.str == find, matches.version.str == version else { return [] }
        return zip(groups, matches.groups.list).flatMap { group, hits -> [(J, J)] in
            if hits.bool { return group.models.list.map { (group, $0) } }
            let indices = hits.list
            guard !indices.isEmpty else { return [] }
            let models = group.models.list
            return indices.compactMap { hit in
                guard let i = hit.int, models.indices.contains(i) else { return nil }
                return (group, models[i])
            }
        }
    }
    private func list(_ v: J) -> some View {
        let groups = v.groups.list, favs = v.favorites.strings, several = v.picks.exists
        let tabs = (favs.isEmpty ? [] : ["favorites"]) + groups.map(\.provider.str)
        // Where the model in use lives, as in the Mac's.
        let on = tabs.contains(tab) ? tab : groups.contains { $0.provider.str == v.now.provider.str } ? v.now.provider.str : tabs.first ?? ""
        let group = find.isEmpty ? groups.first { $0.provider.str == on } : nil
        let shown: [(J, J)]
        if !find.isEmpty { shown = matching(groups, version: v.version.str) }
        else if let group { shown = group.models.list.map { (group, $0) } }
        else { shown = rows(groups, inOrder: favs) }
        return VStack(spacing: 0) {
            HStack(spacing: 10) {
                Button { back() } label: { Image(systemName: "chevron.left").font(.system(size: 17, weight: .semibold)).foregroundStyle(p.fg).frame(width: 40, height: 44) }.buttonStyle(.plain).accessibilityLabel("Back")
                HStack(spacing: 8) { Image(systemName: "magnifyingglass").foregroundStyle(p.fg3); TextField("Search models", text: $find).font(.ui(16)).tint(p.accent).autocorrectionDisabled() }.padding(.horizontal, 14).frame(height: 44).background(p.fill, in: .capsule)
                if id == nil && (v.canCompare.bool || several) { Button { store.act("models.several", ["on": !several]) } label: { Image(systemName: "square.on.square").font(.system(size: 16, weight: .medium)).foregroundStyle(several ? p.inkFg : p.fg2).frame(width: 40, height: 40).background(several ? p.ink : .clear, in: .circle) }.buttonStyle(.plain).accessibilityLabel("Pick several models") }
            }.padding(.horizontal, 14).padding(.top, 20)
            if find.isEmpty { ScrollView(.horizontal) { HStack(spacing: 2) { ForEach(tabs, id: \.self) { t in
                let is_ = on == t
                Button { withAnimation(.snappy(duration: 0.25)) { tab = t } } label: {
                    HStack(spacing: 7) { if t == "favorites" { Image(systemName: is_ ? "star.fill" : "star").font(.system(size: 15)).foregroundStyle(p.fg2) } else { AgentMark(agent: t, size: 17) }
                        if is_ { Text(t == "favorites" ? "Favorites" : groups.first { $0.provider.str == t }?.name.str ?? t).font(.ui(15, .medium)).foregroundStyle(p.fg).fixedSize() } }
                        .padding(.horizontal, 13).frame(height: 38).background(is_ ? p.fill : .clear, in: .capsule).contentShape(.rect)
                }.buttonStyle(.plain).accessibilityLabel(t == "favorites" ? "Favorites" : groups.first { $0.provider.str == t }?.name.str ?? t).accessibilityAddTraits(is_ ? .isSelected : [])
            } }.padding(.horizontal, 16) }.scrollIndicators(.hidden).padding(.vertical, 10) }
            ScrollView { LazyVStack(spacing: 0) {
                if let a = group?.accounts, a.exists { ScrollView(.horizontal) { HStack(spacing: 8) { ForEach(a.list, id: \.id.str) { x in Button { store.act("models.account", at.merging(["provider": on, "account": x.id.str]) { q, _ in q }) } label: { HStack(spacing: 6) { Text(x.name.str); if let l = x.limit.text.string { Text(l).foregroundStyle(p.warn) } }.font(.ui(14, .medium)).foregroundStyle(x.on.bool ? p.fg : p.fg3).padding(.horizontal, 13).frame(height: 34).overlay { Capsule().strokeBorder(x.on.bool ? p.fg3 : p.line) }.contentShape(.capsule) }.buttonStyle(.plain) } }.padding(.horizontal, 20) }.scrollIndicators(.hidden).padding(.bottom, 8) }
                if let e = group?.error.string { VStack(spacing: 10) { Text(e).font(.ui(15)).foregroundStyle(p.fg3).multilineTextAlignment(.center); Button("Try again") { store.act("models.refresh", at) }.buttonStyle(Press(kind: .quiet, height: 40, wide: false)) }.padding(30) }
                ForEach(v.missing.list, id: \.ref.str) { model in
                    Button("Remove \(model.name.str) (unavailable)") { store.act("models.pick", ["ref": model.ref.str]) }
                        .font(.ui(15)).foregroundStyle(p.warn).frame(minHeight: 44)
                }
                ForEach(shown, id: \.1.ref.str) { g, m in
                    let picked = several ? v.picks.strings.contains(m.ref.str) : m.on.bool
                    Button { if several { store.act("models.pick", ["ref": m.ref.str]) } else { store.act("model", at.merging(["ref": m.ref.str]) { a, _ in a }); back() } } label: {
                        HStack(spacing: 13) { Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(p.fg).opacity(picked ? 1 : 0).frame(width: 16); AgentMark(agent: g.provider.str, size: 18)
                            VStack(alignment: .leading, spacing: 1) { Text(m.name.str).font(.ui(17)).foregroundStyle(p.fg).lineLimit(1); if let l = m.limit.string { Text(l).font(.ui(13)).foregroundStyle(p.warn) } }; Spacer()
                            Button { store.act("favorite", ["ref": m.ref.str]) } label: { Image(systemName: m.fav.bool ? "star.fill" : "star").font(.system(size: 14)).foregroundStyle(m.fav.bool ? p.fg2 : p.fg4).frame(width: 44, height: 50) }.buttonStyle(.plain).accessibilityLabel("Favorite") }
                        .padding(.leading, 20).padding(.trailing, 10).frame(minHeight: 52).contentShape(.rect) }.buttonStyle(.plain)
                }
                if v.loading.bool { Waiting().padding(40) }
            } }.sensoryFeedback(.selection, trigger: v.now.ref.str)
        }.transition(.opacity)
    }
    private func back() { if bare { return dismiss() }; size = .height(tall); withAnimation(.smooth(duration: 0.3)) { listing = false; find = "" } }
}

/// `persistent`: whether it's on, on a model that has it: an ∞ after the levels (`set(names.count)`), and the knob while
/// it's on. Tapped again it goes back to `level`, the one set before.
struct EffortBar: View {
    var names: [String]; var level: Int?; var persistent: Bool? = nil; var set: (Int) async -> Void
    @Environment(\.p) private var p
    /// Where it was let go, until the session is there; and it isn't, if that was refused.
    @State private var at: Int?
    /// The touch began on the ∞ while it was on, and hasn't left it: letting go turns it off.
    @State private var again: Bool?
    var body: some View {
        let n = names.count, top = persistent == nil ? n - 1 : n, was = persistent == true ? n : level, now = (at ?? was).map { min($0, top) }, on = now == n
        GeometryReader { g in
            let w = g.size.width, bar = persistent == nil ? w : w - 54, k = (bar - 44) / CGFloat(max(1, n - 1))
            ZStack(alignment: .leading) {
                Capsule().fill(p.fill).frame(width: on ? w : bar)
                if let now { Capsule().fill(on ? p.accent : p.ink).frame(width: on ? w : 44 + k * CGFloat(now)) }
                ForEach(0..<n, id: \.self) { i in Circle().fill(on ? p.inkFg.opacity(0.35) : i <= now ?? -1 ? p.inkFg.opacity(i == now ? 0 : 0.35) : p.fg3.opacity(0.6)).frame(width: 5, height: 5).offset(x: 22 + k * CGFloat(i) - 2.5) }
                if let now { Circle().fill(p.inkFg).frame(width: 34, height: 34).offset(x: on ? w - 39 : 5 + k * CGFloat(now)) }
                if persistent != nil { Image(systemName: "infinity").font(.system(size: 15, weight: .semibold)).foregroundStyle(on ? p.accent : p.fg2).frame(width: 44, height: 44).background(on ? .clear : p.fill, in: .circle).offset(x: w - 44) }
            }
            .frame(width: w, alignment: .leading).contentShape(.capsule).gesture(DragGesture(minimumDistance: 0).onChanged { v in
                let i = persistent != nil && v.location.x > bar + 5 ? n : max(0, min(n - 1, Int(((v.location.x - 22) / k).rounded())))
                if again == nil { again = i == n && was == n } else if i != n { again = false }
                if i != now || at == nil { withAnimation(.snappy(duration: 0.22)) { at = i } }
            }.onEnded { _ in if again == true, let level { withAnimation(.snappy(duration: 0.22)) { at = level } }; again = nil; if let at { pick(at) } })
        }.frame(height: 44).sensoryFeedback(.selection, trigger: at).onChange(of: was) { at = nil }
        .accessibilityElement().accessibilityLabel("Effort").accessibilityValue(on ? "Persistent" : now.map { names[$0] } ?? "Default").accessibilityAdjustableAction { pick(max(0, min(top, (now ?? 0) + ($0 == .increment ? 1 : -1)))) }
    }
    private func pick(_ i: Int) { Task { await set(i); try? await Task.sleep(for: .seconds(0.5)); if at == i, again == nil { withAnimation(.snappy(duration: 0.22)) { at = nil } } } }
}

struct FindSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var q = ""
    @FocusState private var on: Bool
    private func close() { store.sheets.removeAll { $0.page == "find" } }
    var body: some View {
        Watch(name: "find") { v in
            VStack(spacing: 0) {
                HStack(spacing: 10) { HStack(spacing: 9) { Image(systemName: "magnifyingglass").foregroundStyle(v.busy.bool ? p.fg : p.fg3).shine(v.busy.bool); TextField("Search sessions", text: $q.said { store.tell("find", ["text": $0]) }).font(.ui(17)).tint(p.accent).focused($on).autocorrectionDisabled() }.padding(.horizontal, 16).frame(height: 48).background(p.fill, in: .capsule); Button("Cancel") { close() }.font(.ui(16)).foregroundStyle(p.fg2).padding(.horizontal, 4) }.padding(.horizontal, 16).padding(.top, 20).padding(.bottom, 8)
                let named = v.sessions.list, hits = v.hits.list
                if named.isEmpty, hits.isEmpty { Spacer(); if !v.query.str.isEmpty, !v.busy.bool { Text(v.older.str == "incomplete" ? "Search was incomplete." : "No matches").font(.ui(16)).foregroundStyle(p.fg3) }; Spacer(); Spacer() }
                else { ScrollView { LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(named, id: \.id.str) { s in Button { store.show(s.id.str) } label: { SessionRow(s: s, found: true) }.buttonStyle(RowPress()).padding(.horizontal, -6) }
                    ForEach(hits, id: \.key.str) { h in Button { let a = ["id": h.id, "seg": h.seg, "index": h.index, "role": h.role, "machine": h.machine, "cwd": h.cwd, "query": v.hitQuery].compactMapValues(\.v); store.act("find.open", a); store.show(h.id.str) } label: {
                        VStack(alignment: .leading, spacing: 5) { HStack(spacing: 8) { Text(h.title.str).font(.ui(16, .medium)).foregroundStyle(p.fg).lineLimit(1); Spacer(minLength: 4); Text(h.ago.str).font(.ui(14)).foregroundStyle(p.fg3) }
                            Text(snippet(h)).font(.ui(15)).foregroundStyle(p.fg3).lineLimit(2).multilineTextAlignment(.leading) }.padding(.horizontal, 10).padding(.vertical, 11).frame(maxWidth: .infinity, alignment: .leading)
                    }.buttonStyle(RowPress()) }
                    if v.older.str == "incomplete" { Text("Search was incomplete.").font(.ui(14)).foregroundStyle(p.fg3).padding(12) }
                }.padding(.horizontal, 10) }.scrollDismissesKeyboard(.immediately).accessibilityIdentifier("find.results.\(hits.count)") }
                if v.more.bool {
                    Button("Search for more messages") { store.tell("find:more") }
                        .buttonStyle(Press(kind: .quiet, height: 44))
                        .accessibilityIdentifier("find.more")
                        .padding(.horizontal, 16).padding(.vertical, 6)
                }
            }
        }.background(p.card.ignoresSafeArea()).onAppear { on = true }.tint(p.fg).presentationDragIndicator(.hidden)
    }
    private func snippet(_ h: J) -> AttributedString {
        let t = h.text.str, u = t.utf16; var a = AttributedString(t)
        if let s = h.match[0].int, let e = h.match[1].int, s >= 0, e > s, e <= u.count, let r = Range(NSRange(location: s, length: e - s), in: a) { a[r].foregroundColor = p.fg; a[r].font = .ui(15, .medium) }
        return a
    }
}

/// The Mac's code, scanned: that and the servers it brings are in the list from then on.
struct PairScreen: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var state = Store.shared.scanned.map(Stage.asks) ?? .look
    @State private var typed = ""
    enum Stage: Equatable { case look, asks(String), busy, done(String), failed(String) }
    private func close() { store.sheets.removeAll { $0.page == "pair" } }
    var body: some View {
        VStack(spacing: 0) {
            HStack { Button { close() } label: { Image(systemName: "xmark").font(.system(size: 16, weight: .semibold)).foregroundStyle(p.fg).frame(width: 44, height: 44) }.buttonStyle(.plain).pane().accessibilityLabel("Close"); Spacer() }.padding(16)
            Spacer(minLength: 0)
            ZStack {
                switch state {
                case .look: Scanner { go($0) }.clipShape(.rect(cornerRadius: 34, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 34, style: .continuous).strokeBorder(p.fg.opacity(0.14)) }
                case .asks: Image(systemName: "laptopcomputer").font(.system(size: 60)).foregroundStyle(p.fg4)
                case .busy: Mark(size: 72, c: p.fg, dot: p.accent).shine()
                case .done: Image(systemName: "checkmark").font(.system(size: 54, weight: .semibold)).foregroundStyle(p.ok).transition(.scale(0.6).combined(with: .opacity))
                case .failed: Image(systemName: "qrcode").font(.system(size: 60)).foregroundStyle(p.fg4)
                }
            }.frame(width: 272, height: 272)
            VStack(spacing: 8) {
                switch state {
                case .look: Text("Scan your Mac's code").font(.ui(24, .semibold)).tracking(-0.4).foregroundStyle(p.fg); Text("On your Mac, open Cavvy's Settings and choose Phone.").font(.ui(16)).foregroundStyle(p.fg2)
                // Any page or message can hold a link: only the user says whose machine it is.
                case .asks(let u): Text("Connect to \(named(u))?").font(.ui(24, .semibold)).tracking(-0.4).foregroundStyle(p.fg); Text("Only if this link is from your own computer.").font(.ui(16)).foregroundStyle(p.fg2)
                case .busy: Text("Connecting").font(.ui(24, .semibold)).foregroundStyle(p.fg)
                case .done(let n): Text(n).font(.ui(24, .semibold)).foregroundStyle(p.fg); Text("Connected").font(.ui(16)).foregroundStyle(p.fg2)
                case .failed(let m): Text(m).font(.ui(17)).foregroundStyle(p.fg)
                }
            }.multilineTextAlignment(.center).padding(.top, 30).padding(.horizontal, 32)
            Spacer(minLength: 0)
            if case .failed = state { Button("Scan again") { state = .look }.buttonStyle(Press(kind: .ink, height: 52)).padding(20) }
            else if case .asks(let u) = state { Button("Connect") { go(u) }.buttonStyle(Press(kind: .ink, height: 52)).padding(20) }
            else if state == .look { TextField("Or paste its link", text: $typed).font(.ui(16)).tint(p.accent).textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.go).onSubmit { go(typed) }.multilineTextAlignment(.center).padding(.horizontal, 18).frame(height: 48).background(p.fill, in: .capsule).padding(20) }
        }.frame(maxWidth: .infinity, maxHeight: .infinity).background(p.card.ignoresSafeArea()).animation(.smooth, value: state).sensoryFeedback(.success, trigger: state) { _, s in if case .done = s { true } else { false } }
            .presentationDragIndicator(.hidden).onChange(of: store.scanned, initial: true) { _, u in if let u { store.scanned = nil; if state != .busy { state = .asks(u) } } }
    }
    private func named(_ u: String) -> String { URLComponents(string: u.replacingOccurrences(of: "+", with: "%20"))?.queryItems?.first { $0.name == "n" }?.value.flatMap { $0.isEmpty ? nil : "“\($0.prefix(60))”" } ?? "this computer" }
    private func go(_ code: String) {
        guard state != .busy else { return }
        state = .busy
        Task {
            do {
                let m = try await Store.engine.call("pair", ["url": code.trimmingCharacters(in: .whitespacesAndNewlines)])
                state = .done(m.name.str); await Alerts.ask(); try? await Task.sleep(for: .seconds(1.1)); close()
            } catch { state = .failed((error as? LinkError)?.message ?? error.localizedDescription) }
        }
    }
}

private struct Scanner: UIViewRepresentable {
    var found: (String) -> Void
    func makeCoordinator() -> C { C(found) }
    func makeUIView(context: Context) -> V { let v = V(); v.backgroundColor = .black; context.coordinator.start(v); return v }
    func updateUIView(_: V, context _: Context) {}
    static func dismantleUIView(_: V, coordinator c: C) { c.stop() }
    final class V: UIView { override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }; var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer } }
    final class C: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        let found: (String) -> Void; let s = AVCaptureSession(); private let q = DispatchQueue(label: "cavvy.scan"); private var done = false
        init(_ f: @escaping (String) -> Void) { found = f }
        func start(_ v: V) {
            v.preview.session = s; v.preview.videoGravity = .resizeAspectFill
            Task {
                guard await AVCaptureDevice.requestAccess(for: .video), let d = AVCaptureDevice.default(for: .video), let i = try? AVCaptureDeviceInput(device: d) else { return }
                q.async { [self] in
                    let o = AVCaptureMetadataOutput()
                    guard s.canAddInput(i), s.canAddOutput(o) else { return }
                    s.beginConfiguration(); s.addInput(i); s.addOutput(o); o.setMetadataObjectsDelegate(self, queue: .main); o.metadataObjectTypes = [.qr]; s.commitConfiguration(); s.startRunning()
                }
            }
        }
        func stop() { q.async { [s] in s.stopRunning() } }
        func metadataOutput(_: AVCaptureMetadataOutput, didOutput l: [AVMetadataObject], from _: AVCaptureConnection) {
            guard !done, let t = (l.first as? AVMetadataMachineReadableCodeObject)?.stringValue, t.hasPrefix("cavvy://pair") else { return }
            done = true; found(t)
        }
    }
}
