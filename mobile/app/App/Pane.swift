import SwiftUI
import UIKit

/// Glass under something that floats: a capsule, or with corners of `radius`. It's UIKit's: SwiftUI's own stops the app
/// on an iPhone now and then, inside iOS 27.2, when a sheet that was swiped away is followed by a step back.
private struct Pane: UIViewRepresentable {
    var radius: CGFloat?, tint: Color?
    func makeUIView(context _: Context) -> UIVisualEffectView {
        let v = UIVisualEffectView(effect: effect)
        v.cornerConfiguration = radius.map { .corners(radius: .fixed($0)) } ?? .capsule()
        return v
    }
    func updateUIView(_ v: UIVisualEffectView, context: Context) { if context.coordinator.tint != tint { context.coordinator.tint = tint; v.effect = effect } }
    final class Kept { var tint: Color?; init(_ t: Color?) { tint = t } }
    func makeCoordinator() -> Kept { Kept(tint) }
    private var effect: UIGlassEffect { let e = UIGlassEffect(style: .regular); e.tintColor = tint.map { UIColor($0) }; return e }
}
extension View {
    /// `when`: whether it's there now.
    func pane(_ radius: CGFloat? = nil, tint: Color? = nil, when: Bool = true) -> some View { background { if when { Pane(radius: radius, tint: tint).allowsHitTesting(false) } } }
}
