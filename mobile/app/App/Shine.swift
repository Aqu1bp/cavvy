import SwiftUI

/// Something under way: a light crosses it, then rests, as in the Mac's window. No dots, no spinners.
struct Shine: ViewModifier {
    var on = true
    @Environment(\.accessibilityReduceMotion) private var calm
    func body(content: Content) -> some View {
        // Always the same view, lit or not, so what's inside keeps its place and its own motion.
        content.opacity(on && !calm ? 0.5 : 1).overlay { if on, !calm { content.mask { Band() }.allowsHitTesting(false).accessibilityHidden(true) } }
    }
}
extension View { func shine(_ on: Bool = true) -> some View { modifier(Shine(on: on)) } }

/// The light: a soft window that slides across. The system moves it, so it costs the app nothing.
private struct Band: UIViewRepresentable {
    final class Strip: UIView {
        private let light = CAGradientLayer()
        override init(frame: CGRect) {
            super.init(frame: frame)
            clipsToBounds = true; isUserInteractionEnabled = false
            light.colors = [UIColor.clear, .black, .black, .clear].map(\.cgColor); light.locations = [0, 0.4, 0.6, 1]
            light.startPoint = .init(x: 0, y: 0.5); light.endPoint = .init(x: 1, y: 0.5)
            layer.addSublayer(light)
        }
        required init?(coder: NSCoder) { nil }
        override func layoutSubviews() {
            super.layoutSubviews()
            let w = bounds.width
            guard w > 0, light.bounds.size != bounds.size || light.animation(forKey: "cross") == nil else { return }
            CATransaction.begin(); CATransaction.setDisableActions(true)
            light.bounds = bounds; light.position = .init(x: -w, y: bounds.midY)
            CATransaction.commit()
            let a = CABasicAnimation(keyPath: "position.x")
            a.fromValue = -w / 2; a.toValue = w * 1.5; a.duration = 1.8; a.repeatCount = .infinity; a.isRemovedOnCompletion = false
            // All of them in step, wherever and whenever they came up.
            a.timeOffset = CACurrentMediaTime().truncatingRemainder(dividingBy: 1.8)
            light.add(a, forKey: "cross")
        }
        override func didMoveToWindow() { super.didMoveToWindow(); setNeedsLayout() }
    }
    func makeUIView(context _: Context) -> Strip { Strip() }
    func updateUIView(_: Strip, context _: Context) {}
}

/// A wait with nothing to show yet: said, in the light.
struct Waiting: View {
    var text = "Loading"; var size: CGFloat = 15
    @Environment(\.p) private var p
    var body: some View { Text(text).font(.ui(size)).foregroundStyle(p.fg2).lineLimit(1).fixedSize().shine() }
}
