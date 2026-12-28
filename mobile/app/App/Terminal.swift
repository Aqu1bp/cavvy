import SwiftTerm
import SwiftUI

/// The emulators on screen, by tab: what a shell prints is drawn, and said to be drawn.
@MainActor enum Terminals {
    fileprivate static var screens: [String: Screen] = [:]
    static func feed(_ tab: String, _ v: J) {
        guard let s = screens[tab] else { return }
        if v["reset"].bool { s.resetToInitialState() }
        if v.replay.bool { s.replaying += 1 }
        s.feed(text: v.data.str)
        if v.replay.bool { DispatchQueue.main.async { s.replaying -= 1 } }
        Store.shared.tell("term.drew", ["tab": tab, "n": v.n.int ?? 0, "epoch": v.epoch.int ?? 0])
    }

    final class Screen: TerminalView, TerminalViewDelegate {
        let tab: String
        var replaying = 0
        /// Ctrl, held for the next key.
        var held: (() -> Void)?
        private var told = CGSize.zero
        /// The window's terminal's own (xterm.js).
        private static let ansi: [SwiftTerm.Color] = [0x2E3436, 0xCC0000, 0x4E9A06, 0xC4A000, 0x3465A4, 0x75507B, 0x06989A, 0xD3D7CF, 0x555753, 0xEF2929, 0x8AE234, 0xFCE94F, 0x729FCF, 0xAD7FA8, 0x34E2E2, 0xEEEEEC].map { (c: UInt32) in .init(red8: UInt16(c >> 16 & 255), green8: UInt16(c >> 8 & 255), blue8: UInt16(c & 255)) }
        init(tab: String) {
            self.tab = tab
            super.init(frame: .init(x: 0, y: 0, width: 390, height: 500), font: UIFont(name: "GeistMono-Regular", size: 13) ?? .monospacedSystemFont(ofSize: 13, weight: .regular))
            terminalDelegate = self
            inputAccessoryView = nil
            optionAsMetaKey = true
            contentInsetAdjustmentBehavior = .never
            installColors(Self.ansi)
            // SwiftUI can mount the new emulator before dismantling the old one.
            if Terminals.screens[tab] != nil { Store.shared.tell("term.hidden", ["tab": tab]) }
            Terminals.screens[tab] = self
        }
        required init?(coder _: NSCoder) { nil }
        private func input(_ s: String) { guard Terminals.screens[tab] === self else { return }; Store.shared.tell("term.input", ["tab": tab, "data": s, "replaying": replaying > 0]) }
        func sizeChanged(source _: TerminalView, newCols: Int, newRows: Int) {
            guard Terminals.screens[tab] === self, window != nil, newCols > 1, newRows > 1 else { return }
            let s = CGSize(width: newCols, height: newRows)
            if s != told { told = s; Store.shared.tell("term.size", ["tab": tab, "cols": newCols, "rows": newRows]) }
        }
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { DispatchQueue.main.async { [self] in let t = terminalStateSnapshot().dimensions; sizeChanged(source: self, newCols: t.cols, newRows: t.rows) } }
        }
        func send(source _: TerminalView, data: ArraySlice<UInt8>) { input(String(decoding: data, as: UTF8.self)); held?() }
        func setTerminalTitle(source _: TerminalView, title _: String) {}
        func hostCurrentDirectoryUpdate(source _: TerminalView, directory _: String?) {}
        func scrolled(source _: TerminalView, position _: Double) {}
        func requestOpenLink(source _: TerminalView, request r: TerminalLinkRequest) { if let u = URL(string: r.link), u.scheme == "http" || u.scheme == "https" { Store.shared.act("term.link", ["tab": tab, "url": r.link]) } }
        func bell(source _: TerminalView) { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        func clipboardCopy(source _: TerminalView, content: Data) { UIPasteboard.general.string = String(decoding: content, as: UTF8.self) }
        func clipboardRead(source _: TerminalView) -> Data? { nil }
        func iTermContent(source _: TerminalView, content _: ArraySlice<UInt8>) {}
        func rangeChanged(source _: TerminalView, startY _: Int, endY _: Int) {}
        func gone() {
            if Terminals.screens[tab] === self {
                Terminals.screens[tab] = nil
                Store.shared.tell("term.hidden", ["tab": tab])
            }
            updateUiClosed()
        }
    }
}

private struct Shell: UIViewRepresentable {
    let tab: String; let fg: UIColor; let sel: UIColor
    var made: (Terminals.Screen) -> Void
    func makeUIView(context _: Context) -> Terminals.Screen {
        let v = Terminals.Screen(tab: tab)
        v.backgroundColor = .clear; v.isOpaque = false
        paint(v)
        DispatchQueue.main.async { if Terminals.screens[tab] === v { made(v); _ = v.becomeFirstResponder() } }
        return v
    }
    func updateUIView(_ v: Terminals.Screen, context _: Context) { paint(v) }
    private func paint(_ v: Terminals.Screen) {
        if v.nativeForegroundColor != fg { v.nativeForegroundColor = fg; v.nativeBackgroundColor = .clear; v.caretColor = fg; v.selectedTextBackgroundColor = sel; v.selectedTextForegroundColor = fg }
    }
    static func dismantleUIView(_ v: Terminals.Screen, coordinator _: ()) { v.gone() }
}

/// A machine's shells for one folder, a tab each.
struct TerminalScreen: View {
    let at: [String: Any]
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var tab: String?
    @State private var screen: Terminals.Screen?
    @State private var ctrl = false
    @State private var began = false
    private var place: [String: Any] { at.filter { $0.key != "tab" } }
    var body: some View {
        Watch(name: "terminals", params: place) { v in
            let tabs = v.tabs.list, now = tabs.first { $0.id.str == tab } ?? tabs.last
            VStack(spacing: 0) {
                if tabs.count > 1 { strip(tabs, now) }
                ZStack {
                    if let now {
                        Shell(tab: now.id.str, fg: UIColor(p.fg), sel: UIColor(p.accent.opacity(0.35))) { s in screen = s; s.held = { if ctrl { ctrl = false } } }.id(now.id.str).padding(.horizontal, 8)
                        if let e = now.ended.string { over(e) { Button(now.again.str) { store.act("term.restart", ["tab": now.id.str]) }.buttonStyle(Press(kind: .ink, height: 44, wide: false)) } }
                        else if now.away.bool { over("") { Waiting(text: "Reconnecting", size: 17) } }
                    } else if v.ready.bool { VStack(spacing: 16) { Text("No terminal open").font(.ui(17)).foregroundStyle(p.fg2); Button("New terminal") { add() }.buttonStyle(Press(kind: .quiet, wide: false)) } }
                    else { Late { Waiting() } }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
                if now != nil { keys }
            }
            .onChange(of: v.ready.bool, initial: true) { _, r in if r, !began { began = true; tab = at["tab"] as? String; if tabs.isEmpty { add() } } }
            .toolbar {
                ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(now?.label.string ?? "Terminal").font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1); if let n = v.name.string { Text(n).font(.ui(12.5)).foregroundStyle(p.fg3).lineLimit(1) } } }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("New terminal", systemImage: "plus") { add() }.disabled(v.full.bool)
                        PasteButton(payloadType: String.self) { [screen] l in Task { @MainActor in paste(l.joined(), screen) } }.disabled(now == nil)
                        if let now { Section { Button("Close terminal", systemImage: "xmark", role: .destructive) { close(now, tabs) } } }
                    } label: { Image(systemName: "ellipsis") }.accessibilityLabel("Terminal actions")
                }
            }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline)
    }
    private func add() { Task { if let id = await store.run("term.add", place).string { tab = id } } }
    private func close(_ now: J, _ tabs: [J]) {
        let i = tabs.firstIndex { $0.id.str == now.id.str } ?? 0
        store.act("term.close", ["tab": now.id.str])
        if tabs.count < 2 { nav.back() } else { tab = tabs[i == 0 ? 1 : i - 1].id.str }
    }
    /// iOS's own button hands it over: read from the pasteboard, it asks first or says nothing.
    private func paste(_ s: String, _ screen: Terminals.Screen?) { if let screen { let b = screen.terminalStateSnapshot().bracketedPasteMode; screen.send(txt: b ? "\u{1b}[200~\(s)\u{1b}[201~" : s); _ = screen.becomeFirstResponder() } }
    private func over<C: View>(_ t: String, @ViewBuilder _ c: () -> C) -> some View { VStack(spacing: 14) { if !t.isEmpty { Text(t).font(.ui(16)).foregroundStyle(p.fg2).multilineTextAlignment(.center) }; c() }.padding(26).frame(maxWidth: 300).pane(26) }
    private func strip(_ tabs: [J], _ now: J?) -> some View {
        ScrollView(.horizontal) { HStack(spacing: 4) { ForEach(tabs, id: \.id.str) { t in
            let on = t.id.str == now?.id.str
            Button { tab = t.id.str } label: { Text(t.label.str).font(.ui(14, .medium)).foregroundStyle(on ? p.fg : p.fg3).padding(.horizontal, 14).frame(height: 34).background(on ? p.fill : .clear, in: .capsule).contentShape(.capsule) }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
        } }.padding(.horizontal, 12) }.scrollIndicators(.hidden).padding(.vertical, 6)
    }
    /// What a phone's keyboard hasn't.
    private var keys: some View {
        HStack(spacing: 0) {
            ScrollView(.horizontal) { HStack(spacing: 2) {
                key("esc") { screen?.send([27]) }
                Button { ctrl.toggle(); screen?.controlModifier = ctrl } label: { Text("ctrl").font(.code(14, .medium)).foregroundStyle(ctrl ? p.inkFg : p.fg2).frame(minWidth: 46).frame(height: 38).background(ctrl ? p.ink : .clear, in: .capsule).contentShape(.rect) }.buttonStyle(.plain).accessibilityAddTraits(ctrl ? .isSelected : [])
                key("tab") { screen?.send([9]) }
                key("^C", "Stop") { screen?.send([3]) }
                key("arrow.left", "Left", icon: true) { screen?.sendKeyLeft() }
                key("arrow.up", "Up", icon: true) { screen?.sendKeyUp() }
                key("arrow.down", "Down", icon: true) { screen?.sendKeyDown() }
                key("arrow.right", "Right", icon: true) { screen?.sendKeyRight() }
                ForEach(["|", "/", "~", "-", "_", "$"], id: \.self) { c in key(c) { screen?.send(txt: c) } }
            }.padding(.horizontal, 8) }.scrollIndicators(.hidden)
            Button { if screen?.isFirstResponder == true { _ = screen?.resignFirstResponder() } else { _ = screen?.becomeFirstResponder() } } label: { Image(systemName: "keyboard").font(.system(size: 16)).foregroundStyle(p.fg2).frame(width: 50, height: 44).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel("Keyboard")
        }.frame(height: 46).overlay(alignment: .top) { Rectangle().fill(p.line).frame(height: 1) }
    }
    private func key(_ t: String, _ name: String? = nil, icon: Bool = false, _ f: @escaping () -> Void) -> some View {
        Button(action: f) { Group { if icon { Image(systemName: t).font(.system(size: 14, weight: .semibold)) } else { Text(t).font(.code(14, .medium)) } }.foregroundStyle(p.fg2).frame(minWidth: 40).frame(height: 38).padding(.horizontal, 3).contentShape(.rect) }
            .buttonStyle(.plain).buttonRepeatBehavior(icon ? .enabled : .disabled).accessibilityLabel(name ?? t)
    }
}
