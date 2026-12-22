import SwiftUI

/// What the model said, as the core read its Markdown (mobile/core/src/md.ts).
struct Prose: View, Equatable {
    var md: J; var size: CGFloat = 16.5
    @Environment(\.p) private var p
    nonisolated static func == (a: Prose, b: Prose) -> Bool { a.md == b.md && a.size == b.size }
    var body: some View {
        VStack(alignment: .leading, spacing: 11) { ForEach(Array(md.list.enumerated()), id: \.offset) { _, b in MdBlock(b: b, size: size).equatable() } }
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
        case "code": CodeWell(lang: b.lang.str, code: b.text.str)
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
        case "img": FilePicture(path: b.f.str, alt: b.alt.str)
        case "hr": Rectangle().fill(p.line).frame(height: 1).padding(.vertical, 5)
        default: EmptyView()
        }
    }
}

private struct MdTable: View {
    var b: J; var size: CGFloat
    @Environment(\.found) private var found
    @Environment(\.p) private var p
    var body: some View {
        let right = b.right.list
        ScrollView(.horizontal) {
            Grid(alignment: .topLeading, horizontalSpacing: 20, verticalSpacing: 0) {
                GridRow { ForEach(Array(b.head.list.enumerated()), id: \.offset) { i, c in Text(runs(c, p, size, bold: true).marking(found, p)).padding(.vertical, 8).gridColumnAlignment(right.indices.contains(i) && right[i].bool ? .trailing : .leading) } }
                ForEach(Array(b.rows.list.enumerated()), id: \.offset) { _, r in
                    Rectangle().fill(p.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                    GridRow { ForEach(Array(r.list.enumerated()), id: \.offset) { _, c in Text(runs(c, p, size).marking(found, p)).frame(maxWidth: 260, alignment: .leading).fixedSize(horizontal: false, vertical: true).padding(.vertical, 8) } }
                }
            }.font(.ui(size)).padding(.horizontal, 2)
        }.scrollIndicators(.hidden).scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }
}

/// A picture in the project, shown where it's written.
struct FilePicture: View {
    @Environment(\.session) private var session
    @Environment(\.p) private var p
    var path: String; var alt: String
    @State private var im: UIImage?
    var body: some View {
        Group {
            if let im { Image(uiImage: im).resizable().scaledToFit().frame(maxHeight: 320, alignment: .leading).clipShape(.rect(cornerRadius: 12, style: .continuous)).onTapGesture { Viewer.show(im) } }
            else if !alt.isEmpty { Text(alt).font(.ui(14)).foregroundStyle(p.fg3) }
        }.task { if im == nil { im = picture(await Store.shared.run("fileImage", ["session": session, "path": path])) } }.accessibilityLabel(alt)
    }
}
func picture(_ r: J) -> UIImage? { Data(base64Encoded: r.data.str).flatMap(UIImage.init(data:)) }
extension EnvironmentValues { @Entry var session = "" }

/// A small highlighter. Kept, as a list redraws its lines while it scrolls.
@MainActor private let painted: NSCache<NSString, Painted> = { let c = NSCache<NSString, Painted>(); c.countLimit = 6000; return c }()
private final class Painted { let a: AttributedString; init(_ a: AttributedString) { self.a = a } }
@MainActor func paint(_ line: String, _ p: Palette, _ size: CGFloat) -> AttributedString {
    if line.count > 600 { var a = AttributedString(line); a.font = .code(size); a.foregroundColor = p.fg; return a }
    let key = "\(p.scene.rawValue)\(p.dark)\(size)\(line)" as NSString
    if let a = painted.object(forKey: key) { return a.a }
    let a = highlight(line, p, size); painted.setObject(.init(a), forKey: key); return a
}
private let kw = try! NSRegularExpression(pattern: #"\b(?:import|from|export|const|let|var|return|if|else|for|while|in|of|switch|case|break|continue|default|async|await|function|func|fn|def|class|struct|enum|impl|extension|protocol|implements|extends|new|interface|type|public|private|static|final|self|this|super|try|catch|throw|throws|guard|defer|where|select|order|by|limit|desc|alter|table|add|column|create|index|using|pub|use|mut|match|package|nil|null|undefined|true|false|None|True|False|do|then|fi|done|echo|lambda|with|as|and|or|not|is|pass|raise|yield)\b"#)
private let typ = try! NSRegularExpression(pattern: #"\b[A-Z][A-Za-z0-9]+\b"#), fnc = try! NSRegularExpression(pattern: #"\b[a-z_][A-Za-z0-9_]*(?=\()"#)
private let str = try! NSRegularExpression(pattern: #""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`"#), com = try! NSRegularExpression(pattern: #"(?:(?<![:"'])//|--\s|^\s*#\s|(?<=\s)#\s).*$|/\*.*?\*/"#)
private func highlight(_ line: String, _ p: Palette, _ size: CGFloat) -> AttributedString {
    let n = NSMutableAttributedString(string: line), all = NSRange(location: 0, length: n.length)
    func mark(_ r: NSRegularExpression, _ c: Color) { for m in r.matches(in: line, range: all) { n.addAttribute(.foregroundColor, value: UIColor(c), range: m.range) } }
    n.addAttribute(.foregroundColor, value: UIColor(p.fg), range: all)
    mark(kw, p.kw); mark(typ, p.typ); mark(fnc, p.fn); mark(str, p.str); mark(com, p.com)
    var a = (try? AttributedString(n, including: \.uiKit)) ?? AttributedString(line)
    // SwiftUI's own colours: what Text draws.
    for r in a.runs { if let c = r.uiKit.foregroundColor { a[r.range].swiftUI.foregroundColor = Color(uiColor: c); a[r.range].uiKit.foregroundColor = nil } }
    a.font = .code(size)
    return a
}

struct CodeWell: View {
    var lang: String; var code: String; var tones: [Int]?; var bad = false; var plain = false
    @Environment(\.p) private var p
    @State private var copied = false
    @State private var whole = false
    var body: some View {
        let lines = code.components(separatedBy: "\n"), cut = lines.count > 60 && !whole
        Card(radius: 14) {
            VStack(spacing: 0) {
                HStack { Text(lang.isEmpty ? "Code" : lang.uppercased() == "SQL" ? "SQL" : lang).font(.ui(13)).foregroundStyle(p.fg3); Spacer()
                    Button { UIPasteboard.general.string = code; copied = true; Task { try? await Task.sleep(for: .seconds(1.4)); copied = false } } label: { Image(systemName: copied ? "checkmark" : "square.on.square").font(.system(size: 13)).foregroundStyle(p.fg3).contentTransition(.symbolEffect(.replace)).frame(width: 44, height: 34) }.buttonStyle(.plain).accessibilityLabel("Copy")
                }.padding(.leading, 14)
                VStack(alignment: .leading, spacing: 0) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        VStack(alignment: .leading, spacing: 5) { ForEach(Array((cut ? Array(lines.prefix(60)) : lines).enumerated()), id: \.offset) { i, l in line(l.isEmpty ? " " : l, i) } }
                            .frame(minWidth: 0, alignment: .leading).padding(.horizontal, 14).padding(.vertical, 12)
                    }.scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                    if cut { Button("All \(lines.count) lines") { whole = true }.buttonStyle(.plain).font(.ui(14, .medium)).foregroundStyle(p.fg2).padding(.horizontal, 14).padding(.bottom, 12) }
                }.frame(maxWidth: .infinity, alignment: .leading).background(p.well)
            }
        }
    }
    private func line(_ l: String, _ i: Int) -> some View {
        Group {
            if plain || tones != nil { let t = tones.flatMap { $0.indices.contains(i) ? $0[i] : 0 } ?? 0; Text(l).font(.code(13)).foregroundStyle(t == 1 || (bad && tones == nil) ? p.danger : t == 2 ? p.ok : p.fg2) }
            else { Text(paint(l, p, 13)) }
        }.fixedSize(horizontal: true, vertical: false)
    }
}

/// A picture over everything, to look at closely.
@MainActor @Observable final class Viewer {
    static let shared = Viewer()
    var images: [UIImage] = []; var at = 0
    static func show(_ i: UIImage) { shared.images = [i]; shared.at = 0 }
    static func show(_ i: [UIImage], at n: Int = 0) { shared.images = i; shared.at = n }
}
struct ViewerScreen: View {
    @Bindable var v = Viewer.shared
    var body: some View {
        TabView(selection: $v.at) { ForEach(Array(v.images.enumerated()), id: \.offset) { i, im in Zoom(image: im).ignoresSafeArea().tag(i) } }
            .tabViewStyle(.page(indexDisplayMode: v.images.count > 1 ? .automatic : .never)).background(.black).ignoresSafeArea()
            .overlay(alignment: .topLeading) { Button { v.images = [] } label: { Image(systemName: "xmark").font(.system(size: 16, weight: .semibold)).frame(width: 44, height: 44) }.buttonStyle(.plain).glassEffect(.regular.interactive(), in: .circle).padding(16).accessibilityLabel("Close") }
            .overlay(alignment: .topTrailing) { if v.images.indices.contains(v.at) { ShareLink(item: Image(uiImage: v.images[v.at]), preview: .init("Image", image: Image(uiImage: v.images[v.at]))) { Image(systemName: "square.and.arrow.up").font(.system(size: 16, weight: .semibold)).frame(width: 44, height: 44) }.buttonStyle(.plain).glassEffect(.regular.interactive(), in: .circle).padding(16) } }
            .environment(\.colorScheme, .dark)
    }
}
private struct Zoom: UIViewRepresentable {
    let image: UIImage
    func makeCoordinator() -> C { C() }
    func makeUIView(context: Context) -> UIScrollView {
        let s = UIScrollView(), v = UIImageView(image: image)
        v.contentMode = .scaleAspectFit; v.frame = s.bounds; v.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        s.addSubview(v); s.delegate = context.coordinator; s.maximumZoomScale = 6; s.showsVerticalScrollIndicator = false; s.showsHorizontalScrollIndicator = false; s.contentInsetAdjustmentBehavior = .never
        context.coordinator.v = v
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(C.twice(_:))); tap.numberOfTapsRequired = 2; s.addGestureRecognizer(tap)
        return s
    }
    func updateUIView(_: UIScrollView, context _: Context) {}
    final class C: NSObject, UIScrollViewDelegate {
        weak var v: UIImageView?
        func viewForZooming(in _: UIScrollView) -> UIView? { v }
        @objc func twice(_ g: UITapGestureRecognizer) { guard let s = g.view as? UIScrollView else { return }; if s.zoomScale > 1 { s.setZoomScale(1, animated: true) } else { let p = g.location(in: v); s.zoom(to: .init(x: p.x - 60, y: p.y - 100, width: 120, height: 200), animated: true) } }
    }
}
