import SwiftUI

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
                if p.scene != .none { SceneView(kind: p.scene, dark: p.dark, scale: 1, ground: false); LinearGradient(colors: [p.ground.opacity(0), p.ground.opacity(0.72)], startPoint: .top, endPoint: .center) }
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
