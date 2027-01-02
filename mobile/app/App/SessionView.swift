import SwiftUI

/// A session's views, for as long as its screen is up: itself, its box, and a view for each of its turns.
@MainActor @Observable final class Talk {
    let id: String
    @ObservationIgnored let live: Live
    @ObservationIgnored let box: Live
    @ObservationIgnored lazy var panels = Live("panels", ["id": id])
    @ObservationIgnored lazy var find = Live("inside", ["id": id])
    @ObservationIgnored private var turns: [String: Live] = [:]
    /// Everything it opened with is here: shown at once, at its end, rather than piling up.
    var ready = false
    /// How many messages were sent from its box.
    var sends = 0
    init(_ id: String) { self.id = id; live = Live("session", ["id": id]); box = Live("box", ["id": id]) }
    func turn(_ t: String) -> Live {
        if let l = turns[t] { return l }
        let l = Live("turn", ["session": id, "turn": t]); turns[t] = l; return l
    }
    func keep(_ ids: [String]) {
        let kept = Set(ids)
        for k in turns.keys where !kept.contains(k) { turns[k] = nil }
    }
}

struct SessionScreen: View {
    let id: String
    @State private var talk: Talk?
    @Environment(\.p) private var p
    var body: some View {
        ZStack { if let talk { SessionView(t: talk) } else { p.ground.ignoresSafeArea() } }
            .onAppear { if talk == nil { talk = Talk(id) }; Store.shared.current = id; Store.shared.act("follow", ["id": id]) }
    }
}

struct SessionView: View {
    var t: Talk
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var renaming = false
    @State private var name = ""
    private var find: Live { t.find }
    @FocusState private var typing: Bool
    @State private var tight = false
    /// How much of its foot the composer, and what waits over it, take.
    @State private var docked: CGFloat = 0
    @AppStorage("preview.left") private var previewLeft = false
    @Environment(\.verticalSizeClass) private var height
    private var v: J { t.live.v }

    var body: some View {
        let preview = find.v.on.bool || tight ? J() : t.panels.v.preview
        let heading = v.title.string ?? store.row(t.id).title.str
        // On its side an approval can fill the space above the composer: the preview goes beside them.
        let beside: CGFloat? = height == .compact && v.card.exists && preview.exists ? 214 : nil
        Conversation(t: t, dock: AnyView(dock), find: find.v, pill: next.map { n in AnyView(NextPill(n: n)) }) { docked = $0 }
            .overlay(alignment: .top) { LinearGradient(stops: [.init(color: p.ground.opacity(0.94), location: 0), .init(color: p.ground.opacity(0.86), location: 0.62), .init(color: p.ground.opacity(0), location: 1)], startPoint: .top, endPoint: .bottom).frame(height: height == .compact ? 88 : 132).ignoresSafeArea().allowsHitTesting(false).opacity(tight ? 0 : 1) }
            .padding(previewLeft ? .leading : .trailing, beside.map { $0 + 12 } ?? 0)
            .overlay { ZStack { if preview.exists { ChatPreview(session: t.id, preview: preview, beside: beside).transition(.opacity) } }.padding(.bottom, beside == nil ? docked : 0).animation(.smooth(duration: 0.25), value: preview.exists) }
            .background { Ground(veil: .reading) }
            .navigationBarTitleDisplayMode(.inline).roomToType($tight)
            .toolbar {
                // A notification can open before we know the session. A menu
                // installed with an empty label can stay invisible after retry.
                if !heading.isEmpty || v.project.exists {
                    ToolbarItem(placement: .principal) { title(heading) }
                }
                ToolbarItem(placement: .topBarTrailing) { panels(t.panels.v) }
            }
            .alert("Rename session", isPresented: $renaming) { TextField("Name", text: $name); Button("Cancel", role: .cancel) {}; Button("Suggest one") { store.act("regenerateTitle", ["id": t.id]) }; Button("Rename") { store.act("rename", ["id": t.id, "text": name]) } }
            .sensoryFeedback(.success, trigger: v.busy.bool) { a, b in a && !b && !v.card.exists }
            // Deleted elsewhere: there's nothing here to be in.
            .onChange(of: v.gone.bool, initial: true) { _, g in if g { store.left(t.id) } }
    }
    /// Once this one's answered, the next that waits is one tap away.
    private var next: J? { v.card.exists || typing ? nil : store.needs.first { $0.id.str != t.id } }

    private func title(_ heading: String) -> some View {
        Menu {
            Section([v.project.string, v.on.string].compactMap { $0 }.joined(separator: " · ")) {
                if let b = v.worksIn.string ?? v.branch.string { Button { store.act("copy", ["text": b, "said": "Branch copied"]) } label: { Label(b, icon: "git.branch") } }
                if v.context.pct.exists { Button { store.sheet("context", ["id": t.id]) } label: { Label("\(v.context.pct.int ?? 0)% context", systemImage: "circle.dashed") } }
            }
            // One row for the three quick ones: with a line each, the menu ran past what iOS shows of it.
            ControlGroup {
                Button("Find", systemImage: "magnifyingglass") { store.act("inside", ["id": t.id, "text": ""]) }
                Button("Rename", systemImage: "pencil") { name = v.title.str; renaming = true }
                Button(v.pinned.bool ? "Unpin" : "Pin", systemImage: v.pinned.bool ? "pin.slash" : "pin") { store.act("pin", ["id": t.id, "on": !v.pinned.bool]) }
            }
            let row = store.row(t.id)
            if row.snoozed.exists { Button("Wake now", systemImage: "sun.max") { store.act("wake", ["id": t.id]) } }
            else if !v.noSnooze.bool { Button("Snooze…", systemImage: "moon") { store.sheet("snooze", ["id": t.id]) } }
            Section {
                Button("Fork", icon: "git.fork") { store.fork(t.id) }
                Button("Rewind…", systemImage: "arrow.uturn.backward") { store.sheet("rewind", ["id": t.id]) }
                Button("Compact", systemImage: "arrow.down.right.and.arrow.up.left") { store.act("compact", ["id": t.id]) }
                Button("Copy as Markdown", systemImage: "square.and.arrow.up") { store.act("export", ["id": t.id]) }
            }
            Section {
                if v.archived.bool { Button("Restore", systemImage: "tray.and.arrow.up") { store.act("archive", ["id": t.id, "on": false]) } }
                else if !v.busy.bool { Button("Archive", systemImage: "archivebox") { nav.path.removeAll(); store.act("archive", ["id": t.id]) } }
                Button("Delete", systemImage: "trash", role: .destructive) { nav.path.removeAll(); store.act("delete", ["id": t.id]) }
            }
        } label: {
            VStack(spacing: 1) {
                Text(heading).font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1).minimumScaleFactor(0.88)
                if v.updating.bool { Waiting(text: "Updating", size: 12.5) }
                else { Text(v.problem.string ?? v.project.str).font(.ui(12.5)).foregroundStyle(v.problem.exists ? p.warn : p.fg3).lineLimit(1) }
            }.frame(maxWidth: 236)
        }.accessibilityHint("Session actions")
    }

    private func panels(_ x: J) -> some View {
        Menu {
            Button("Changes", systemImage: "plus.forwardslash.minus") { store.act("changes.open", ["id": t.id, "scope": "session"]); nav.go(.changes(t.id)) }
            Button("Files", systemImage: "folder") { nav.go(.files(t.id)) }
            Button("Search in project", systemImage: "text.magnifyingglass") { nav.go(.search(t.id)) }
            Section {
                Button("Terminal", systemImage: "terminal") { nav.go(.terminal(jsonText(["id": t.id]))) }
                Button { nav.go(.browser(t.id)) } label: { Label("Browser", systemImage: "globe"); if x.browser.unseen.bool { Text("New") } }
                if x.simulator.offered.bool { Button { nav.go(.simulator(t.id)) } label: { Label("Simulator", systemImage: "iphone"); if x.simulator.unseen.bool { Text("New") } } }
                Button("Scripts", systemImage: "play") { store.sheet("scripts", ["id": t.id]) }
            }
            Section {
                Button("Side chat", systemImage: "bubble.left.and.bubble.right") { nav.go(.aside(t.id)) }
                if v.hasWork.bool { Button("Background work", systemImage: "square.stack.3d.up") { nav.go(.work(t.id)) } }
                Button { store.sheet("mcp", ["id": t.id]) } label: { Label("MCP servers", systemImage: "powerplug"); if let n = v.mcp.on.int { Text(v.mcp.bad.int.map { $0 == 1 ? "1 needs attention" : "\($0) need attention" } ?? "\(n) connected") } }
                Button("Git", icon: "git.branch") { store.sheet("git", ["id": t.id]) }
                // Its pull requests, with the issues beside them.
                Button("GitHub", icon: "git.request") { store.github("pr", session: t.id, in: nav) }
            }
        } label: {
            Image(systemName: "square.grid.2x2").overlay(alignment: .topTrailing) { if x.browser.unseen.bool || x.simulator.unseen.bool { Circle().fill(p.accent).frame(width: 8, height: 8).offset(x: 4, y: -3) } }
        }.accessibilityLabel("Panels")
    }

    private var dock: some View {
        VStack(spacing: 10) {
            ToastView()
            if v.card.exists { RequestCard(session: t.id, c: v.card, compact: typing, picked: t.box.v.picked.strings).putAway(tight && typing).transition(.move(edge: .bottom).combined(with: .opacity)).id(v.card.id.str) }
            else if !typing { Strip(id: t.id, v: v) }
            if !v.queue.list.isEmpty, !tight { UpNext(session: t.id, queue: v.queue.list) }
            if find.v.on.bool { FindBar(id: t.id, v: find.v).transition(.opacity) } else if !v.error.exists { Composer(id: t.id, v: v, box: t.box.v, typing: $typing, sent: { t.sends += 1 }).putAway(tight && v.card.exists && !typing) }
        }.animation(.smooth(duration: 0.25), value: find.v.on.bool)
    }
}

/// Find in the conversation, where the message box was: under the thumb, over the keyboard.
private struct FindBar: View {
    var id: String; var v: J
    @Environment(\.p) private var p
    @State private var text = ""
    @FocusState private var on: Bool
    private var store: Store { .shared }
    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 9) {
                Image(systemName: "magnifyingglass").foregroundStyle(p.fg3)
                TextField("Find in conversation", text: $text.said { store.tell("inside", ["id": id, "text": $0]) }).font(.ui(16.5)).foregroundStyle(p.fg).tint(p.accent).focused($on).autocorrectionDisabled().textInputAutocapitalization(.never).submitLabel(.search)
                    .onSubmit { step(-1) }
                if v.busy.bool && v.label.str.isEmpty { Late { Waiting(text: "Finding", size: 14) } } else { Text(v.label.str).font(.ui(14)).foregroundStyle(p.fg3).monospacedDigit().fixedSize() }
            }.padding(.leading, 16)
            HStack(spacing: 0) {
                button("chevron.up", "Previous match") { step(-1) }.disabled((v.n.int ?? 0) < 2)
                button("chevron.down", "Next match") { step(1) }.disabled((v.n.int ?? 0) < 2)
                button("xmark", "Close") { on = false; store.act("inside") }
            }
        }.padding(.trailing, 6).frame(height: 52).pane()
            .onAppear { text = v.text.str; if text.isEmpty { on = true } }.onChange(of: v.text.str) { _, t in if t != text, !on { text = t } }
    }
    private func step(_ by: Int) { store.tell("inside.step", ["by": by]) }
    private func button(_ i: String, _ l: String, _ f: @escaping () -> Void) -> some View { Button(action: f) { Image(systemName: i).font(.system(size: 14, weight: .semibold)).frame(width: 40, height: 44).contentShape(.rect) }.foregroundStyle(p.fg2).accessibilityLabel(l) }
}

private struct NextPill: View {
    var n: J
    @Environment(\.p) private var p
    var body: some View {
        Button { Store.shared.show(n.id.str) } label: { HStack(spacing: 8) { Circle().fill(p.warn).frame(width: 7, height: 7); Text(n.title.str).font(.ui(15, .medium)).foregroundStyle(p.fg).lineLimit(1); Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3) }.padding(.horizontal, 16).frame(height: 40) }
            .buttonStyle(.plain).pane().accessibilityLabel("Next: \(n.title.str) needs you")
    }
}

/// The turns, held at their end while they grow until the reader scrolls up, and what's docked under them.
struct Conversation: View {
    var t: Talk; var dock: AnyView; var find = J(); var pill: AnyView?; var docked: (CGFloat) -> Void = { _ in }
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var pos = ScrollPosition(edge: .bottom)
    @State private var low = true
    @State private var spot: CGFloat?
    /// Whether a finger is what's moving it.
    @State private var held = false
    /// Something in it was just opened or closed: it grows where the reader is, not at its end.
    @State private var opening = 0
    @State private var near = true
    /// The composer can empty before the first turn arrives, and the footer
    /// can settle after streaming stops. Include both in the same glide.
    @State private var gliding = false
    /// The container's height is what's between the bars; the offset starts above the top one.
    private static func end(_ g: ScrollGeometry) -> Bool { g.contentOffset.y + g.contentInsets.top + g.containerSize.height > g.contentSize.height - 36 }
    @State private var rising = 0
    @State private var turned = 0
    private struct End: Equatable { var at: Bool, tall: CGFloat, box: CGFloat, y: CGFloat, wide: CGFloat }
    private var v: J { t.live.v }
    @State private var dockHeight: CGFloat?

    var body: some View {
        let ids = v.turns.strings
        let active = v.busy.bool || t.box.v.sending.bool
        let ready = t.ready || (v.turns.exists && ids.suffix(8).allSatisfy { t.turn($0).v.exists })
        Group { ScrollView {
            VStack(alignment: .leading, spacing: 30) {
                if v.earlier.exists { Button("Show earlier") { Store.shared.act("earlier", ["id": t.id]) }.buttonStyle(.plain).font(.ui(15, .medium)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).frame(height: 44) }
                ForEach(ids, id: \.self) { id in
                    Turn(live: t.turn(id), session: t.id, last: id == ids.last)
                    if v.gap.after.string == id { Button("Show \(v.gap.label.str)") { Store.shared.act("later", ["id": t.id]) }.buttonStyle(.plain).font(.ui(15, .medium)).foregroundStyle(p.accentText).frame(maxWidth: .infinity).frame(height: 44) }
                }
                if v.live.exists { LiveRow(r: v.live) }
                if v.unsent.exists { Unsent(session: t.id, v: v.unsent).transition(.opacity) }
            }.modifier(Glide(on: (active || gliding) && low && opening == 0 && t.ready, dock: dockHeight ?? 0)).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 24).opacity(ready ? 1 : 0)
                .coordinateSpace(.named(Spot.space)).onPreferenceChange(Spot.self) { y in Task { @MainActor in spot = y } }
        }
        .overlay {
            if let e = v.error.string { VStack(spacing: 14) { Text(e).font(.ui(16)).foregroundStyle(p.fg2).multilineTextAlignment(.center); Button("Try again") { Store.shared.enter(t.id) }.buttonStyle(Press(kind: .quiet, wide: false)) }.padding(40) }
            else if !ready, !v.problem.exists { Late { Waiting() } }
        }
        .scrollPosition($pos).defaultScrollAnchor(.bottom, for: .initialOffset).defaultScrollAnchor(low && opening == 0 ? .bottom : .top, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        // Its heights too, not only whether it's at the end: what grows while it's still on its way there is followed again.
        .onScrollGeometryChange(for: End.self) { End(at: Self.end($0), tall: $0.contentSize.height.rounded(), box: $0.containerSize.height.rounded(), y: ($0.contentOffset.y / 8).rounded(), wide: $0.containerSize.width.rounded()) } action: { was, e in
            near = e.at
            if opening > 0 { return }
            // The phone was turned: everything's another height for a moment, and none of it is the reader leaving.
            if was.wide != e.wide, was.wide > 0, low { turned += 1; Task { try? await Task.sleep(for: .seconds(0.7)); turned -= 1; if turned == 0, low { pos.scrollTo(edge: .bottom) } } }
            if turned > 0, !held { return }
            if e.at { low = true; rising = 0 }
            else if held { low = false }
            // Up, by a tap on the status bar, with nothing gone from it: the reader's leaving. Twice in a row, as the
            // keyboard or the box growing moves it up and back once.
            else if e.y < was.y, e.tall >= was.tall, was.box == e.box { rising += 1; if rising > 1 { low = false } }
            else if low { rising = 0; pos.scrollTo(edge: .bottom) }
        }
        // Where it's left, too: the end can be passed before the finger is known of.
        .onScrollPhaseChange { _, ph, c in held = ph == .interacting || ph == .decelerating; if held, opening == 0, !Self.end(c.geometry) { low = false } }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .task(id: active ? nil : t.sends) {
            if active { gliding = true }
            else if gliding || t.sends > 0 {
                try? await Task.sleep(for: .seconds(0.8))
                if !Task.isCancelled { gliding = false }
            }
        }
        .onChange(of: ids) { t.keep(ids) }
        // Sent from here: to what comes of it, wherever the reader was.
        .onChange(of: t.sends) {
            gliding = true
            guard !low else { return }
            low = true
            withAnimation(.smooth) { pos.scrollTo(edge: .bottom) }
        }
        .onChange(of: ready, initial: true) { _, r in if r, !t.ready { t.ready = true; pos.scrollTo(edge: .bottom) } }
        .onChange(of: v.card.id.str) { if low { withAnimation(.smooth) { pos.scrollTo(edge: .bottom) } } }
        // A move to the end can be lost under another (a card coming in as the keyboard goes): followed, it's gone to again.
        .task(id: near) {
            while !near {
                try? await Task.sleep(for: .seconds(0.4))
                if Task.isCancelled { return }
                if low, !near, !held, opening == 0, find.at.n.int == nil { withAnimation(.smooth(duration: 0.25)) { pos.scrollTo(edge: .bottom) } }
                if !low { return }
            }
        }
        .onChange(of: low) { _, l in Store.shared.act("readingUp", ["id": t.id, "on": !l]) }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 10) {
                if find.on.bool {} else if !low {
                    Button { low = true; withAnimation(.smooth) { pos.scrollTo(edge: .bottom) } } label: { Image(systemName: "arrow.down").font(.system(size: 15, weight: .semibold)).foregroundStyle(p.fg).frame(width: 40, height: 40) }
                        .buttonStyle(.plain).pane().transition(.scale(0.6).combined(with: .opacity)).accessibilityLabel("Latest")
                } else if let pill { pill.transition(.move(edge: .bottom).combined(with: .opacity)) }
                dock
            }.padding(.horizontal, 12).padding(.bottom, 4)
                // Apply the measured inset and its correction in Glide in the same layout.
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { dockHeight = $0; docked($0) }
                .frame(height: dockHeight, alignment: .bottom)
                .background { if !v.error.exists { Fade() } }.animation(.smooth(duration: 0.3), value: low).animation(.smooth(duration: 0.35), value: v.card.id.str)
        }
        .onChange(of: find.at.n.int) { _, n in
            guard n != nil else { return }
            low = false
            // Once what was folded over it is drawn.
            Task { for wait in [0.12, 0.3] { try? await Task.sleep(for: .seconds(wait)); if let spot { withAnimation(.smooth(duration: 0.25)) { pos.scrollTo(y: max(0, spot - 240)) } } } }
        }
        }
        .environment(\.found, find.on.bool ? .init(text: find.text.str.trimmingCharacters(in: .whitespaces), row: find.at.row.str, down: find.at.down.double ?? 0) : nil)
        .environment(\.session, t.id)
        .environment(\.reading, { opening += 1; Task { try? await Task.sleep(for: .seconds(0.45)); opening -= 1; if opening == 0 { low = near } } })
        .modifier(Links(session: t.id))
    }
    /// Reads its own view, so a word streamed into one turn redraws that turn alone.
    private struct Turn: View { var live: Live; var session: String; var last: Bool; var body: some View { if live.v.exists, !live.v.gone.bool { TurnView(session: session, v: live.v, last: last) } } }
}
/// What a link in the model's words opens: a file in its session, anything else as the app opens it.
struct Links: ViewModifier {
    var session: String
    @Environment(\.nav) private var nav
    func body(content: Content) -> some View {
        content.environment(\.openURL, OpenURLAction { u in
            if u.scheme == "cavvy-file", let q = URLComponents(url: u, resolvingAgainstBaseURL: false)?.queryItems { nav.go(.file(session, q.first { $0.name == "p" }?.value ?? "", q.first { $0.name == "l" }?.value.flatMap(Int.init))) }
            else if u.scheme?.hasPrefix("http") == true { Store.shared.act("browser.outside", ["id": session, "url": u.absoluteString]) }
            else { Store.shared.act("open", ["url": u.absoluteString]) }
            return .handled
        })
    }
}
/// While a reply is followed at its end, what it grows by comes up from under the box in one soft move rather than a line
/// at a time: the room it's given goes after its own height, and the end is held at the room's.
private struct Glide: ViewModifier {
    var on: Bool
    var dock: CGFloat
    @State private var room: CGFloat?
    @Environment(\.accessibilityReduceMotion) private var still
    func body(content: Content) -> some View {
        // Follow the combined height. Sending trades space in the composer for
        // space in the conversation. Animating just the latter makes the text
        // drop first, then rise by the full height of the new message.
        content.fixedSize(horizontal: false, vertical: true)
            .padding(.bottom, dock)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { h in
                if on, !still, room != nil {
                    withAnimation(.smooth(duration: 0.32)) { room = h }
                } else { room = h }
            }
            .frame(height: on && !still ? room : nil, alignment: .top)
            .padding(.bottom, -dock)
    }
}
/// What's being found in the conversation, and the row its current match is in.
struct Found: Equatable { var text: String; var row: String; var down = 0.0 }
extension EnvironmentValues { @Entry var found: Found? = nil; @Entry var aside = false; @Entry var reading: @MainActor () -> Void = {} }
/// How far down the conversation the current match is.
struct Spot: PreferenceKey { static let space = "talk"; static let defaultValue: CGFloat? = nil; static func reduce(value: inout CGFloat?, nextValue: () -> CGFloat?) { value = value ?? nextValue() } }
struct FoundRow: ViewModifier {
    var id: String
    @Environment(\.found) private var found
    @Environment(\.p) private var p
    func body(content: Content) -> some View { content.background { if found?.row == id { RoundedRectangle(cornerRadius: 12, style: .continuous).fill(p.accent.opacity(0.12)).padding(.horizontal, -10).padding(.vertical, -6).transition(.opacity) } }
        .overlay { if let f = found, f.row == id { GeometryReader { g in let r = g.frame(in: .named(Spot.space)); Color.clear.preference(key: Spot.self, value: r.minY + r.height * f.down) }.allowsHitTesting(false) } }.id(id) }
}
extension AttributedString {
    func marking(_ f: Found?, _ p: Palette) -> AttributedString {
        guard let q = f?.text, !q.isEmpty else { return self }
        var a = self, from = a.startIndex
        while from < a.endIndex, let r = a[from...].range(of: q, options: [.caseInsensitive]) { a[r].backgroundColor = p.accent.opacity(0.34); from = r.upperBound }
        return a
    }
}
/// Shown only once it has taken a moment: what's quick never flashes a wait.
struct Late<C: View>: View {
    @ViewBuilder var content: C
    @State private var on = false
    var body: some View { ZStack { if on { content } }.task { try? await Task.sleep(for: .seconds(0.35)); withAnimation { on = true } } }
}

/// What goes on beside the conversation, each a pill that opens it.
private struct Strip: View {
    var id: String; var v: J
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    private var store: Store { .shared }
    var body: some View {
        let s = v.steps, a = v.work.agents.int ?? 0, c = v.work.commands.int ?? 0
        if s.exists || a + c > 0 || v.goal.bool || v.schedules.exists || !v.watches.list.isEmpty || v.context.tone.exists || !v.secrets.list.isEmpty {
            ScrollView(.horizontal) { HStack(spacing: 8) {
                if s.exists { pill { store.sheet("steps", ["id": id]) } label: { StepRing(done: s.done.double ?? 0, of: s.total.double ?? 1); Text(s.now.string ?? "\(s.done.int ?? 0) of \(s.total.int ?? 0) steps").lineLimit(1).frame(maxWidth: 210) } }
                if a + c > 0 { pill { nav.go(.work(id)) } label: { Text(a > 0 ? "\(a) sub-agent\(a == 1 ? "" : "s")\(c > 0 ? ", \(c) command\(c == 1 ? "" : "s")" : "")" : "\(c) command\(c == 1 ? "" : "s")").foregroundStyle(p.fg).shine() } }
                if v.goal.bool { pill { store.sheet("goal", ["id": id]) } label: { Image(systemName: "target"); Text("Goal") } }
                if let n = v.schedules.int { pill { store.sheet("schedules", ["id": id]) } label: { Image(systemName: "clock"); Text(n == 1 ? "1 scheduled" : "\(n) scheduled") } }
                ForEach(v.watches.list, id: \.id.str) { w in
                    Menu { if let u = w.url.string { Button("Open", systemImage: "arrow.up.right") { store.act("open", ["url": u]) } }; if w.kind.str == "sign-in" { Button("Sign in", systemImage: "person.badge.key") { store.act("askSignIn", ["id": id, "watch": w.id.str]) } }; Button("Stop watching", systemImage: "xmark", role: .destructive) { store.act("stopWatch", ["id": id, "watch": w.id.str]) } }
                        label: { face { Image(icon: w.kind.str == "sign-in" ? "person.badge.key" : "git.request").accessibilityHidden(true); Text(w.label.str).lineLimit(1); if let d = w.detail.string { Text(d).foregroundStyle(p.fg3).lineLimit(1) } } }.pane()
                }
                if let t = v.context.tone.string { pill { store.sheet("context", ["id": id]) } label: { Image(systemName: "circle.dashed").foregroundStyle(t == "danger" ? p.danger : p.warn); Text("\(v.context.pct.int ?? 0)% context") } }
                ForEach(v.secrets.strings, id: \.self) { n in Menu { Button("Forget it", systemImage: "trash", role: .destructive) { store.act("forgetSecret", ["id": id, "name": n]) } } label: { face { Image(systemName: "key"); Text(n).font(.code(13)) } }.pane() }
            }.padding(.horizontal, 4) }.scrollIndicators(.hidden).scrollClipDisabled().scrollBounceBehavior(.basedOnSize, axes: .horizontal).transition(.opacity)
        }
    }
    private func face<C: View>(@ViewBuilder _ c: () -> C) -> some View { HStack(spacing: 7, content: c).font(.ui(14, .medium)).foregroundStyle(p.fg2).padding(.horizontal, 14).frame(height: 36).contentShape(.capsule) }
    private func pill<C: View>(_ f: @escaping () -> Void, @ViewBuilder label: () -> C) -> some View { Button(action: f) { face(label) }.buttonStyle(.plain).pane() }
}
struct StepRing: View {
    var done: Double; var of: Double
    @Environment(\.p) private var p
    var body: some View { ZStack { Circle().stroke(p.line, lineWidth: 2.5); Circle().trim(from: 0, to: of > 0 ? done / of : 0).stroke(p.ok, style: .init(lineWidth: 2.5, lineCap: .round)).rotationEffect(.degrees(-90)) }.frame(width: 14, height: 14).animation(.smooth, value: done) }
}

/// A new session: where the work happens, said as a sentence.
struct StartScreen: View {
    /// What's left above the message box.
    @State private var room: CGFloat = 0
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @FocusState private var typing: Bool
    @State private var tight = false
    @Environment(\.verticalSizeClass) private var height
    /// On its side: wide rather than tall.
    private var low: Bool { height == .compact }
    @State private var home: Live?
    @State private var box: Live?
    /// It's on a machine: coming back from a screen over it changes nothing.
    @State private var begun = false
    var body: some View {
        let v = home?.v ?? J()
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                let asks = v.trust.exists || !v.connect.list.isEmpty || v.error.exists
                if !tight { Text(asks || low ? "What should we work on?" : "What should we\nwork on?").font(.ui(asks || low ? 26 : 34, .semibold)).tracking(asks || low ? -0.6 : -0.9).foregroundStyle(p.fg).minimumScaleFactor(0.6).fixedSize(horizontal: false, vertical: true) }
                if v.exists {
                    (low ? AnyLayout(HStackLayout(spacing: 18)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 2))) {
                        pick("on", v.name.string ?? "a machine") { ForEach(v.machines.list, id: \.key.str) { m in Button { store.act("homeOn", ["machine": m["key"].str]) } label: { MenuLine(m.name.str, m.note.string, m["key"].str == v.on.str ? "checkmark" : m.kind.str == "mac" ? "laptopcomputer" : "server.rack") }.disabled(!m.up.bool) } }
                        // Another machine's, while the one picked hasn't answered: held in place, not shown.
                        if v.on.exists { Group {
                            pick("in", v.project.string ?? "a folder") {
                                Button("Another folder…", systemImage: "folder.badge.plus") { store.act("pickProject") }
                                if !v.projects.list.isEmpty { Divider() }
                                ForEach(v.projects.list.prefix(20), id: \.path.str) { x in Button { store.act("project", ["path": x.path.str]) } label: { MenuLine(x.name.str, x.folder.string, x.on.bool ? "checkmark" : "folder") } }
                            }
                            if v.git.bool { Button { store.sheet("worktrees") } label: { line("in", v.own.bool ? "its own worktree" : v.branch.string.map { "the folder, on \($0)" } ?? "the folder") }.buttonStyle(.plain).opacity(v.asking.bool ? 0 : 1).disabled(v.asking.bool).animation(.smooth(duration: 0.2), value: v.asking.bool) }
                            if let from = v.start.string { Button { store.sheet("start-from") } label: { line("from", from) }.buttonStyle(.plain).opacity(v.asking.bool ? 0 : 1).disabled(v.asking.bool).accessibilityLabel("Starts from \(from)") }
                        }.opacity(v.going.bool ? 0 : 1).disabled(v.going.bool).animation(.smooth(duration: 0.2), value: v.going.bool) }
                    }
                    if let e = v.error.string { Text(e).font(.ui(15)).foregroundStyle(p.danger) }
                    if v.trust.exists { VStack(alignment: .leading, spacing: 10) { Text(v.trust.files.exists ? "\(v.project.str) has settings (\(v.trust.files.strings.joined(separator: ", "))) that can run commands on \(v["name"].string ?? "this computer")." : "Trust \(v.project.str)? Edits get checked for errors only in folders you trust.").font(.ui(15)).foregroundStyle(p.fg2).fixedSize(horizontal: false, vertical: true); HStack(spacing: 8) { Button(v.trust.files.exists ? "Trust this folder" : "Trust") { store.act("home.trust", ["yes": true]) }.buttonStyle(Press(kind: .ink, height: 42, wide: false)); Button(v.trust.files.exists ? "Open without them" : "Not now") { store.act("home.trust", ["yes": false]) }.buttonStyle(Press(kind: .quiet, height: 42, wide: false)) } } }
                    if !v.connect.list.isEmpty { VStack(alignment: .leading, spacing: 8) { Text("Sign in to a plan to start.").font(.ui(15)).foregroundStyle(p.fg2); ForEach(v.connect.list, id: \.id.str) { c in Button { store.sheet("provider", ["key": v.on.str, "id": c.id.str]) } label: { HStack { AgentMark(agent: c.id.str, size: 17); Text(c.plan.string ?? c.name.str) } }.buttonStyle(Press(kind: .quiet, height: 44, wide: false)) } } }
                }
            }.padding(.horizontal, 24).frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 8).frame(minHeight: room, alignment: .leading).contentShape(.rect).onTapGesture { typing = false }.swipesAway($typing)
        }.scrollBounceBehavior(.basedOnSize).scrollIndicators(.hidden).onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height - $0.contentInsets.top - $0.contentInsets.bottom } action: { room = max(0, $1) }
            .background { Ground(veil: .open) }
            .safeAreaBar(edge: .bottom) { VStack(spacing: 10) { ToastView(); Composer(v: v, box: box?.v ?? J(), typing: $typing, open: true) }.padding(.horizontal, 12).padding(.bottom, 4) }
            .navigationBarTitleDisplayMode(.inline).roomToType($tight)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Menu { Button("Continue from a terminal…", systemImage: "arrow.turn.down.right") { store.sheet("cli-sessions") }; Button("Terminal", systemImage: "terminal") { go(.terminal(jsonText(["on": v.on.str, "cwd": v.cwd.str]))) }; Button("Changes", systemImage: "plus.forwardslash.minus") { go(.changes("")) }; Button("Files", systemImage: "folder") { go(.files(nil)) }; Button("Search in folder", systemImage: "text.magnifyingglass") { go(.search(nil)) }; Button("Browser", systemImage: "globe") { Task { if let b = await store.run("browser.folder").id.string { go(.browser(b)) } } }; Button("Scripts", systemImage: "play") { store.sheet("scripts") }; Button("Git", icon: "git.branch") { store.sheet("git", ["cwd": v.cwd.str]) } } label: { Image(systemName: "ellipsis") }.disabled(!v.cwd.exists || v.going.bool).accessibilityLabel("This folder") } }
            .onAppear { if home == nil { home = Live("home"); box = Live("box"); typing = true; store.writingOn += 1 } }
            .task { await begin() }
            .onDisappear { if !begun { store.act("start.leave") } }
    }
    @Environment(\.nav) private var nav
    private func go(_ r: Route) { nav.go(r) }
    /// Where it goes is the core's to say. A machine picked meanwhile is the one.
    private func begin() async {
        let keep = store.placed; store.placed = false
        if begun, !keep { return }
        var q: [String: Any] = ["keep": keep]; q["on"] = store.machine
        if await store.run("start.on", q).on.bool { begun = true }
    }
    private func line(_ w: String, _ v: String) -> some View { HStack(spacing: 7) { Text(w).foregroundStyle(p.fg3).fixedSize().frame(minWidth: 42, alignment: .leading); Text(v).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle).contentTransition(.opacity); Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold)).foregroundStyle(p.fg3) }.font(.ui(19)).frame(height: 40).contentShape(.rect) }
    private func pick<C: View>(_ w: String, _ v: String, @ViewBuilder _ c: () -> C) -> some View { Menu(content: c) { line(w, v) } }
}
