import SwiftUI

/// Whose it is, by its mark.
struct AgentMark: View {
    var agent: String; var size: CGFloat = 14
    /// Said by VoiceOver: where nothing beside it says whose it is.
    var named = false
    @Environment(\.p) private var p
    private var id: String { String(agent.split(separator: "@").first ?? "") }
    private var said: String { id.replacingOccurrences(of: "-", with: " ").capitalized }
    var body: some View {
        if !id.isEmpty, UIImage(named: id) != nil { Image(id).resizable().scaledToFit().frame(width: size, height: size).foregroundStyle(p.fg2).accessibilityLabel(said).accessibilityHidden(!named) }
        else { Image(systemName: "sparkle").font(.system(size: size * 0.8)).foregroundStyle(p.fg3).frame(width: size, height: size).accessibilityLabel(said).accessibilityHidden(!named || id.isEmpty) }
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
    /// On a surface with corners of its own, it keeps off its edge.
    var inset: CGFloat = 0
    /// Room at its sides that isn't lit.
    var sides: CGFloat = 0
    @Environment(\.p) private var p
    func makeBody(configuration c: Configuration) -> some View { c.label.contentShape(.rect).background { RoundedRectangle(cornerRadius: inset > 0 ? 20 : 14, style: .continuous).fill(p.fg.opacity(c.isPressed ? 0.06 : 0)).padding(inset).padding(.horizontal, sides) }.animation(.easeOut(duration: 0.15), value: c.isPressed) }
}

/// What floats at the bottom sits on the ground's own colour, faded in, so what scrolls under it never fights its words.
struct Fade: View {
    @Environment(\.p) private var p
    var body: some View { LinearGradient(stops: [.init(color: p.ground.opacity(0), location: 0), .init(color: p.ground.opacity(0.82), location: 0.42), .init(color: p.ground.opacity(0.96), location: 1)], startPoint: .top, endPoint: .bottom).padding(.top, -34).ignoresSafeArea().allowsHitTesting(false) }
}

/// As the Mac's list says it (gui/src/lib/format.ts `ago`): to the nearest, and a date past a week.
func ago(_ d: Date, _ now: Date = .now) -> String {
    let s = max(0, now.timeIntervalSince(d).rounded()), n = { (by: Double) in Int((s / by).rounded()) }
    if s < 45 { return "now" }
    if s < 3600 { return "\(max(1, n(60)))m" }
    if s < 86400 { return "\(n(3600))h" }
    if s < 86400 * 7 { return "\(n(86400))d" }
    let day = Date.FormatStyle.dateTime.day().month(.abbreviated)
    return d.formatted(Calendar.current.isDate(d, equalTo: now, toGranularity: .year) ? day : day.year())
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
            .pane(22, tint: bad ? p.danger.opacity(0.18) : nil)
            // What's under it isn't tapped through it.
            .contentShape(.rect(cornerRadius: 22, style: .continuous)).onTapGesture {}
            .contextMenu { Button("Copy", systemImage: "square.on.square") { UIPasteboard.general.string = t.text.str } }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        } }.animation(.snappy, value: store.toasts.v)
    }
    private func said(_ t: J) -> some View { Text(ticked(t.text.str)).foregroundStyle(p.fg) }
    @ViewBuilder private func buttons(_ t: J, _ acts: [String], _ bad: Bool) -> some View {
        if let n = t.count.int { Text("\(n)×").foregroundStyle(p.fg3) }
        ForEach(Array(acts.enumerated()), id: \.offset) { i, a in Button { Task { store.said(await store.run("toast.do", ["id": t.id.v as Any, "i": i])) } } label: { Text(a).padding(12).contentShape(.rect).padding(-12) }.foregroundStyle(p.accentText).disabled(t.busy.bool) }
        if bad { Button { store.act("toast.dismiss", ["id": t.id.v as Any]) } label: { Image(systemName: "xmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.fg3).frame(width: 28, height: 28) }.accessibilityLabel("Dismiss") }
    }
}

/// A menu's row with a second line. Not a Label holding both: iOS 27 drops its second line, and the row's taps with it.
struct MenuLine: View {
    var name: String, detail: String?, icon: String?
    init(_ name: String, _ detail: String?, _ icon: String?) { self.name = name; self.detail = detail; self.icon = icon }
    var body: some View { Text(name); if let detail, !detail.isEmpty { Text(detail) }; if let icon { Image(icon: icon) } }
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

/// What a plain screen stands on: the app's ground, or the panel it was opened in.
struct Floor: View {
    @Environment(\.p) private var p
    @Environment(\.inSheet) private var inSheet
    var body: some View { (inSheet ? p.card : p.ground).ignoresSafeArea() }
}

/// What's written on in the middle of a page is all in view over the keyboard, its buttons too: iOS sees only to the field.
extension EnvironmentValues { @Entry var reveal: ScrollViewProxy? = nil }
extension View {
    func revealing(_ p: ScrollViewProxy) -> some View { environment(\.reveal, p) }
    /// `on`: it's what's being written in.
    func revealed(_ id: String, on: Bool) -> some View { modifier(Revealed(name: id, on: on)) }
}
private struct Revealed: ViewModifier {
    let name: String, on: Bool
    @Environment(\.reveal) private var reveal
    private func show() { guard on else { return }; withAnimation(.smooth(duration: 0.25)) { reveal?.scrollTo(name, anchor: .bottom) } }
    func body(content: Content) -> some View {
        content.id(name)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in show() }
            // Longer, by what's written in it.
            .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded() } action: { was, now in if now > was { show() } }
    }
}

/// On its side with the keyboard up, there's room for what's written and its buttons, not for the bars too.
extension EnvironmentValues { @Entry var tight = false }
extension View {
    /// Says so to what's in this, and puts the navigation bar away for it.
    func roomToType(_ tight: Binding<Bool>) -> some View { modifier(RoomToType(tight: tight)) }
    /// A field answers only on its line of text: this has the room around it answer too.
    func tapsToType(_ go: @escaping () -> Void) -> some View { background { Color.clear.contentShape(.rect).onTapGesture(perform: go) } }
    /// Swiped down, it puts the keyboard away. `but`: where the text is, when it's long enough to scroll.
    func swipesAway(_ typing: FocusState<Bool>.Binding, but text: CGRect = .zero) -> some View { modifier(SwipesAway(typing: typing, text: text)) }
    /// Takes no room, and is still there: taken out, a field just tapped would lose the keyboard.
    func putAway(_ away: Bool) -> some View { frame(height: away ? 0 : nil).padding(.top, away ? -10 : 0).opacity(away ? 0 : 1).allowsHitTesting(!away).accessibilityHidden(away) }
}
private struct SwipesAway: ViewModifier {
    @FocusState.Binding var typing: Bool
    let text: CGRect
    /// Whether this swipe scrolls the text: it has some above what shows.
    @State private var scrolls: Bool?
    @GestureState private var on = false
    func body(content: Content) -> some View {
        content.simultaneousGesture(DragGesture(minimumDistance: 16, coordinateSpace: .local).updating($on) { _, on, _ in on = true }.onChanged { g in
            if scrolls == nil { scrolls = text.contains(g.startLocation) && (UITextView.written?.contentOffset.y ?? 0) > 1 }
            let d = g.translation
            if typing, scrolls == false, d.height > 26, d.height > abs(d.width) * 1.4 { typing = false }
        }).onChange(of: on) { _, on in if !on { scrolls = nil } }
    }
}
private struct RoomToType: ViewModifier {
    @Binding var tight: Bool
    @State private var keys = false
    @Environment(\.verticalSizeClass) private var height
    func body(content: Content) -> some View {
        content.environment(\.tight, tight).toolbarVisibility(tight ? .hidden : .automatic, for: .navigationBar)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { n in
                // A hardware keyboard's own bar isn't one.
                keys = ((n.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect)?.height ?? 0) > 120
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keys = false }
            .onChange(of: keys && height == .compact) { _, t in withAnimation(.smooth(duration: 0.25)) { tight = t } }
    }
}

/// The git icons are Cavvy's own symbols (symbols.swift); every other one is Apple's. Beside words of its own, hide it from VoiceOver.
extension Image { init(icon: String) { self = icon.hasPrefix("git.") ? Image(icon) : Image(systemName: icon) } }
extension Label where Title == Text, Icon == Image { init(_ t: String, icon: String) { self.init { Text(t) } icon: { Image(icon: icon) } } }
extension Button where Label == SwiftUI.Label<Text, Image> { init(_ t: String, icon: String, role: ButtonRole? = nil, action: @escaping () -> Void) { self.init(role: role, action: action) { SwiftUI.Label(t, icon: icon) } } }
