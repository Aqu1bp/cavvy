import SwiftUI

extension Color {
    init(hex: UInt32, _ a: Double = 1) {
        self.init(.sRGB, red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255, opacity: a)
    }
}

extension Font {
    enum Face: String { case regular = "Regular", medium = "Medium", semibold = "SemiBold" }
    /// Geist, scaled with the person's text size.
    static func ui(_ size: CGFloat, _ face: Face = .regular) -> Font { .custom("Geist-\(face.rawValue)", size: size, relativeTo: .body) }
    static func code(_ size: CGFloat, _ face: Face = .regular) -> Font { .custom("GeistMono-\(face == .regular ? "Regular" : "Medium")", size: size, relativeTo: .body) }
}

/// Cavvy's mark: a c with a dot on its top end (design/logo).
struct Mark: View {
    var size: CGFloat = 20
    var c: Color
    var dot: Color
    var body: some View {
        Canvas { g, s in
            let k = s.width / 40
            var arc = Path()
            arc.addArc(center: .init(x: 18.4 * k, y: 20 * k), radius: 14.4 * k, startAngle: .degrees(-48.2), endAngle: .degrees(48.2), clockwise: true)
            g.stroke(arc, with: .color(c), style: .init(lineWidth: 6.2 * k, lineCap: .round))
            let e = CGPoint(x: (18.4 + 14.4 * cos(-48.2 * .pi / 180)) * k, y: (20 + 14.4 * sin(-48.2 * .pi / 180)) * k)
            g.fill(Path(ellipseIn: .init(x: e.x - 5.6 * k, y: e.y - 5.6 * k, width: 11.2 * k, height: 11.2 * k)), with: .color(dot))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
