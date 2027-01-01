import SwiftUI

/// What the model said, as the core read its Markdown (mobile/core/src/md.ts).
struct Prose: View, Equatable {
    var md: J; var size: CGFloat = 16.5
    @Environment(\.p) private var p
    nonisolated static func == (a: Prose, b: Prose) -> Bool { a.md == b.md && a.size == b.size }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) { ForEach(Array(md.list.enumerated()), id: \.offset) { _, b in MdBlock(b: b, size: size).equatable() } }
            .font(.ui(size)).foregroundStyle(p.fg).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Runs of text with their marks. A path that's a file, and a link, are taps (`openURL` in the session's screen).
func runs(_ r: J, _ p: Palette, _ size: CGFloat, bold: Bool = false) -> AttributedString {
    var out = AttributedString()
    for x in r.list {
        // A path holds together: word joiners keep it from breaking at its slashes.
        var a = AttributedString(x.f.exists || (x.c.bool && x.t.str.count < 40) ? x.t.str.replacingOccurrences(of: "/", with: "\u{2060}/\u{2060}") : x.t.str)
        if x.c.bool || x.f.exists { a.font = .code(size - 2.2, bold ? .medium : .regular) } else if bold || x.b.bool { a.font = .ui(size, .semibold) }
        if x.i.bool { a.inlinePresentationIntent = .emphasized }
        if x.s.bool { a.strikethroughStyle = .single }
        if let f = x.f.string { a.link = fileLink(f, x.l.int); a.foregroundColor = p.accentText } else if let u = x.a.string { a.link = URL(string: u); a.foregroundColor = p.accentText } else if x.c.bool { a.foregroundColor = p.fg }
        out += a
    }
    return out
}
func fileLink(_ path: String, _ line: Int?) -> URL? {
    var c = URLComponents(); c.scheme = "cavvy-file"; c.host = "at"; c.queryItems = [.init(name: "p", value: path), .init(name: "l", value: line.map(String.init) ?? "")]
    return c.url
}

private struct MdBlock: View, Equatable {
    var b: J; var size: CGFloat
    @Environment(\.found) private var found
    @Environment(\.p) private var p
    nonisolated static func == (a: MdBlock, b: MdBlock) -> Bool { a.b == b.b && a.size == b.size }
    var body: some View {
        switch b.k.str {
        case "p": Text(runs(b.r, p, size).marking(found, p)).lineSpacing(4.5).fixedSize(horizontal: false, vertical: true)
        case "h": Text(runs(b.r, p, size + (b.n.int == 1 ? 3 : b.n.int == 2 ? 1.5 : 0.5), bold: true).marking(found, p)).padding(.top, 6).fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
        case "code": CodeWell(lang: b.title.string ?? b.lang.str, code: b.text.str, syntax: b.lang.string, open: b.open.exists)
        case "list":
            VStack(alignment: .leading, spacing: 7) { ForEach(Array(b.items.list.enumerated()), id: \.offset) { i, it in
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    if let c = it.check.int { Image(systemName: c == 1 ? "checkmark.square.fill" : "square").font(.system(size: size - 2)).foregroundStyle(c == 1 ? p.ok : p.fg3) }
                    else { Text(b.n.exists ? "\(b.n.int! + i)." : "•").foregroundStyle(p.fg3).monospacedDigit().frame(minWidth: b.n.exists ? 19 : 10, alignment: .leading) }
                    Prose(md: it.md, size: size)
                }
            } }
        case "quote": Prose(md: b.md, size: size).opacity(0.8).padding(.leading, 14).overlay(alignment: .leading) { Capsule().fill(p.lineStrong).frame(width: 2.5) }
        case "table": MdTable(b: b, size: size - 1.5)
        case "img": FilePicture(path: b.f.str, alt: b.alt.str).id(b.f.str)
        case "hr": Rectangle().fill(p.line).frame(height: 1).padding(.vertical, 5)
        default: EmptyView()
        }
    }
}

/// As wide as it is, up to `width`, and as tall as its lines then are: a frame's `maxWidth` in a list that scrolls
/// sideways is given the height of one line.
private struct Upto: Layout {
    var width: CGFloat
    private func fit(_ v: LayoutSubview) -> CGSize { let whole = v.sizeThatFits(.unspecified); return whole.width <= width ? whole : v.sizeThatFits(.init(width: width, height: nil)) }
    func sizeThatFits(proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize { subviews.first.map(fit) ?? .zero }
    func placeSubviews(in r: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) { if let v = subviews.first { v.place(at: r.origin, proposal: .init(fit(v))) } }
}

private struct MdTable: View {
    var b: J; var size: CGFloat
    @Environment(\.found) private var found
    @Environment(\.p) private var p
    var body: some View {
        // So that two or three columns fit across the phone: past that, it scrolls.
        let right = b.right.list, widest: CGFloat = b.head.list.count < 3 ? 225 : 190
        ScrollView(.horizontal) {
            Grid(alignment: .topLeading, horizontalSpacing: 20, verticalSpacing: 0) {
                GridRow { ForEach(Array(b.head.list.enumerated()), id: \.offset) { i, c in cell(c, bold: true).padding(.vertical, 8).gridColumnAlignment(right.indices.contains(i) && right[i].bool ? .trailing : .leading) } }
                ForEach(Array(b.rows.list.enumerated()), id: \.offset) { _, r in
                    Rectangle().fill(p.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                    GridRow { ForEach(Array(r.list.enumerated()), id: \.offset) { _, c in Upto(width: widest) { cell(c) }.padding(.vertical, 8) } }
                }
            }.font(.ui(size)).padding(.horizontal, 2)
        }.scrollIndicators(.hidden).scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }
    /// Its words, then its pictures.
    @ViewBuilder private func cell(_ c: J, bold: Bool = false) -> some View {
        let pictures = c.list.filter { $0.p.exists }
        if pictures.isEmpty { Text(runs(c, p, size, bold: bold).marking(found, p)) } else {
            let words = J(c.list.filter { !$0.p.exists }.map { $0.v ?? [:] })
            VStack(alignment: .leading, spacing: 6) {
                if words.list.contains(where: { !$0.t.str.trimmingCharacters(in: .whitespaces).isEmpty }) { Text(runs(words, p, size, bold: bold).marking(found, p)) }
                ForEach(Array(pictures.enumerated()), id: \.offset) { _, x in FilePicture(path: x.p.str, alt: x.t.str, small: true).id(x.p.str) }
            }
        }
    }
}

/// Code in a box. `lang` is what it's called; `syntax` what it's written in, when that isn't it. `open`: still being written.
struct CodeWell: View {
    var lang: String; var code: String; var tones: [Int]?; var bad = false; var plain = false; var wraps = false; var syntax: String?; var open = false
    @Environment(\.p) private var p
    @Environment(\.found) private var found
    @State private var copied = false
    @State private var whole = false
    var body: some View {
        let shown = plain || tones != nil ? code : code.replacingOccurrences(of: "\t", with: "  ")
        let lines = shown.components(separatedBy: "\n"), cut = lines.count > 60 && !whole
        Card(radius: 14) {
            VStack(spacing: 0) {
                HStack { Text(lang.isEmpty ? "Code" : lang).font(.ui(13)).foregroundStyle(p.fg3); Spacer()
                    Button { UIPasteboard.general.string = code; copied = true; Task { try? await Task.sleep(for: .seconds(1.4)); copied = false } } label: { Image(systemName: copied ? "checkmark" : "square.on.square").font(.system(size: 13)).foregroundStyle(p.fg3).contentTransition(.symbolEffect(.replace)).frame(width: 44, height: 34) }.buttonStyle(.plain).accessibilityLabel("Copy")
                }.padding(.leading, 14)
                VStack(alignment: .leading, spacing: 0) {
                    Coloured(code: written(lines), lang: plain || tones != nil ? "" : syntax ?? lang) { runs in
                        let all = VStack(alignment: .leading, spacing: 5) { ForEach(Array((cut ? Array(lines.prefix(60)) : lines).enumerated()), id: \.offset) { i, l in line(l.isEmpty ? " " : l, i, runs.flatMap { $0.indices.contains(i) ? $0[i] : nil }) } }
                            .frame(minWidth: 0, alignment: .leading).padding(.horizontal, 14).padding(.vertical, 12)
                        // On a page it's there to be read or compared (a server's key): all of it shows.
                        if wraps { all } else { ScrollView(.horizontal, showsIndicators: false) { all }.scrollBounceBehavior(.basedOnSize, axes: .horizontal) }
                    }
                    if cut { Button("All \(lines.count) lines") { whole = true }.buttonStyle(.plain).font(.ui(14, .medium)).foregroundStyle(p.fg2).padding(.horizontal, 14).padding(.bottom, 12) }
                }.frame(maxWidth: .infinity, alignment: .leading).background(p.well)
            }
        }
    }
    /// What's coloured of it: while it's being written, the lines that are finished, a few at a time once it's long.
    private func written(_ lines: [String]) -> String {
        guard open else { return lines.joined(separator: "\n") }
        let n = lines.count - 1
        return lines.prefix(n < 60 ? n : n / 20 * 20).joined(separator: "\n")
    }
    private func line(_ l: String, _ i: Int, _ runs: [Int]?) -> some View {
        Group {
            if plain || tones != nil { let t = tones.flatMap { $0.indices.contains(i) ? $0[i] : 0 } ?? 0; Text(l).font(.code(13)).foregroundStyle(t == 1 || (bad && tones == nil) ? p.danger : t == 2 ? p.ok : p.fg2) }
            else { Text(paint(l, runs, p, 13).marking(found, p)) }
        }.fixedSize(horizontal: !wraps, vertical: wraps)
    }
}

/// A picture over everything, to look at closely.
@MainActor @Observable final class Viewer {
    static let shared = Viewer()
    /// None yet for one that's still on its way.
    var images: [UIImage?] = []; var at = 0
    /// What's here is small: all of each is on its way, held up by the connection, or didn't come.
    private(set) var standing: Standing?
    /// Those of which all came and can't be drawn: what's here of one is small, or nothing.
    private var spoiled: Set<Int> = []
    /// How the one looked at stands.
    var now: Standing? { standing ?? (spoiled.contains(at) ? .failed(why(LinkError(message: "", code: "not_image"))) : nil) }
    typealias Whole = @MainActor (_ waits: (Bool) -> Void) async throws -> [UIImage?]
    @ObservationIgnored private var whole: Whole?
    @ObservationIgnored private var fetching: Task<Void, Never>?
    @ObservationIgnored private weak var screen: UIViewController?
    static func show(_ i: UIImage) { show([i]) }
    /// Opens at once with what's here. `whole`: brings all of each, which take their places as they come.
    static func show(_ i: [UIImage?], at n: Int = 0, whole: Whole? = nil) {
        guard shared.screen == nil else { return }
        shared.images = i; shared.at = n; shared.whole = whole; shared.standing = nil; shared.spoiled = []
        if whole != nil { shared.fetch() }
        let c = UIHostingController(rootView: ViewerScreen().environment(\.p, Store.shared.theme.palette(.dark)))
        c.modalPresentationStyle = .overFullScreen; c.overrideUserInterfaceStyle = .dark; c.view.backgroundColor = .clear
        shared.screen = c; present(c)
    }
    func fetch() {
        guard let whole else { return }
        fetching?.cancel(); standing = .loading
        fetching = Task { [weak self] in
            do {
                let all = try await whole { [weak self] in if !Task.isCancelled { self?.standing = $0 ? .waiting : .loading } }
                guard let self, !Task.isCancelled else { return }
                // One whose whole can't be drawn stays as it was.
                images = all.enumerated().map { $1 ?? (self.images.indices.contains($0) ? self.images[$0] : nil) }; at = min(at, all.count - 1); spoiled = Set(all.indices.filter { all[$0] == nil }); standing = nil
            } catch { if !Task.isCancelled { self?.standing = .failed(why(error)) } }
        }
    }
    func close() { fetching?.cancel(); fetching = nil; whole = nil; screen?.dismiss(animated: true) { self.images = []; self.standing = nil } }
}
struct ViewerScreen: View {
    @Bindable var v = Viewer.shared
    /// How far it's been pulled down to put it away.
    @State private var pull: CGFloat = 0
    var body: some View {
        TabView(selection: $v.at) { ForEach(Array(v.images.enumerated()), id: \.offset) { i, im in Zoom(image: im, pulled: { pull = $0 }, done: { if $0 { v.close() } else { withAnimation(.smooth(duration: 0.25)) { pull = 0 } } }).ignoresSafeArea().tag(i) } }
            .tabViewStyle(.page(indexDisplayMode: v.images.count > 1 ? .automatic : .never)).ignoresSafeArea()
            .offset(y: pull).scaleEffect(1 - min(pull, 400) / 2400)
            .background { Color.black.opacity(1 - Double(min(pull, 400)) / 600).ignoresSafeArea() }
            .overlay(alignment: .top) {
                HStack { button("xmark", "Close") { v.close() }; Spacer(); button("square.and.arrow.up", "Share") { if v.images.indices.contains(v.at), let i = v.images[v.at] { share([i]) } }.disabled(v.now != nil).opacity(v.now != nil ? 0.4 : 1) }.padding(.horizontal, 16).padding(.top, 8).opacity(pull > 0 ? 0 : 1).animation(.smooth(duration: 0.2), value: pull > 0)
            }
            .overlay(alignment: .bottom) { if let s = v.now { standing(s).padding(.bottom, v.images.count > 1 ? 44 : 14).opacity(pull > 0 ? 0 : 1) } }
            .environment(\.colorScheme, .dark)
    }
    @ViewBuilder private func standing(_ s: Standing) -> some View {
        switch s {
        case .loading: Late { Waiting(text: "Loading full size", size: 14) }
        case .waiting: Text("Waiting for connection").font(.ui(14)).foregroundStyle(.white.opacity(0.6))
        case .failed(let why) where why == Standing.changed: Text(why).font(.ui(14)).foregroundStyle(.white.opacity(0.6))
        case .failed(let why): Button { v.fetch() } label: { Text("\(why). Tap to retry").font(.ui(14)).foregroundStyle(.white.opacity(0.8)).padding(.horizontal, 16).frame(height: 44).contentShape(.rect) }.buttonStyle(.plain)
        }
    }
    /// All of its round is the button, not only what's drawn in it.
    private func button(_ i: String, _ l: String, _ f: @escaping () -> Void) -> some View { Button(action: f) { Image(systemName: i).font(.system(size: 16, weight: .semibold)).frame(width: 48, height: 48).contentShape(.circle) }.buttonStyle(.plain).pane().accessibilityLabel(l) }
}
/// Over whatever's up, a sheet too. A SwiftUI cover on the root doesn't come while a sheet is.
@MainActor func present(_ c: UIViewController) {
    var top = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
    while let up = top?.presentedViewController { if up.isBeingDismissed { return DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { present(c) } }; top = up }
    c.popoverPresentationController?.sourceView = top?.view
    top?.present(c, animated: true)
}
@MainActor func share(_ items: [Any]) { present(UIActivityViewController(activityItems: items, applicationActivities: nil)) }
private struct Zoom: UIViewRepresentable {
    let image: UIImage?
    /// Pulled down by so much; and let go of, far enough to put it away or not.
    var pulled: (CGFloat) -> Void, done: (Bool) -> Void
    func makeCoordinator() -> C { C() }
    func makeUIView(context: Context) -> UIScrollView {
        let s = UIScrollView(), v = UIImageView(image: image)
        v.contentMode = .scaleAspectFit; v.frame = s.bounds; v.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        s.addSubview(v); s.delegate = context.coordinator; s.maximumZoomScale = 6; s.showsVerticalScrollIndicator = false; s.showsHorizontalScrollIndicator = false; s.contentInsetAdjustmentBehavior = .never
        context.coordinator.v = v
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(C.twice(_:))); tap.numberOfTapsRequired = 2; s.addGestureRecognizer(tap)
        let down = UIPanGestureRecognizer(target: context.coordinator, action: #selector(C.down(_:))); down.maximumNumberOfTouches = 1; down.delegate = context.coordinator; s.addGestureRecognizer(down)
        return s
    }
    func updateUIView(_: UIScrollView, context: Context) { if context.coordinator.v?.image !== image { context.coordinator.v?.image = image }; context.coordinator.pulled = pulled; context.coordinator.done = done }
    final class C: NSObject, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        weak var v: UIImageView?
        var pulled: (CGFloat) -> Void = { _ in }, done: (Bool) -> Void = { _ in }
        /// Down, and not while it's looked at closely: then a finger moves the picture.
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let g = g as? UIPanGestureRecognizer, let s = g.view as? UIScrollView else { return true }
            let d = g.velocity(in: nil); return s.zoomScale <= 1.01 && d.y > abs(d.x) * 1.2
        }
        @objc func down(_ g: UIPanGestureRecognizer) {
            // In the window's space: the picture itself moves with the finger.
            let y = max(0, g.translation(in: nil).y)
            switch g.state {
            case .began, .changed: pulled(y)
            case .ended: done(y > 110 || g.velocity(in: nil).y > 900)
            case .cancelled, .failed: done(false)
            default: break
            }
        }
        func viewForZooming(in _: UIScrollView) -> UIView? { v }
        @objc func twice(_ g: UITapGestureRecognizer) { guard let s = g.view as? UIScrollView else { return }; if s.zoomScale > 1 { s.setZoomScale(1, animated: true) } else { let p = g.location(in: v); s.zoom(to: .init(x: p.x - 60, y: p.y - 100, width: 120, height: 200), animated: true) } }
    }
}
