import SwiftUI

enum SceneKind: Int { case none = 0, rain, fireflies, orbit, bloom, komorebi }

/// Every colour on screen. Cavvy's own two palettes are gui/src/styles/tokens.css; a scene's is derived from the
/// three colours its theme gives (src/themes/builtin), as the desktop does.
struct Palette: Equatable {
    var dark: Bool
    var ground, card, cardStroke, bubble, well, fill, ink, inkFg: Color
    var fg, fg2, fg3, fg4, line, lineStrong: Color
    var accent, accentText, accentSoft: Color
    var ok, warn, warnLine, danger, working, steer: Color
    var addBg, addFg, delBg, delFg: Color
    var kw, str, fn, com, typ: Color
    var scene: SceneKind = .none

    static let dark = Palette(
        dark: true, ground: .init(hex: 0x141312), card: .init(hex: 0x211F1E), cardStroke: .init(hex: 0x312E2C), bubble: .init(hex: 0x2A2826), well: .init(hex: 0x1A1918), fill: .init(hex: 0x2C2A28), ink: .init(hex: 0xEDEBE7), inkFg: .init(hex: 0x181716),
        fg: .init(hex: 0xEDEBE7), fg2: .init(hex: 0xB5B0A8), fg3: .init(hex: 0x8D8881), fg4: .init(hex: 0x5F5B55), line: .init(hex: 0x2B2927), lineStrong: .init(hex: 0x3D3A37),
        accent: .init(hex: 0x7B95FF), accentText: .init(hex: 0xA6B7FF), accentSoft: .init(hex: 0x212945),
        ok: .init(hex: 0x52C48C), warn: .init(hex: 0xF0B04A), warnLine: .init(hex: 0x574219), danger: .init(hex: 0xFF7B69), working: .init(hex: 0xA6B7FF), steer: .init(hex: 0xA78BFA),
        addBg: .init(hex: 0x172B20), addFg: .init(hex: 0x6FD3A0), delBg: .init(hex: 0x33191A), delFg: .init(hex: 0xFF9384),
        kw: .init(hex: 0xE391D8), str: .init(hex: 0x84D6A7), fn: .init(hex: 0x94A9FF), com: .init(hex: 0x8A857D), typ: .init(hex: 0x68CCD6))

    static let light = Palette(
        dark: false, ground: .init(hex: 0xFAF8F5), card: .init(hex: 0xFFFFFF), cardStroke: .init(hex: 0xE7E3DC), bubble: .init(hex: 0xEDE9E2), well: .init(hex: 0xF7F5F1), fill: .init(hex: 0xEFECE6), ink: .init(hex: 0x1D1C1A), inkFg: .init(hex: 0xFDFCFA),
        fg: .init(hex: 0x1D1C1A), fg2: .init(hex: 0x56524C), fg3: .init(hex: 0x7A756C), fg4: .init(hex: 0xB0ABA2), line: .init(hex: 0xE7E3DC), lineStrong: .init(hex: 0xD3CDC3),
        accent: .init(hex: 0x2F55E8), accentText: .init(hex: 0x2444C4), accentSoft: .init(hex: 0xE9EEFF),
        ok: .init(hex: 0x1C8651), warn: .init(hex: 0xA86200), warnLine: .init(hex: 0xECD4A0), danger: .init(hex: 0xC7372A), working: .init(hex: 0x2444C4), steer: .init(hex: 0x7C4DFF),
        addBg: .init(hex: 0xE3F4E9), addFg: .init(hex: 0x17703F), delBg: .init(hex: 0xFDEAE7), delFg: .init(hex: 0xB0281C),
        kw: .init(hex: 0xA32E8C), str: .init(hex: 0x1C7A4A), fn: .init(hex: 0x2448CF), com: .init(hex: 0x857F75), typ: .init(hex: 0x0B7480))

    static func scene(_ kind: SceneKind, dark: Bool, bg: UInt32, text: UInt32, accent: UInt32) -> Palette {
        func m(_ a: UInt32, _ b: UInt32, _ t: Double) -> Color {
            func ch(_ s: UInt32) -> UInt32 { let x = Double(a >> s & 255), y = Double(b >> s & 255); return UInt32(x + (y - x) * t) << s }
            return Color(hex: ch(16) | ch(8) | ch(0))
        }
        var p = dark ? Palette.dark : .light
        p.scene = kind
        p.ground = Color(hex: bg)
        p.card = dark ? m(bg, text, 0.075) : m(bg, 0xFFFFFF, 0.8)
        p.cardStroke = m(bg, text, dark ? 0.15 : 0.12)
        p.bubble = m(bg, text, dark ? 0.13 : 0.09)
        p.well = m(bg, text, 0.035)
        p.fill = m(bg, text, dark ? 0.13 : 0.08)
        p.ink = Color(hex: text); p.inkFg = Color(hex: bg)
        p.fg = Color(hex: text); p.fg2 = m(text, bg, 0.22); p.fg3 = m(text, bg, dark ? 0.42 : 0.34); p.fg4 = m(text, bg, 0.62)
        p.line = m(bg, text, 0.11); p.lineStrong = m(bg, text, 0.2)
        p.accent = Color(hex: accent); p.accentText = dark ? m(accent, 0xFFFFFF, 0.3) : m(accent, 0, 0.15); p.accentSoft = m(bg, accent, 0.2)
        p.working = p.accentText
        return p
    }
}

struct Theme: Identifiable, Equatable {
    let id: String, name: String
    let light: Palette?, dark: Palette?
    func palette(_ scheme: ColorScheme) -> Palette { (scheme == .dark ? dark ?? light : light ?? dark)! }
    /// A theme with one look holds the phone to it.
    var forced: ColorScheme? { light == nil ? .dark : dark == nil ? .light : nil }

    static let all: [Theme] = [
        .init(id: "cavvy", name: "Cavvy", light: .light, dark: .dark),
        .init(id: "night-rain", name: "Night Rain", light: nil, dark: .scene(.rain, dark: true, bg: 0x0C101B, text: 0xE7EBF6, accent: 0x7EA6FF)),
        .init(id: "fireflies", name: "Fireflies", light: nil, dark: .scene(.fireflies, dark: true, bg: 0x0A1513, text: 0xE9EFE4, accent: 0xC3DF5C)),
        .init(id: "orbit", name: "Orbit", light: nil, dark: .scene(.orbit, dark: true, bg: 0x080A15, text: 0xECEAF7, accent: 0xA394FF)),
        .init(id: "bloom", name: "Bloom", light: .scene(.bloom, dark: false, bg: 0xF7F4F6, text: 0x211C24, accent: 0x7A4FD6), dark: .scene(.bloom, dark: true, bg: 0x0F0D16, text: 0xECE8F4, accent: 0xA98BFF)),
        .init(id: "komorebi", name: "Komorebi", light: .scene(.komorebi, dark: false, bg: 0xF5EFE5, text: 0x2A251F, accent: 0xA9542C), dark: nil),
    ]
}

private struct PaletteKey: EnvironmentKey { static let defaultValue = Palette.dark }
extension EnvironmentValues { var p: Palette { get { self[PaletteKey.self] } set { self[PaletteKey.self] = newValue } } }
