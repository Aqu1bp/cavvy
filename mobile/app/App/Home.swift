import SwiftUI

struct Home: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var find = false
    @State private var renaming: Session?
    @State private var name = ""
    @State private var sift = Sift.all

    /// Who needs you, then who's working, then the rest: pinned first, newest first.
    private var list: [Session] {
        store.needs + store.working + store.shown.filter { !$0.running }.sorted { ($0.pinned ? 1 : 0, $0.updated) > ($1.pinned ? 1 : 0, $1.updated) }
    }

    var body: some View {
        let l = list.filter(sift.has)
        List {
            ForEach(l) { row($0) }
            if l.isEmpty { Text(sift.none).font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 180).plainRow() }
        }
        .listStyle(.plain).scrollContentBackground(.hidden).scrollEdgeEffectStyle(.soft, for: .all).environment(\.defaultMinListRowHeight, 0)
        .animation(.smooth(duration: 0.45), value: store.shown.map { "\($0.id)\($0.status)" })
        .background { Ground(veil: .home) }
        .safeAreaBar(edge: .top) { FilterPills(on: $sift) }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 10) { ToastView(); start }.padding(.horizontal, 16).padding(.bottom, 4).background { Fade() }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { machines }
            ToolbarItem(placement: .principal) { Text(store.machine ?? "Sessions").font(.ui(17, .semibold)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle).frame(maxWidth: 190).contentTransition(.opacity).accessibilityAddTraits(.isHeader) }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button("Search", systemImage: "magnifyingglass") { find = true }
                Button("Settings", systemImage: "gearshape") { store.path.append(.settings) }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $find) { FindSheet().environment(\.p, p) }
        .alert("Rename session", isPresented: .init(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $name); Button("Cancel", role: .cancel) {}; Button("Rename") { if !name.isEmpty { renaming?.title = name } }
        }
    }

    private var machines: some View {
        @Bindable var store = store
        return Menu {
            Picker("Machine", selection: $store.machine.animation(.smooth)) {
                Label("All machines", systemImage: "square.stack.3d.up").tag(String?.none)
                ForEach(store.machines) { m in Label { Text(m.name); if !m.up { Text(m.state) } } icon: { Image(systemName: m.icon) }.tag(String?.some(m.name)) }
            }
        } label: {
            HStack(spacing: 8) { Mark(size: 19, c: p.fg, dot: p.accent); Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(p.fg3) }.padding(.horizontal, 4)
        }.accessibilityLabel(store.machine ?? "All machines")
    }

    /// The message box, where it is in every session: here it starts one.
    private var start: some View {
        Button { store.newSession() } label: {
            HStack(spacing: 10) {
                Text("What should we work on?").font(.ui(17)).foregroundStyle(p.fg2).lineLimit(1).minimumScaleFactor(0.7)
                Spacer()
                Image(systemName: "plus").font(.system(size: 17, weight: .semibold)).foregroundStyle(p.inkFg).frame(width: 40, height: 40).background(p.ink, in: .circle)
            }.padding(.leading, 22).padding(.trailing, 7).frame(height: 54).contentShape(.capsule)
        }
        .buttonStyle(.plain).glassEffect(.regular.interactive(), in: .capsule).accessibilityLabel("New session")
    }

    private func row(_ s: Session) -> some View {
        Button { store.path.append(.session(s)) } label: { SessionRow(s: s) }
            .buttonStyle(RowPress()).plainRow(insets: 10)
            .swipeActions(edge: .trailing, allowsFullSwipe: !s.running) {
                if !s.running { Button("Archive", systemImage: "archivebox") { store.archive(s) }.tint(p.lineStrong) }
                else { Button("Stop", systemImage: "stop.fill") { Engine.stop(s) }.tint(p.danger) }
            }
            .swipeActions(edge: .leading, allowsFullSwipe: s.request?.allows != true) {
                if s.request?.allows == true { Button("Allow once", systemImage: "checkmark") { Engine.answer(s, .allow) }.tint(p.ok) }
                else { Button(s.pinned ? "Unpin" : "Pin", systemImage: s.pinned ? "pin.slash" : "pin") { s.pinned.toggle() }.tint(p.lineStrong) }
            }
            .contextMenu { menu(s) }
    }
    @ViewBuilder private func menu(_ s: Session) -> some View {
        if s.request?.allows == true { Section(s.request!.line) { Button("Allow once", systemImage: "checkmark") { Engine.answer(s, .allow) }; Button("Deny", systemImage: "xmark", role: .destructive) { Engine.answer(s, .deny) } } }
        Button("Rename", systemImage: "pencil") { name = s.title; renaming = s }
        Button(s.pinned ? "Unpin" : "Pin", systemImage: "pin") { withAnimation { s.pinned.toggle() } }
        if s.running { Button("Stop", systemImage: "stop.fill", role: .destructive) { Engine.stop(s) } } else { Button("Archive", systemImage: "archivebox") { store.archive(s) } }
    }
}

extension View {
    func plainRow(insets: CGFloat = 0) -> some View { listRowInsets(.init(top: 0, leading: insets, bottom: 0, trailing: insets)).listRowSeparator(.hidden).listRowBackground(Color.clear) }
}

enum Sift: CaseIterable, Identifiable {
    case all, needs, working, done
    var id: Self { self }
    var name: String { switch self { case .all: "All"; case .needs: "Needs you"; case .working: "Working"; case .done: "Finished" } }
    var none: String { switch self { case .all: "No sessions yet"; case .needs: "Nothing needs you"; case .working: "Nothing is working"; case .done: "Nothing new has finished" } }
    @MainActor func has(_ s: Session) -> Bool { switch self { case .all: true; case .needs: s.status == .needs; case .working: s.status == .working; case .done: s.status == .done } }
}

struct FilterPills: View {
    @Binding var on: Sift
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 7) { ForEach(Sift.allCases) { f in
                let n = store.shown.count { f.has($0) }
                Button { withAnimation(.smooth(duration: 0.3)) { on = f } } label: {
                    HStack(spacing: 5) {
                        Text(f.name).foregroundStyle(on == f ? p.inkFg : p.fg)
                        if f != .all, n > 0 { Text("\(n)").monospacedDigit().foregroundStyle(on == f ? p.inkFg.opacity(0.65) : f == .needs ? p.warn : p.fg3).contentTransition(.numericText()) }
                    }.font(.ui(14.5, .medium)).padding(.horizontal, 12).frame(height: 36).background(on == f ? p.ink : .clear, in: .capsule).contentShape(.capsule)
                }.buttonStyle(.plain).glassEffect(on == f ? .identity : .regular.interactive(), in: .capsule).accessibilityAddTraits(on == f ? .isSelected : [])
            } }.padding(.horizontal, 16).padding(.top, 6).padding(.bottom, 10)
        }.scrollIndicators(.hidden).scrollClipDisabled()
    }
}

/// Whose it is, what it is, and where: the folder and the machine. The ring says how it stands; with Differentiate Without Color on, a mark does too.
struct SessionRow: View {
    @Bindable var s: Session
    @Environment(\.p) private var p
    @Environment(\.dynamicTypeSize) private var big
    @Environment(\.accessibilityDifferentiateWithoutColor) private var shapes
    private var ring: Color { switch s.status { case .needs: p.warn; case .working: p.working.opacity(0.7); case .done: p.ok; default: .clear } }
    private var stands: String { switch s.status { case .needs: "Needs you. \(s.request?.line ?? "")"; case .working: "Working"; case .done: "Finished"; case .stopped: "Stopped"; default: "" } }
    private var quiet: Bool { s.status == .idle || s.status == .stopped }
    var body: some View {
        HStack(spacing: 13) {
            AgentMark(agent: s.model.agent, size: 21).opacity(quiet ? 0.6 : 1).frame(width: 44, height: 44).background(p.fill, in: .circle)
                .overlay { Circle().strokeBorder(ring, lineWidth: 1.75) }
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(s.title).font(.ui(17, quiet ? .regular : .medium)).foregroundStyle(quiet ? p.fg2 : p.fg).lineLimit(big.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                    if s.pinned { Image(systemName: "pin.fill").font(.system(size: 10)).foregroundStyle(p.fg3).accessibilityLabel("Pinned") }
                    if shapes { mark.alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 6 } }
                    TimelineView(.periodic(from: .now, by: 20)) { t in Text(ago(s.status == .working ? s.turns.last?.started ?? s.updated : s.updated, t.date)).font(.ui(14)).monospacedDigit().foregroundStyle(p.fg3) }
                }
                Text("\(s.project) · \(s.machine)").font(.ui(15)).foregroundStyle(p.fg3).lineLimit(1)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 11).frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine).accessibilityValue(stands)
    }
    @ViewBuilder private var mark: some View {
        switch s.status {
        case .needs: Image(systemName: "exclamationmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.warn)
        case .working: Dots(color: p.working, size: 3.6)
        case .done: Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.ok)
        default: EmptyView()
        }
    }
}

/// "Editing src/auth/sso.ts": what it's doing, and on what.
struct LiveWords: View {
    var l: Live; var size: CGFloat
    @Environment(\.p) private var p
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(l.label).font(.ui(size)).foregroundStyle(p.working).fixedSize()
            Text(l.detail).font(.code(size - 2)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle)
        }
    }
}
