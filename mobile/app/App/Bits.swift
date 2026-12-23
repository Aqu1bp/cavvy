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

/// Whose it is, by its mark.
struct AgentMark: View {
    var agent: String; var size: CGFloat = 14
    @Environment(\.p) private var p
    private var id: String { String(agent.split(separator: "@").first ?? "") }
    var body: some View {
        if !id.isEmpty, UIImage(named: id) != nil { Image(id).resizable().scaledToFit().frame(width: size, height: size).foregroundStyle(p.fg2).accessibilityLabel(id) }
        else { Image(systemName: "sparkle").font(.system(size: size * 0.8)).foregroundStyle(p.fg3).frame(width: size, height: size) }
    }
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
    var kind: Kind; var height: CGFloat = 48; var wide = true; var lines = 1
    @Environment(\.p) private var p
    @Environment(\.isEnabled) private var on
    func makeBody(configuration c: Configuration) -> some View {
        c.label.font(.ui(16, .medium)).lineLimit(lines).multilineTextAlignment(.center).minimumScaleFactor(0.8).padding(.horizontal, 16).padding(.vertical, lines > 1 ? 6 : 0).frame(maxWidth: wide ? .infinity : nil).frame(minHeight: height, maxHeight: lines > 1 ? nil : height)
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

/// How long since `ms`, counting while it's on.
struct Clock: View {
    var since: Double
    var body: some View { TimelineView(.periodic(from: .now, by: 1)) { t in Text(span(max(0, Int(t.date.timeIntervalSince1970 - since / 1000)))).monospacedDigit() } }
}

/// What the app says, over the message box: a line with its Undo, or what went wrong, until it's put away.
struct ToastView: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    var body: some View {
        let all = store.toasts.v.list.suffix(2)
        VStack(spacing: 8) { ForEach(all, id: \.id.int) { t in
            let bad = t.level.str == "error", acts = t.actions.strings
            // Beside its button when that leaves it on one line, else over it.
            ViewThatFits(in: .horizontal) {
                if !acts.isEmpty { HStack(spacing: 12) { said(t).lineLimit(1).fixedSize(); buttons(t, acts, bad) } }
                if acts.isEmpty { HStack(spacing: 12) { said(t).lineLimit(bad ? 6 : 2).fixedSize(horizontal: false, vertical: true); buttons(t, acts, bad) } }
                else { VStack(alignment: .leading, spacing: 8) { said(t).lineLimit(6).fixedSize(horizontal: false, vertical: true); HStack(spacing: 18) { buttons(t, acts, bad) } } }
            }
            .font(.ui(15, .medium)).buttonStyle(.plain).padding(.leading, 18).padding(.trailing, bad ? 10 : 18).padding(.vertical, 11)
            // Backed, so it reads over a page or a picture of any colour.
            .background(p.card.opacity(0.82), in: .rect(cornerRadius: 22, style: .continuous))
            .glassEffect(.regular.tint(bad ? p.danger.opacity(0.18) : nil), in: .rect(cornerRadius: 22, style: .continuous))
            .contextMenu { Button("Copy", systemImage: "square.on.square") { UIPasteboard.general.string = t.text.str } }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        } }.animation(.snappy, value: store.toasts.v)
    }
    private func said(_ t: J) -> some View { Text(ticked(t.text.str)).foregroundStyle(p.fg) }
    @ViewBuilder private func buttons(_ t: J, _ acts: [String], _ bad: Bool) -> some View {
        if let n = t.count.int { Text("\(n)×").foregroundStyle(p.fg3) }
        ForEach(Array(acts.enumerated()), id: \.offset) { i, a in Button { Task { if let id = await store.run("toast.do", ["id": t.id.v as Any, "i": i]).open.string { store.show(id) } } } label: { Text(a).padding(12).contentShape(.rect).padding(-12) }.foregroundStyle(p.accentText).disabled(t.busy.bool) }
        if bad { Button { store.act("toast.dismiss", ["id": t.id.v as Any]) } label: { Image(systemName: "xmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.fg3).frame(width: 28, height: 28) }.accessibilityLabel("Dismiss") }
    }
}

/// A menu's row with a second line. Not a Label holding both: iOS 27 drops its second line, and the row's taps with it.
struct MenuLine: View {
    var name: String, detail: String?, icon: String?
    init(_ name: String, _ detail: String?, _ icon: String?) { self.name = name; self.detail = detail; self.icon = icon }
    var body: some View { Text(name); if let detail, !detail.isEmpty { Text(detail) }; if let icon { Image(systemName: icon) } }
}

/// Words with `code` among them.
func ticked(_ s: String, _ size: CGFloat = 13.5) -> AttributedString {
    var out = AttributedString()
    for (i, part) in s.components(separatedBy: "`").enumerated() { var a = AttributedString(part); if i % 2 == 1 { a.font = .code(size) }; out += a }
    return out
}

extension Binding where Value == String {
    /// Says each thing typed. Not `onChange`: SwiftUI skips it for a letter that comes in the same frame as another.
    func said(_ f: @escaping (String) -> Void) -> Binding { .init(get: { wrappedValue }, set: { let was = wrappedValue; wrappedValue = $0; if $0 != was { f($0) } }) }
}
