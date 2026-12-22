import SwiftUI

/// Two panes in one sheet, as on the desktop: the model in use with its effort, then the models.
struct ModelSheet: View {
    @Bindable var s: Session
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var listing = false
    @State private var find = ""
    @State private var tab = "Favorites"
    @State private var size = PresentationDetent.height(276)
    private var tabs: [String] { ["Favorites"] + Agent.allCases.map(\.name) }
    private var models: [Model] { Model.all.filter { m in find.isEmpty ? (tab == "Favorites" ? store.favorites.contains(m.id) : m.agent.name == tab) : m.name.localizedCaseInsensitiveContains(find) || m.agent.name.localizedCaseInsensitiveContains(find) } }
    var body: some View {
        Group { if listing { list } else { effort } }
            .presentationDetents(listing ? [.fraction(0.72)] : [.height(276)], selection: $size).presentationBackground(p.card).tint(p.fg)
    }
    private var effort: some View {
        VStack(alignment: .leading, spacing: 26) {
            Button { size = .fraction(0.72); withAnimation(.smooth(duration: 0.3)) { listing = true } } label: { HStack(spacing: 12) { AgentMark(agent: s.model.agent, size: 24); Text(s.model.name).font(.ui(22, .semibold)).foregroundStyle(p.fg); Image(systemName: "chevron.right").font(.system(size: 14, weight: .semibold)).foregroundStyle(p.fg3); Spacer() }.frame(height: 40).contentShape(.rect) }.buttonStyle(.plain)
            VStack(alignment: .leading, spacing: 14) {
                HStack { Text("Effort").foregroundStyle(p.fg2); Spacer(); Text(efforts[s.effort]).foregroundStyle(p.fg).contentTransition(.opacity) }.font(.ui(16, .medium))
                EffortBar(level: $s.effort)
            }
            Toggle(isOn: $s.fast) { HStack(spacing: 8) { Image(systemName: "bolt.fill").font(.system(size: 14)).foregroundStyle(s.fast ? p.warn : p.fg3); Text("Fast mode").font(.ui(16, .medium)).foregroundStyle(s.model.fast ? p.fg : p.fg3) } }.tint(p.ok).disabled(!s.model.fast)
        }.padding(.horizontal, 24).padding(.top, 2).frame(maxHeight: .infinity).transition(.opacity)
    }
    private var list: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Button { back() } label: { Image(systemName: "chevron.left").font(.system(size: 17, weight: .semibold)).foregroundStyle(p.fg).frame(width: 40, height: 44) }.buttonStyle(.plain).accessibilityLabel("Back")
                HStack(spacing: 8) { Image(systemName: "magnifyingglass").foregroundStyle(p.fg3); TextField("Search models", text: $find).font(.ui(16)).tint(p.accent).autocorrectionDisabled() }.padding(.horizontal, 14).frame(height: 44).background(p.fill, in: .capsule)
            }.padding(.horizontal, 14).padding(.top, 20)
            // All of them on one line, so none hides past the edge: marks, and the chosen one's name.
            if find.isEmpty { HStack(spacing: 0) { ForEach(tabs, id: \.self) { t in
                let on = tab == t, a = Agent.allCases.first { $0.name == t }
                Button { withAnimation(.snappy(duration: 0.25)) { tab = t } } label: {
                    HStack(spacing: 7) { if let a { AgentMark(agent: a, size: 17) } else { Image(systemName: on ? "star.fill" : "star").font(.system(size: 15)).foregroundStyle(p.fg2) }
                        if on { Text(t).font(.ui(15, .medium)).foregroundStyle(p.fg).fixedSize() } }
                        .padding(.horizontal, on ? 13 : 0).frame(maxWidth: on ? nil : .infinity).frame(height: 38).background(on ? p.fill : .clear, in: .capsule).contentShape(.rect)
                }.buttonStyle(.plain).accessibilityLabel(t).accessibilityAddTraits(on ? .isSelected : [])
            } }.padding(.horizontal, 16).padding(.vertical, 10) }
            ScrollView { LazyVStack(spacing: 0) { ForEach(models) { m in
                Button { withAnimation { s.model = m; if !m.fast { s.fast = false } }; back() } label: {
                    HStack(spacing: 13) { Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(p.fg).opacity(m == s.model ? 1 : 0).frame(width: 16); AgentMark(agent: m.agent, size: 18); Text(m.name).font(.ui(17)).foregroundStyle(p.fg); Spacer()
                        Button { if store.favorites.remove(m.id) == nil { store.favorites.insert(m.id) } } label: { Image(systemName: store.favorites.contains(m.id) ? "star.fill" : "star").font(.system(size: 14)).foregroundStyle(store.favorites.contains(m.id) ? p.fg2 : p.fg4).frame(width: 44, height: 50) }.buttonStyle(.plain).accessibilityLabel("Favorite") }
                    .padding(.leading, 20).padding(.trailing, 10).frame(height: 52).contentShape(.rect) }.buttonStyle(.plain)
            } } }.sensoryFeedback(.selection, trigger: s.model)
        }.transition(.opacity)
    }
    private func back() { size = .height(276); withAnimation(.smooth(duration: 0.3)) { listing = false; find = "" } }
}

struct EffortBar: View {
    @Binding var level: Int
    @Environment(\.p) private var p
    var body: some View {
        GeometryReader { g in
            let w = g.size.width, k = (w - 44) / 4
            ZStack(alignment: .leading) {
                Capsule().fill(p.fill)
                Capsule().fill(p.ink).frame(width: 44 + k * CGFloat(level))
                ForEach(0..<5, id: \.self) { i in Circle().fill(i <= level ? p.inkFg.opacity(i == level ? 0 : 0.35) : p.fg3.opacity(0.6)).frame(width: 5, height: 5).offset(x: 22 + k * CGFloat(i) - 2.5) }
                Circle().fill(p.inkFg).frame(width: 34, height: 34).offset(x: 5 + k * CGFloat(level))
            }
            .contentShape(.capsule).gesture(DragGesture(minimumDistance: 0).onChanged { v in let n = max(0, min(4, Int(((v.location.x - 22) / k).rounded()))); if n != level { withAnimation(.snappy(duration: 0.22)) { level = n } } })
        }.frame(height: 44).sensoryFeedback(.selection, trigger: level)
        .accessibilityElement().accessibilityLabel("Effort").accessibilityValue(efforts[level]).accessibilityAdjustableAction { level = max(0, min(4, level + ($0 == .increment ? 1 : -1))) }
    }
}

struct FindSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.dismiss) private var dismiss
    @State private var q = ""
    @FocusState private var on: Bool
    private var hits: [Session] { store.sessions.filter { s in q.isEmpty || [s.title, s.project, s.machine, s.branch].contains { $0.localizedCaseInsensitiveContains(q) } || s.turns.contains { t in t.prompt.localizedCaseInsensitiveContains(q) || t.blocks.contains { if case .text(let x) = $0.kind { x.localizedCaseInsensitiveContains(q) } else { false } } } } }
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) { HStack(spacing: 9) { Image(systemName: "magnifyingglass").foregroundStyle(p.fg3); TextField("Search sessions", text: $q).font(.ui(17)).tint(p.accent).focused($on).autocorrectionDisabled() }.padding(.horizontal, 16).frame(height: 48).background(p.fill, in: .capsule); Button("Cancel") { dismiss() }.font(.ui(16)).foregroundStyle(p.fg2).padding(.horizontal, 4) }.padding(.horizontal, 16).padding(.top, 20).padding(.bottom, 8)
            if hits.isEmpty { Spacer(); Text("No matches").font(.ui(16)).foregroundStyle(p.fg3); Spacer(); Spacer() }
            else { ScrollView { LazyVStack(spacing: 0) { ForEach(hits) { s in Button { dismiss(); store.path = [.session(s)] } label: { SessionRow(s: s) }.buttonStyle(RowPress()) } }.padding(.horizontal, 10) }.scrollDismissesKeyboard(.immediately) }
        }.background(p.card.ignoresSafeArea()).onAppear { on = true }.tint(p.fg)
    }
}
