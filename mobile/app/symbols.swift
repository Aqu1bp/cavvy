// The git icons the Mac window draws (Lucide, ISC), as symbols for the phone: they scale, tint and thicken as Apple's do.
// swift mobile/app/symbols.swift
import CoreGraphics
import Foundation

/// Each on Lucide's 24 by 24 grid: circles (x, y, radius) and lines.
let icons: [String: (circles: [(CGFloat, CGFloat, CGFloat)], lines: (CGMutablePath) -> Void)] = [
    "git.branch": ([(18, 6, 3), (6, 18, 3)], { $0.move(to: .init(x: 15, y: 6)); $0.addArc(center: .init(x: 15, y: 15), radius: 9, startAngle: -.pi / 2, endAngle: .pi, clockwise: true); $0.addLine(to: .init(x: 6, y: 3)) }),
    "git.request": ([(18, 18, 3), (6, 6, 3)], { $0.line(13, 6, 16, 6); $0.addArc(center: .init(x: 16, y: 8), radius: 2, startAngle: -.pi / 2, endAngle: 0, clockwise: false); $0.addLine(to: .init(x: 18, y: 15)); $0.line(6, 9, 6, 21) }),
    "git.draft": ([(18, 18, 3), (6, 6, 3)], { $0.line(18, 6, 18, 5); $0.line(18, 11, 18, 10); $0.line(6, 9, 6, 21) }),
    "git.closed": ([(18, 18, 3), (6, 6, 3)], { $0.line(15.5, 3.5, 20.5, 8.5); $0.line(15.5, 8.5, 20.5, 3.5); $0.line(18, 11.62, 18, 15); $0.line(6, 9, 6, 21) }),
    "git.merge": ([(18, 18, 3), (6, 6, 3)], { $0.line(6, 21, 6, 9); $0.addArc(center: .init(x: 15, y: 9), radius: 9, startAngle: .pi, endAngle: .pi / 2, clockwise: true) }),
    "git.fork": ([(12, 18, 3), (6, 6, 3), (18, 6, 3)], { $0.move(to: .init(x: 18, y: 9)); $0.addLine(to: .init(x: 18, y: 11)); $0.addArc(center: .init(x: 17, y: 11), radius: 1, startAngle: 0, endAngle: .pi / 2, clockwise: false); $0.addLine(to: .init(x: 7, y: 12)); $0.addArc(center: .init(x: 7, y: 11), radius: 1, startAngle: .pi / 2, endAngle: .pi, clockwise: false); $0.addLine(to: .init(x: 6, y: 9)); $0.line(12, 12, 12, 15) }),
    "git.commit": ([(12, 12, 3)], { $0.line(3, 12, 9, 12); $0.line(15, 12, 21, 12) }),
]
extension CGMutablePath { func line(_ a: CGFloat, _ b: CGFloat, _ c: CGFloat, _ d: CGFloat) { move(to: .init(x: a, y: b)); addLine(to: .init(x: c, y: d)) } }

/// The strokes as one outline, `k` times as large, its middle on that of a capital letter.
func outline(_ name: String, stroke: CGFloat, _ k: CGFloat) -> String {
    let i = icons[name]!, all = CGMutablePath()
    i.lines(all); for (x, y, r) in i.circles { all.addEllipse(in: .init(x: x - r, y: y - r, width: 2 * r, height: 2 * r)) }
    var t = CGAffineTransform(translationX: 0, y: -35.23).scaledBy(x: k, y: k).translatedBy(x: 0, y: -12)
    let p = all.copy(strokingWithWidth: stroke, lineCap: .round, lineJoin: .round, miterLimit: 4).normalized(using: .winding).copy(using: &t)!
    var d = "", at = CGPoint.zero
    func s(_ p: CGPoint) -> String { String(format: "%.3f %.3f", p.x, p.y) }
    p.applyWithBlock { e in
        let q = e.pointee.points
        switch e.pointee.type {
        case .moveToPoint: d += "M\(s(q[0]))"; at = q[0]
        case .addLineToPoint: d += "L\(s(q[0]))"; at = q[0]
        case .addQuadCurveToPoint: let (c, z) = (q[0], q[1]); d += "C\(s(.init(x: at.x + (c.x - at.x) * 2 / 3, y: at.y + (c.y - at.y) * 2 / 3))) \(s(.init(x: z.x + (c.x - z.x) * 2 / 3, y: z.y + (c.y - z.y) * 2 / 3))) \(s(z))"; at = z
        case .addCurveToPoint: d += "C\(s(q[0])) \(s(q[1])) \(s(q[2]))"; at = q[2]
        case .closeSubpath: d += "Z"
        @unknown default: break
        }
    }
    return d
}

let out = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "Assets.xcassets")
for name in icons.keys.sorted() {
    var guides = "", shapes = ""
    for (size, k, base) in [("S", 3.6, 696.0), ("M", 4.5, 1126.0), ("L", 5.7, 1556.0)] as [(String, CGFloat, CGFloat)] {
        guides += "<line id=\"Baseline-\(size)\" x1=\"263\" x2=\"3036\" y1=\"\(base)\" y2=\"\(base)\"/><line id=\"Capline-\(size)\" x1=\"263\" x2=\"3036\" y1=\"\(base - 70.459)\" y2=\"\(base - 70.459)\"/>\n"
        for (weight, stroke, x) in [("Regular", 1.9, 1400.0), ("Semibold", 2.4, 2000.0)] as [(String, CGFloat, CGFloat)] {
            let left = x + 1.2 * k, right = x + 22.8 * k
            guides += "<line id=\"left-margin-\(weight)-\(size)\" x1=\"\(left)\" x2=\"\(left)\" y1=\"\(base - 95)\" y2=\"\(base + 25)\"/><line id=\"right-margin-\(weight)-\(size)\" x1=\"\(right)\" x2=\"\(right)\" y1=\"\(base - 95)\" y2=\"\(base + 25)\"/>\n"
            shapes += "<g id=\"\(weight)-\(size)\" transform=\"matrix(1 0 0 1 \(x) \(base))\"><path d=\"\(outline(name, stroke: stroke, k))\"/></g>\n"
        }
    }
    let svg = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<svg version=\"1.1\" xmlns=\"http://www.w3.org/2000/svg\" width=\"3300\" height=\"2200\">\n<g id=\"Notes\"><rect width=\"3300\" height=\"2200\" fill=\"white\"/><text id=\"template-version\" x=\"3036\" y=\"1933\">Template v.2.0</text></g>\n<g id=\"Guides\" stroke=\"#27AAE1\">\n\(guides)</g>\n<g id=\"Symbols\">\n\(shapes)</g>\n</svg>\n"
    let at = out.appending(path: "\(name).symbolset")
    try FileManager.default.createDirectory(at: at, withIntermediateDirectories: true)
    try svg.write(to: at.appending(path: "\(name).svg"), atomically: true, encoding: .utf8)
    try "{ \"info\": { \"author\": \"xcode\", \"version\": 1 }, \"symbols\": [{ \"filename\": \"\(name).svg\", \"idiom\": \"universal\" }] }\n".write(to: at.appending(path: "Contents.json"), atomically: true, encoding: .utf8)
}
