import SwiftUI

struct SettingsView: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var adding = false
    var body: some View {
        @Bindable var store = store
        ScrollView {
            VStack(alignment: .leading, spacing: 32) {
                group("Machines") {
                    ForEach(store.machines) { m in
                        let n = store.sessions.count { $0.machine == m.name && $0.running }
                        HStack(spacing: 14) { Image(systemName: m.icon).font(.system(size: 17)).foregroundStyle(m.up ? p.fg2 : p.fg4).frame(width: 26); Text(m.name).font(.ui(17)).foregroundStyle(m.up ? p.fg : p.fg3); Spacer(); Text(!m.up ? m.state : n > 0 ? "\(n) running" : m.state).font(.ui(15)).foregroundStyle(n > 0 ? p.working : p.fg3).contentTransition(.numericText()) }.frame(height: 52); rule
                    }
                    Button { adding = true } label: { HStack(spacing: 14) { Image(systemName: "plus").font(.system(size: 17, weight: .medium)).frame(width: 26); Text("Add a machine").font(.ui(17)); Spacer() }.foregroundStyle(p.accentText).frame(height: 52).contentShape(.rect) }.buttonStyle(.plain)
                }
                group("Plan usage") { VStack(spacing: 22) { ForEach([Agent.claude, .codex], id: \.self) { a in
                    let l = store.limits.filter { $0.agent == a }
                    VStack(alignment: .leading, spacing: 12) { HStack(spacing: 10) { AgentMark(agent: a, size: 17); Text(l[0].plan).font(.ui(17)).foregroundStyle(p.fg) }; ForEach(l) { LimitBar(l: $0) } }
                } }.padding(.vertical, 12) }
                group("This phone") {
                    Button { store.path.append(.appearance) } label: { HStack { Text("Appearance").font(.ui(17)).foregroundStyle(p.fg); Spacer(); Text(store.theme.name).font(.ui(16)).foregroundStyle(p.fg3); Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg4) }.frame(height: 52).contentShape(.rect) }.buttonStyle(.plain); rule
                    Toggle("Notify when one needs you", isOn: $store.notifyNeeds).row(); rule
                    Toggle("Notify when one finishes", isOn: $store.notifyDone).row(); rule
                    Toggle("Live Activity", isOn: $store.island).row().onChange(of: store.island) { Island.sync() }
                }
            }.font(.ui(17)).foregroundStyle(p.fg).tint(p.ok).padding(.horizontal, 24).padding(.top, 12).padding(.bottom, 40)
        }
        .background { p.ground.ignoresSafeArea() }.navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .principal) { Text("Settings").font(.ui(17, .semibold)).foregroundStyle(p.fg) } }
        .sheet(isPresented: $adding) { AddMachine().environment(\.p, p) }
    }
    private var rule: some View { Rectangle().fill(p.line).frame(height: 1) }
    private func group<C: View>(_ t: String, @ViewBuilder _ c: () -> C) -> some View { VStack(alignment: .leading, spacing: 4) { Text(t).font(.ui(14, .medium)).foregroundStyle(p.fg3); VStack(alignment: .leading, spacing: 0, content: c) } }
}
private extension View { func row() -> some View { frame(height: 52) } }

struct LimitBar: View {
    var l: Limit; @Environment(\.p) private var p
    var body: some View {
        VStack(spacing: 7) {
            HStack { Text(l.window).foregroundStyle(p.fg2); Spacer(); Text("\(Int(l.used * 100))%").foregroundStyle(l.used > 0.85 ? p.warn : p.fg); Text("resets \(l.resets.first!.isNumber ? "in " : "")\(l.resets)").foregroundStyle(p.fg3) }.font(.ui(14.5)).monospacedDigit()
            GeometryReader { g in ZStack(alignment: .leading) { Capsule().fill(p.fill); Capsule().fill(l.used > 0.85 ? p.warn : p.fg2).frame(width: g.size.width * l.used) } }.frame(height: 5)
        }.accessibilityElement(children: .combine)
    }
}

struct AppearanceView: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        ScrollView {
            VStack(spacing: 26) {
                LazyVGrid(columns: [.init(.flexible(), spacing: 14), .init(.flexible())], spacing: 20) { ForEach(Theme.all) { t in
                    Button { withAnimation(.smooth(duration: 0.5)) { store.theme = t } } label: { VStack(spacing: 10) { Tile(t: t, p: t.palette(t.forced ?? scheme)).overlay { RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(store.theme == t ? p.fg : p.fg.opacity(0.12), lineWidth: store.theme == t ? 2.5 : 1) }
                        Text(t.name).font(.ui(15, store.theme == t ? .semibold : .regular)).foregroundStyle(store.theme == t ? p.fg : p.fg2) } }.buttonStyle(.plain).accessibilityAddTraits(store.theme == t ? .isSelected : [])
                } }
                if store.theme.forced == nil { HStack(spacing: 4) { ForEach([("System", ColorScheme?.none), ("Light", .light), ("Dark", .dark)], id: \.0) { n, v in Button { withAnimation(.snappy) { store.scheme = v } } label: { Text(n).font(.ui(15, .medium)).foregroundStyle(store.scheme == v ? p.inkFg : p.fg2).frame(maxWidth: .infinity).frame(height: 40).background(store.scheme == v ? p.ink : .clear, in: .capsule).contentShape(.capsule) }.buttonStyle(.plain) } }.padding(4).background(p.fill, in: .capsule) }
            }.padding(.horizontal, 20).padding(.top, 12).padding(.bottom, 40)
        }
        .background { p.ground.ignoresSafeArea() }.navigationBarTitleDisplayMode(.inline).sensoryFeedback(.selection, trigger: store.theme)
        .toolbar { ToolbarItem(placement: .principal) { Text("Appearance").font(.ui(17, .semibold)).foregroundStyle(p.fg) } }
    }
    /// The theme, live, with a small Home over it.
    private struct Tile: View {
        var t: Theme, p: Palette
        var body: some View {
            ZStack(alignment: .topLeading) {
                p.ground
                if p.scene != .none { SceneView(kind: p.scene, dark: p.dark, work: 0.6, scale: 1); LinearGradient(colors: [p.ground.opacity(0), p.ground.opacity(0.72)], startPoint: .top, endPoint: .center) }
                VStack(alignment: .leading, spacing: 11) {
                    Capsule().fill(p.fg.opacity(0.8)).frame(width: 40, height: 5).frame(maxWidth: .infinity).padding(.top, 6)
                    HStack(spacing: 5) { ForEach(0..<4, id: \.self) { i in Capsule().fill(i == 0 ? p.ink : p.fg.opacity(0.14)).frame(width: [18, 34, 30, 30][i], height: 13) } }.padding(.bottom, 2)
                    ForEach(0..<4, id: \.self) { i in HStack(spacing: 9) {
                        Circle().fill(p.fill).strokeBorder([p.warn, p.working, p.ok, .clear][i], lineWidth: 1.2).frame(width: 21, height: 21)
                        VStack(alignment: .leading, spacing: 5) { Capsule().fill(p.fg.opacity(0.7)).frame(width: [70, 88, 60, 78][i], height: 4.5); Capsule().fill(p.fg.opacity(0.28)).frame(width: [54, 46, 62, 40][i], height: 4) }
                    } }
                    Spacer(); HStack { Spacer(); Circle().fill(p.ink).frame(width: 18, height: 18) }.padding(4).background(p.fg.opacity(0.12), in: .capsule) }.padding(13)
            }.frame(height: 226).clipShape(.rect(cornerRadius: 26, style: .continuous))
        }
    }
}

struct AddMachine: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.dismiss) private var dismiss
    @State private var host = ""
    @State private var stage = 0
    @FocusState private var on: Bool
    private let steps = ["Connecting", "Installing Cavvy", "Signing in"]
    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Add a machine").font(.ui(24, .semibold)).tracking(-0.4).foregroundStyle(p.fg)
            Text("Anything you can reach with SSH.").font(.ui(16)).foregroundStyle(p.fg2)
            TextField("you@host", text: $host).font(.code(17)).tint(p.accent).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL).focused($on).padding(.horizontal, 18).frame(height: 54).background(p.fill, in: .capsule).disabled(stage > 0)
            Button { go() } label: { if stage > 0 { HStack(spacing: 10) { Dots(color: p.inkFg, size: 4.5); Rolling(value: stage) { Text(steps[min(stage, 3) - 1]) } } } else { Text("Connect") } }.buttonStyle(Press(kind: .ink, height: 52)).disabled(host.count < 3).allowsHitTesting(stage == 0)
        }.padding(24).padding(.top, 6).presentationDetents([.height(290)]).presentationBackground(p.card).onAppear { on = true }
    }
    private func go() { on = false; Task { for i in 1...3 { withAnimation { stage = i }; try? await Task.sleep(for: .seconds(1.2)) }
        let n = String(host.split(separator: "@").last ?? "server"); withAnimation { store.machines.append(.init(name: n, icon: "server.rack", state: "Connected")) }; dismiss() } }
}
