import PhotosUI
import SwiftUI

struct SessionView: View {
    @Bindable var s: Session
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var renaming = false
    @State private var name = ""
    @State private var pos = ScrollPosition(edge: .bottom)
    @State private var low = true
    /// Whether a finger is what's moving it: only that leaves the end.
    @State private var held = false
    @FocusState private var typing: Bool

    var body: some View {
        Group { if s.status == .new { Start(s: s, typing: $typing) } else { talk } }
            .background { Ground(veil: s.status == .new ? .open : .reading) }
            .safeAreaBar(edge: .bottom) { dock }
            .overlay(alignment: .top) { if s.status != .new { LinearGradient(stops: [.init(color: p.ground.opacity(0.94), location: 0), .init(color: p.ground.opacity(0.86), location: 0.62), .init(color: p.ground.opacity(0), location: 1)], startPoint: .top, endPoint: .bottom).frame(height: 132).ignoresSafeArea().allowsHitTesting(false) } }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if s.status != .new { ToolbarItem(placement: .principal) { title } }
                if !s.files.isEmpty { ToolbarItem(placement: .topBarTrailing) { Button { store.path.append(.changes(s, nil)) } label: { (Text("+\(s.added)").foregroundStyle(p.addFg) + Text(s.removed > 0 ? " −\(s.removed)" : "").foregroundStyle(p.delFg)).font(.code(13, .medium)) }.accessibilityLabel("Review changes, \(s.added) added, \(s.removed) removed") } }
            }
            .alert("Rename session", isPresented: $renaming) { TextField("Name", text: $name); Button("Cancel", role: .cancel) {}; Button("Rename") { if !name.isEmpty { s.title = name } } }
            .onAppear { if s.status == .done { s.status = .idle }; Island.last = s; if s.status == .new { typing = true } }
            .sensoryFeedback(.success, trigger: s.status) { a, b in a == .working && b == .idle }
    }

    private var title: some View {
        Menu {
            Section("\(s.project) · \(s.machine)") { Label(s.branch, systemImage: "arrow.triangle.branch"); Label("\(s.context)% context", systemImage: "circle.dashed") }
            Button("Rename", systemImage: "pencil") { name = s.title; renaming = true }
            Button(s.pinned ? "Unpin" : "Pin", systemImage: "pin") { s.pinned.toggle() }
            if !s.running { Button("Archive", systemImage: "archivebox") { store.path.removeAll(); store.archive(s) } }
        } label: {
            VStack(spacing: 1) {
                Text(s.title).font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1).minimumScaleFactor(0.88)
                Text(s.project).font(.ui(12.5)).foregroundStyle(p.fg3).lineLimit(1)
            }.frame(maxWidth: s.files.isEmpty ? 262 : 214)
        }.accessibilityHint("Session actions")
    }

    private var talk: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 30) {
                ForEach(s.turns) { t in TurnView(s: s, t: t, last: t.id == s.turns.last?.id) }
                if let l = s.live { live(l) }
            }.padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 24)
        }
        .scrollPosition($pos).defaultScrollAnchor(.bottom, for: .initialOffset).defaultScrollAnchor(low ? .bottom : .top, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.containerSize.height - $0.contentInsets.bottom > $0.contentSize.height - 36 } action: { _, v in if v { low = true } else if held { low = false } else if low { pos.scrollTo(edge: .bottom) } }
        .onScrollPhaseChange { _, ph in held = ph == .interacting || ph == .decelerating }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .onChange(of: s.turns.count) { withAnimation(.smooth) { pos.scrollTo(edge: .bottom) } }
        .onChange(of: s.status) { if low { Task { try? await Task.sleep(for: .seconds(0.45)); withAnimation(.smooth) { pos.scrollTo(edge: .bottom) } } } }
        .onChange(of: s.request?.id) { if low { withAnimation(.smooth) { pos.scrollTo(edge: .bottom) } } }
    }

    private func live(_ l: Live) -> some View {
        HStack(spacing: 10) {
            if s.status == .working { Dots(color: p.working, size: 4) }
            Rolling(value: l) { if s.status == .needs { Text(l.label).font(.ui(15.5)).foregroundStyle(p.warn) } else { LiveWords(l: l, size: 15.5) } }
            Spacer(minLength: 0)
            Text(l.since, style: .timer).font(.ui(14)).monospacedDigit().foregroundStyle(p.fg3).multilineTextAlignment(.trailing).frame(width: 52, alignment: .trailing)
        }.frame(height: 24).clipped()
    }

    private var dock: some View {
        VStack(spacing: 10) {
            if !low, s.status != .new {
                Button { withAnimation(.smooth) { pos.scrollTo(edge: .bottom) } } label: { Image(systemName: "arrow.down").font(.system(size: 15, weight: .semibold)).foregroundStyle(p.fg).frame(width: 40, height: 40) }
                    .buttonStyle(.plain).glassEffect(.regular.interactive(), in: .circle).transition(.scale(0.6).combined(with: .opacity)).accessibilityLabel("Latest")
            } else if let n = next {
                Button { typing = false; withAnimation(.smooth) { store.path = [.session(n)] } } label: { HStack(spacing: 8) { Circle().fill(p.warn).frame(width: 7, height: 7); Text(n.title).font(.ui(15, .medium)).foregroundStyle(p.fg).lineLimit(1); Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3) }.padding(.horizontal, 16).frame(height: 40) }
                    .buttonStyle(.plain).glassEffect(.regular.interactive(), in: .capsule).transition(.move(edge: .bottom).combined(with: .opacity)).accessibilityLabel("Next: \(n.title) needs you")
            }
            ToastView()
            if let r = s.request { RequestCard(s: s, r: r, compact: typing).transition(.move(edge: .bottom).combined(with: .opacity)).id(r.id) }
            if !s.queue.isEmpty { UpNext(s: s) }
            Composer(s: s, typing: $typing)
        }.padding(.horizontal, 12).padding(.bottom, 4).background { if s.status != .new { Fade() } }.animation(.smooth(duration: 0.3), value: low).animation(.smooth(duration: 0.35), value: next?.id)
    }
    /// Once this one's answered, the next that waits is one tap away.
    private var next: Session? { s.request == nil && s.status != .new && !typing ? store.needs.first { $0 != s } : nil }
}

/// A new session: where the work happens, said as a sentence.
struct Start: View {
    @Bindable var s: Session
    @FocusState.Binding var typing: Bool
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    private let projects = ["acme-platform", "acme-api", "storefront", "field-app", "infra"]
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Spacer(minLength: 0)
            Text("What should we\nwork on?").font(.ui(34, .semibold)).tracking(-0.9).foregroundStyle(p.fg).minimumScaleFactor(0.6).fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 2) {
                pick("in", s.project) { Picker("Project", selection: $s.project) { ForEach(projects, id: \.self) { Text($0) } } }
                pick("on", s.machine) { Picker("Machine", selection: $s.machine) { ForEach(store.machines.filter(\.up)) { Label($0.name, systemImage: $0.icon).tag($0.name) } } }
                pick("in", s.branch.isEmpty ? "its own worktree" : "the main folder") { Picker("Where", selection: $s.branch) { Label("Its own worktree", systemImage: "arrow.triangle.branch").tag(""); Label("The main folder", systemImage: "folder").tag("main") } }
            }
            Spacer(minLength: 0); Spacer(minLength: 0)
        }.padding(.horizontal, 24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading).contentShape(.rect).onTapGesture { typing = false }
    }
    private func pick<C: View>(_ w: String, _ v: String, @ViewBuilder _ c: () -> C) -> some View {
        Menu(content: c) { HStack(spacing: 7) { Text(w).foregroundStyle(p.fg3).fixedSize().frame(minWidth: 26, alignment: .leading); Text(v).foregroundStyle(p.fg).contentTransition(.opacity); Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold)).foregroundStyle(p.fg3) }.font(.ui(19)).frame(height: 40).contentShape(.rect) }
    }
}

struct UpNext: View {
    @Bindable var s: Session
    @Environment(\.p) private var p
    var body: some View {
        Card { VStack(alignment: .leading, spacing: 0) {
            Text("Up next").font(.ui(13)).foregroundStyle(p.fg3).padding(.horizontal, 16).padding(.top, 10)
            ForEach(s.queue) { q in HStack(spacing: 4) { Text(q.text).font(.ui(15)).foregroundStyle(p.fg).lineLimit(1); Spacer()
                if s.running { Button("Steer") { withAnimation { s.queue.removeAll { $0 == q } }; Engine.steer(q.text, s) }.font(.ui(14, .medium)).foregroundStyle(p.accentText).frame(height: 44).padding(.horizontal, 8) }
                Button { withAnimation(.snappy) { s.queue.removeAll { $0 == q } } } label: { Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg3).frame(width: 36, height: 44) }.accessibilityLabel("Remove")
            }.padding(.leading, 16).padding(.trailing, 6) }
        } }.buttonStyle(.plain).transition(.move(edge: .bottom).combined(with: .opacity))
    }
}

struct Composer: View {
    @Bindable var s: Session
    @FocusState.Binding var typing: Bool
    @Environment(\.p) private var p
    @State private var text = ""
    @State private var photos: [PhotosPickerItem] = []
    @State private var images: [UIImage] = []
    @State private var picking = false
    private var open: Bool { typing || s.status == .new || !text.isEmpty || !images.isEmpty }
    private var ready: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty || !s.comments.isEmpty }
    private var hint: String { s.request != nil ? "Tell it what to do instead" : s.running ? "Add to this" : s.status == .new ? "Describe the work" : "Reply" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !images.isEmpty || !s.comments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) { HStack(spacing: 8) {
                    ForEach(Array(images.enumerated()), id: \.offset) { i, im in Image(uiImage: im).resizable().scaledToFill().frame(width: 58, height: 58).clipShape(.rect(cornerRadius: 12, style: .continuous)).overlay(alignment: .topTrailing) { Button { withAnimation { _ = images.remove(at: i) } } label: { Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(p.inkFg, p.ink).font(.system(size: 18)).padding(3) }.accessibilityLabel("Remove photo") } }
                    if !s.comments.isEmpty { HStack(spacing: 8) { Image(systemName: "text.bubble").font(.system(size: 13)); Text(s.comments.count == 1 ? "1 comment" : "\(s.comments.count) comments").font(.ui(14.5, .medium)); Button { withAnimation { s.comments = [] } } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3) }.accessibilityLabel("Remove comments") }.foregroundStyle(p.fg).padding(.horizontal, 13).frame(height: 36).background(p.fill, in: .capsule) }
                }.padding(.horizontal, 14).padding(.top, 12) }
            }
            HStack(alignment: .center, spacing: 4) {
                if !open { plus }
                TextField(hint, text: $text, prompt: Text(hint).foregroundStyle(p.fg3), axis: .vertical).font(.ui(17)).foregroundStyle(p.fg).lineLimit(1...7).focused($typing).tint(p.accent)
                    .padding(.leading, open ? 18 : 2).padding(.vertical, 14)
                if !open { send }
            }.padding(.trailing, open ? 16 : 7).padding(.leading, open ? 0 : 5)
            if open {
                HStack(spacing: 2) {
                    plus
                    Button { picking = true } label: { HStack(spacing: 6) { AgentMark(agent: s.model.agent, size: 15); Text(s.model.name).foregroundStyle(p.fg) }.chip() }
                    Menu { Picker("Mode", selection: $s.mode) { ForEach(Mode.allCases, id: \.self) { m in Label { Text(m.rawValue); Text(m.hint) } icon: { Image(systemName: m.icon) }.tag(m) } } } label: { Text(s.mode.rawValue).foregroundStyle(s.mode == .bypass ? p.danger : s.mode == .plan ? p.accentText : p.fg2).chip() }
                    Spacer(minLength: 0)
                    send
                }.padding(.leading, 5).padding(.trailing, 7).padding(.bottom, 7).transition(.opacity)
            }
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 27, style: .continuous))
        .animation(.smooth(duration: 0.28), value: open)
        .sheet(isPresented: $picking) { ModelSheet(s: s).environment(\.p, p) }
        .onChange(of: photos) { _, items in Task { for i in items { if let d = try? await i.loadTransferable(type: Data.self), let im = UIImage(data: d) { withAnimation { images.append(im) } } }; if !items.isEmpty { photos = [] } } }
        .onChange(of: s.mode) { _, m in if m == .bypass || m == .auto, s.request?.allows == true { Engine.answer(s, .allow) } }
    }
    private var plus: some View { PhotosPicker(selection: $photos, maxSelectionCount: 4, matching: .images) { Image(systemName: "plus").font(.system(size: 18, weight: .medium)).foregroundStyle(p.fg2).frame(width: 42, height: 42).contentShape(.circle) }.accessibilityLabel("Add photos") }

    @ViewBuilder private var send: some View {
        if s.running, s.request == nil, ready {
            Button("Queue") { let t = take(); withAnimation(.smooth) { s.queue.append(.init(text: t.0)) } }.font(.ui(15.5, .medium)).foregroundStyle(p.fg2).padding(.horizontal, 10).frame(height: 42)
            Button { Engine.steer(take().0, s) } label: { Text("Steer").font(.ui(15.5, .medium)).foregroundStyle(p.inkFg).padding(.horizontal, 17).frame(height: 40).background(p.ink, in: .capsule) }
        } else if s.running, !ready {
            Button { Engine.stop(s) } label: { RoundedRectangle(cornerRadius: 3.5).fill(p.fg).frame(width: 13, height: 13).frame(width: 40, height: 40).background(p.fill, in: .circle) }.accessibilityLabel("Stop").sensoryFeedback(.impact, trigger: s.status == .stopped)
        } else {
            Button { let t = take(); typing = false
                if s.request != nil { Engine.answer(s, .instead(t.0)) } else { Engine.send(t.0, images: t.1, to: s); Island.last = s }
            } label: { Image(systemName: "arrow.up").font(.system(size: 17, weight: .bold)).foregroundStyle(ready ? p.inkFg : p.fg3).frame(width: 40, height: 40).background(ready ? p.ink : p.fill, in: .circle) }.disabled(!ready).accessibilityLabel("Send")
        }
    }
    private func take() -> (String, [UIImage]) {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        for c in s.comments { t += "\(t.isEmpty ? "" : "\n\n")\(c.path):\(c.line)\n\(c.text)" }
        let i = images; text = ""; images = []; s.comments = []; return (t, i)
    }
}
private extension View { func chip() -> some View { font(.ui(15, .medium)).lineLimit(1).padding(.horizontal, 9).frame(height: 42).contentShape(.rect) } }
