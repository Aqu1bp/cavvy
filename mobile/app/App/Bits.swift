import SwiftUI

/// Three dots, stepped: Cavvy's sign of work. No spinners.
struct Dots: View {
    var color: Color; var size: CGFloat = 3.6
    @Environment(\.accessibilityReduceMotion) private var calm
    var body: some View {
        TimelineView(.periodic(from: .now, by: calm ? 60 : 0.3)) { t in
            let on = Int(t.date.timeIntervalSinceReferenceDate / 0.3) % 4
            HStack(spacing: size * 0.72) { ForEach(0..<3, id: \.self) { i in Circle().fill(color).frame(width: size, height: size).opacity(calm || i == on ? 1 : on == 3 ? 0.35 : 0.35) } }
        }.accessibilityHidden(true)
    }
}

struct AgentMark: View {
    var agent: Agent; var size: CGFloat = 14
    @Environment(\.p) private var p
    var body: some View { Image(agent.rawValue).resizable().scaledToFit().frame(width: size, height: size).foregroundStyle(p.fg2).accessibilityLabel(agent.name) }
}

/// "+48 −6", in the diff's colours.
struct Counts: View {
    var add: Int; var del: Int; var size: CGFloat = 13
    @Environment(\.p) private var p
    var body: some View {
        HStack(spacing: 5) { if add > 0 || del == 0 { Text("+\(add)").foregroundStyle(p.addFg) }; if del > 0 { Text("−\(del)").foregroundStyle(p.delFg) } }
            .font(.code(size, .medium)).accessibilityElement().accessibilityLabel("\(add) added, \(del) removed")
    }
}

/// A line that rolls when what it says changes.
struct Rolling<V: Equatable, C: View>: View {
    var value: V; @ViewBuilder var content: C
    @Environment(\.accessibilityReduceMotion) private var calm
    var body: some View {
        ZStack(alignment: .leading) { content.id(String(describing: value)).transition(calm ? .opacity : .asymmetric(insertion: .offset(y: 12).combined(with: .opacity), removal: .offset(y: -12).combined(with: .opacity))) }
            .animation(.smooth(duration: 0.32), value: value)
    }
}

struct Card<C: View>: View {
    var edge: Color?; var radius: CGFloat = 18; @ViewBuilder var content: C
    @Environment(\.p) private var p
    var body: some View {
        content.background(p.card, in: .rect(cornerRadius: radius, style: .continuous))
            .clipShape(.rect(cornerRadius: radius, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(edge ?? p.cardStroke, lineWidth: 1) }
    }
}

/// The filled button is ink; the others are quiet.
struct Press: ButtonStyle {
    enum Kind { case ink, quiet, danger }
    var kind: Kind; var height: CGFloat = 48; var wide = true
    @Environment(\.p) private var p
    @Environment(\.isEnabled) private var on
    func makeBody(configuration c: Configuration) -> some View {
        c.label.font(.ui(16, .medium)).lineLimit(1).minimumScaleFactor(0.8).padding(.horizontal, 16).frame(maxWidth: wide ? .infinity : nil).frame(height: height)
            .foregroundStyle(kind == .ink ? p.inkFg : kind == .danger ? p.danger : p.fg)
            .background(kind == .ink ? p.ink : p.fill, in: .capsule)
            .opacity(on ? 1 : 0.35).scaleEffect(c.isPressed ? 0.97 : 1).opacity(c.isPressed ? 0.85 : 1).animation(.snappy(duration: 0.18), value: c.isPressed)
    }
}
struct RowPress: ButtonStyle {
    @Environment(\.p) private var p
    func makeBody(configuration c: Configuration) -> some View { c.label.contentShape(.rect).background(p.fg.opacity(c.isPressed ? 0.06 : 0), in: .rect(cornerRadius: 14)).animation(.easeOut(duration: 0.15), value: c.isPressed) }
}

/// What floats at the bottom sits on the ground's own colour, faded in, so what scrolls under it never fights its words.
struct Fade: View {
    @Environment(\.p) private var p
    var body: some View { LinearGradient(stops: [.init(color: p.ground.opacity(0), location: 0), .init(color: p.ground.opacity(0.82), location: 0.42), .init(color: p.ground.opacity(0.96), location: 1)], startPoint: .top, endPoint: .bottom).padding(.top, -34).ignoresSafeArea().allowsHitTesting(false) }
}

func ago(_ d: Date, _ now: Date = .now) -> String {
    let s = Int(now.timeIntervalSince(d))
    return s < 60 ? "now" : s < 3600 ? "\(s / 60)m" : s < 86400 ? "\(s / 3600)h" : "\(s / 86400)d"
}
func span(_ s: Int) -> String { s < 60 ? "\(s)s" : s < 3600 ? "\(s / 60)m \(s % 60)s" : "\(s / 3600)h \(s / 60 % 60)m" }

struct ToastView: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    var body: some View {
        if let t = store.toast {
            HStack(spacing: 14) { Text(t.text).foregroundStyle(p.fg); if let u = t.undo { Button("Undo", action: u).foregroundStyle(p.accentText) } }
                .font(.ui(15, .medium)).padding(.horizontal, 18).frame(height: 44).glassEffect(.regular, in: .capsule)
                .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}
