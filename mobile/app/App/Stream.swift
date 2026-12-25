import AVFoundation
import ImageIO
import SwiftUI
import UIKit.UIGestureRecognizerSubclass

/// A machine's pictures of a page or a simulator, and what a finger does to them, on a socket of their own.
@MainActor final class Pictures: NSObject {
    let session: String
    private(set) var size = CGSize.zero
    var drew: (CGImage, CGSize) -> Void = { _, _ in }
    /// The next picture of a video (a simulator's, src/simulator/video.ts).
    var played: (CMSampleBuffer, CGSize) -> Void = { _, _ in }
    /// How long a word there and its answer take, in seconds, as of the last few.
    private var trips: [Double] = []
    var far: Bool { (trips.min() ?? 0) > 0.12 }
    /// Its pictures come as video: a Mac new enough for the rest of what's meant for a slow connection.
    private(set) var film = false
    private var format: CMVideoFormatDescription?
    /// The socket's open: what to ask for is asked again.
    var opened: () -> Void = {}
    var disconnected: () -> Void = {}
    private var socket: URLSessionWebSocketTask?
    private var n = 0
    private var on = false
    private struct Shot { let tab: Int?, data: Data, size: CGSize }
    private var waiting: Shot?
    /// The latest of a tab that isn't on screen.
    private var other: Shot?
    /// The tab whose pictures are drawn.
    private(set) var tab: Int?
    func show(_ t: Int?) {
        tab = t
        if let o = other, o.tab == t { other = nil; waiting = o; decode() }
    }
    private var decoding = false
    private static let web = URLSession(configuration: { let c = URLSessionConfiguration.ephemeral; c.connectionProxyDictionary = [:]; return c }())
    private nonisolated static let work = DispatchQueue(label: "cavvy.pictures", qos: .userInteractive)
    init(session: String) { self.session = session }

    func start() { if !on { on = true; Task { await open() } } }
    func stop() { on = false; socket?.cancel(with: .goingAway, reason: nil); socket = nil; waiting = nil; other = nil }
    private func open() async {
        guard on, socket == nil else { return }
        guard let r = try? await Store.engine.call("stream", ["id": session]), var c = URLComponents(string: r.url.str), let at = c.port else { return again() }
        c.port = await Store.link.pictures(beside: at)
        guard let u = c.url else { return again() }
        guard on, socket == nil else { return }
        let t = Self.web.webSocketTask(with: u, protocols: r.protocols.strings)
        t.maximumMessageSize = 32 << 20
        socket = t; t.resume()
        film = false; format = nil; trips = []
        opened(); listen(t); ping(t)
    }
    private func ping(_ t: URLSessionWebSocketTask) {
        guard on, t === socket else { return }
        let at = Date()
        t.sendPing { [weak self] e in guard e == nil else { return }; let s = Date().timeIntervalSince(at); DispatchQueue.main.async { guard let self else { return }; self.trips = (self.trips + [s]).suffix(3); self.trip.ms = Int((self.trips.min() ?? 0) * 1000); DispatchQueue.main.asyncAfter(deadline: .now() + (self.trips.count < 3 ? 0.4 : 5)) { [weak self] in self?.ping(t) } } }
    }
    private func again() { Task { try? await Task.sleep(for: .seconds(1)); await open() } }
    /// Read away from the main thread: a picture is said to have come as it does, whatever the screen is busy with, so
    /// a busy moment here isn't taken for a slow connection.
    private func listen(_ t: URLSessionWebSocketTask) {
        let session = session, trip = trip
        Task.detached(priority: .userInitiated) { [weak self] in
            while true {
                guard let m = try? await t.receive() else { await self?.ended(t); return }
                if case .data(let d) = m, let p = Self.read(d) {
                    let page = p.head["simulator"] as? Bool != true
                    t.send(.string(jsonText(["method": page ? "browser.ack" : "simulator.ack", "params": ["id": session, "frameId": p.id].merging(page ? ["trip": trip.ms] : [:]) { a, _ in a }]))) { _ in }
                    await self?.frame(p, t)
                } else { await self?.said(m, t) }
            }
        }
    }
    /// The latest trip's time, for the thread that answers.
    private final class Trip: @unchecked Sendable { private let lock = NSLock(); private var n = 0; var ms: Int { get { lock.withLock { n } } set { lock.withLock { n = newValue } } } }
    private let trip = Trip()
    private struct Came: @unchecked Sendable { let id: String, head: [String: Any], body: Data }
    /// Its header's length, its header, its picture.
    private nonisolated static func read(_ d: Data) -> Came? {
        guard d.count > 4 else { return nil }
        let n = d.prefix(4).reduce(0) { $0 << 8 | Int($1) }
        guard n > 0, n < 65_536, d.count > 4 + n, let h = try? JSONSerialization.jsonObject(with: d.subdata(in: 4..<(4 + n))) as? [String: Any], let f = h["frameId"] as? String else { return nil }
        return Came(id: f, head: h, body: d.subdata(in: (4 + n)..<d.count))
    }
    private func ended(_ t: URLSessionWebSocketTask) {
        guard t === socket else { return }
        socket = nil; waiting = nil; other = nil
        disconnected(); again()
    }
    private func said(_ m: URLSessionWebSocketTask.Message, _ t: URLSessionWebSocketTask) {
        guard on, t === socket, case .string(let s) = m else { return }
        if let r = try? JSONSerialization.jsonObject(with: Data(s.utf8)) as? [String: Any], let n = r["id"] as? Int, let f = asked.removeValue(forKey: n), let v = r["result"] as? [String: Any] { f(v) }
    }
    func say(_ method: String, _ p: [String: Any]) { send(["method": method, "params": p.merging(["id": session]) { a, _ in a }]) }
    func call(_ method: String, _ p: [String: Any] = [:]) { n += 1; send(["id": n, "method": method, "params": p.merging(["id": session]) { a, _ in a }]) }
    /** With what it answers: on this socket, so it's asked after what was said before it. */
    func ask(_ method: String, _ p: [String: Any], _ then: @escaping ([String: Any]) -> Void) { asked = asked.filter { $0.key > n - 8 }; asked[n + 1] = then; call(method, p) }
    private var asked: [Int: ([String: Any]) -> Void] = [:]
    private func send(_ m: [String: Any]) { socket?.send(.string(jsonText(m))) { _ in } }

    /// Of what came, only the latest is drawn; of a video, all of it.
    private func frame(_ c: Came, _ t: URLSessionWebSocketTask) {
        guard on, t === socket else { return }
        let h = c.head, size = CGSize(width: (h["width"] as? Double) ?? 0, height: (h["height"] as? Double) ?? 0)
        if let v = h["video"] as? [String: Any] { return play(v, c.body, size) }
        let shot = Shot(tab: h["tab"] as? Int, data: c.body, size: size)
        // Another tab's: drawn if that's the one shown next, as one that stands still may send no more.
        if let tab, let of = shot.tab, of != tab { other = shot; return }
        waiting = shot
        decode()
    }
    private func play(_ v: [String: Any], _ d: Data, _ s: CGSize) {
        film = true
        if let sets = (v["sets"] as? [String])?.compactMap({ Data(base64Encoded: $0) }), !sets.isEmpty {
            var f: CMFormatDescription?
            let all = sets.map { [UInt8]($0) }, bytes = all.map { a in let p = UnsafeMutablePointer<UInt8>.allocate(capacity: a.count); p.initialize(from: a, count: a.count); return p }
            defer { bytes.forEach { $0.deallocate() } }
            CMVideoFormatDescriptionCreateFromHEVCParameterSets(allocator: nil, parameterSetCount: all.count, parameterSetPointers: bytes.map { UnsafePointer($0) }, parameterSetSizes: all.map(\.count), nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &f)
            format = f
        }
        guard let format else { return }
        var block: CMBlockBuffer?, sample: CMSampleBuffer?, size = d.count
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: size, blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: size, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr, let block,
              d.withUnsafeBytes({ CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: size) }) == noErr,
              CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr, let sample else { return }
        if let a = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) as? [NSMutableDictionary] { a.first?[kCMSampleAttachmentKey_DisplayImmediately] = true; if v["key"] as? Bool != true { a.first?[kCMSampleAttachmentKey_NotSync] = true } }
        played(sample, s)
    }
    private func decode() {
        guard !decoding, let shot = waiting, let source = socket else { return }
        let d = shot.data, s = shot.size
        waiting = nil; decoding = true
        Self.work.async {
            let im = CGImageSourceCreateWithData(d as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) }
            DispatchQueue.main.async { [self] in
                decoding = false
                if let im, source === socket, shot.tab == nil || tab == nil || shot.tab == tab { size = s; drew(im, s) }
                decode()
            }
        }
    }
}

/// Takes a finger as it lands on a device's picture, so iOS doesn't take its swipe as the way back. The touches still go to the view.
private final class Holding: UIGestureRecognizer {
    var mine: (CGPoint) -> Bool = { _ in false }
    private var down: Set<UITouch> = []
    init() { super.init(target: nil, action: nil); cancelsTouchesInView = false; delaysTouchesEnded = false }
    override func touchesBegan(_ s: Set<UITouch>, with e: UIEvent) {
        down.formUnion(s)
        if state == .possible { state = s.contains { mine($0.location(in: view)) } ? .began : .failed }
    }
    private func up(_ s: Set<UITouch>, _ end: State) { down.subtract(s); if down.isEmpty, state == .began || state == .changed { state = end } }
    override func touchesEnded(_ s: Set<UITouch>, with e: UIEvent) { up(s, .ended) }
    override func touchesCancelled(_ s: Set<UITouch>, with e: UIEvent) { up(s, .cancelled) }
    override func reset() { down = [] }
    override func canBePrevented(by _: UIGestureRecognizer) -> Bool { false }
}

/// The picture, as large as fits, and the hand on it.
final class Glass: UIView, UIKeyInput, UITextInputTraits, UIGestureRecognizerDelegate {
    enum Kind { case page, device }
    let kind: Kind; let pictures: Pictures
    private let preview: Bool
    private let picture = CALayer()
    /// Over the picture, while it comes as video.
    private let film = AVSampleBufferDisplayLayer()
    /// Where the finger is, on a connection too slow for the screen to show it.
    private let dot = CALayer()
    /// The page's size in its own points, or the device's in pixels.
    private var shown = CGSize.zero
    private var at = CGRect.zero
    var tab: Int? { didSet { if tab != oldValue { let was = oldValue != nil; latest = nil; turned = .zero; stopCoast(); if was { clear() }; pictures.show(tab) } } }
    var wide = false { didSet { if wide != oldValue { zoom = 1; shift = .zero; watch() } } }
    var corner: CGFloat = 0
    var typing: (Bool) -> Void = { _ in }
    var first: () -> Void = {}
    /// Its pictures have another size now.
    var sized: (CGSize) -> Void = { _ in }
    private var zoom: CGFloat = 1, shift = CGPoint.zero
    private var asked = CGSize.zero
    private var due: DispatchWorkItem?
    private var coast: CADisplayLink?, speed = CGPoint.zero, coastAt = CGPoint.zero

    init(kind: Kind, pictures: Pictures, preview: Bool) {
        self.kind = kind; self.pictures = pictures; self.preview = preview
        super.init(frame: .zero)
        layer.addSublayer(picture); picture.contentsGravity = .resize; picture.masksToBounds = true; clipsToBounds = true
        picture.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "transform": NSNull(), "cornerRadius": NSNull()]
        film.videoGravity = .resize; film.isHidden = true; picture.addSublayer(film)
        let still = ["bounds": NSNull(), "position": NSNull(), "hidden": NSNull()]; film.actions = still; dot.actions = still
        dot.bounds.size = CGSize(width: 46, height: 46); dot.cornerRadius = 23; dot.backgroundColor = UIColor(white: 0.6, alpha: 0.45).cgColor; dot.borderColor = UIColor(white: 1, alpha: 0.7).cgColor; dot.borderWidth = 1; dot.opacity = 0; layer.addSublayer(dot)
        pictures.drew = { [weak self] im, s in guard let self else { return }; if !film.isHidden { film.isHidden = true }; picture.contents = im; came(s) }
        pictures.played = { [weak self] b, s in
            guard let self else { return }
            let r = film.sampleBufferRenderer
            // It lost its place (the app was away): from a whole picture again.
            if r.status == .failed || r.requiresFlushToResumeDecoding { r.flush(); if !restarting { restarting = true; watch() }; return }
            restarting = false
            r.enqueue(b); if film.isHidden { film.isHidden = false; picture.contents = nil }; came(s)
        }
        pictures.opened = { [weak self] in self?.asked = .zero; self?.watch() }
        if preview { isUserInteractionEnabled = false; return }
        isAccessibilityElement = true; accessibilityTraits = .allowsDirectInteraction
        accessibilityLabel = kind == .page ? "Page" : "Simulator screen"
        guard kind == .page else { let hold = Holding(); hold.mine = { [weak self] in self?.on($0) ?? false }; addGestureRecognizer(hold); return }
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped)), pan = UIPanGestureRecognizer(target: self, action: #selector(panned)), hold = UILongPressGestureRecognizer(target: self, action: #selector(pressed)), pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched)), two = UIPanGestureRecognizer(target: self, action: #selector(moved))
        pan.maximumNumberOfTouches = 1; two.minimumNumberOfTouches = 2; two.delegate = self; pinch.delegate = self; hold.minimumPressDuration = 0.35
        pan.delegate = self
        [tap, pan, hold, pinch, two].forEach(addGestureRecognizer)
    }
    required init?(coder _: NSCoder) { nil }
    func gestureRecognizer(_ a: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith b: UIGestureRecognizer) -> Bool { a.numberOfTouches > 1 && b.numberOfTouches > 1 }
    /// A finger across a page is the page's, though iOS takes one anywhere as the way back. Only one from the screen's edge is that, and there the page waits for it.
    private var edge = false
    func gestureRecognizer(_: UIGestureRecognizer, shouldReceive t: UITouch) -> Bool { if t.phase == .began { edge = t.location(in: nil).x < 20 }; return true }
    func gestureRecognizer(_ a: UIGestureRecognizer, shouldBeRequiredToFailBy b: UIGestureRecognizer) -> Bool { !edge && b.view !== self && b is UIPanGestureRecognizer }
    func gestureRecognizer(_ a: UIGestureRecognizer, shouldRequireFailureOf b: UIGestureRecognizer) -> Bool { edge && b.view !== self && b is UIPanGestureRecognizer }

    override func layoutSubviews() {
        super.layoutSubviews()
        if shown.width > 0, shown.height > 0 {
            let k = min(bounds.width / shown.width, bounds.height / shown.height)
            let w = shown.width * k * zoom, h = shown.height * k * zoom
            shift.x = min(max(shift.x, min(0, bounds.width - w)), 0); shift.y = min(max(shift.y, min(0, bounds.height - h)), 0)
            at = CGRect(x: w <= bounds.width ? (bounds.width - w) / 2 : shift.x, y: h <= bounds.height ? (kind == .page && !preview ? 0 : (bounds.height - h) / 2) : shift.y, width: w, height: h)
            picture.frame = at; picture.cornerRadius = min(at.width, at.height) * corner; film.frame = picture.bounds
        }
        // After a drag of the keyboard or a turn has settled.
        if bounds.size != asked { due?.cancel(); let d = DispatchWorkItem { [weak self] in guard let self else { return }; watch(); if isFirstResponder, kind == .page { pictures.ask("browser.typing", ["reveal": true].merging(tab.map { ["tab": $0] } ?? [:]) { a, _ in a }) { _ in } } }; due = d; DispatchQueue.main.asyncAfter(deadline: .now() + (asked == .zero ? 0 : 0.25), execute: d) }
    }
    /// Asks for pictures of what's drawn here, no larger than it's drawn.
    func watch() {
        guard bounds.width > 40, bounds.height > 40 else { return }
        asked = bounds.size
        if kind == .device { pictures.call("simulator.watch", ["side": Int(max(bounds.width, bounds.height) * min(traitCollection.displayScale, 2.5)), "video": true]) }
        // Follow the viewport the agent sees. A machine from before previews gets the agent's usual size.
        else if preview { pictures.call("browser.watch", ["preview": true, "width": 1280, "height": 800, "scale": 1, "adapt": true, "side": Int(max(bounds.width, bounds.height) * min(traitCollection.displayScale, 2.5))]) }
        // At 2, the scale its browser draws at (chrome.ts BROWSER_SCALE): at another, a reload could bring a picture cut from the wrong one.
        else if wide { pictures.call("browser.watch", ["width": 1280, "height": Int(bounds.height * 1280 / bounds.width), "scale": 2, "adapt": true]) }
        else { pictures.call("browser.watch", ["width": Int(bounds.width), "height": Int(bounds.height), "scale": 2, "adapt": true]) }
    }
    private var restarting = false
    private func came(_ s: CGSize) { let new = shown == .zero; if s != shown { shown = s; setNeedsLayout(); sized(s) }; if new { first() }; if lifted { undot() } }
    func clear() { picture.contents = nil; film.isHidden = true; film.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil); shown = .zero; at = .zero }

    private var lifted = false
    private func dotted(_ p: CGPoint) { guard pictures.far else { return }; lifted = false; dot.position = p; if dot.opacity == 0 { dot.opacity = 1 } }
    private func undot() { guard dot.opacity > 0 else { return }; lifted = false; dot.opacity = 0 }
    /// Let go of: it stays until the screen has something to say, or it's clear that it won't.
    private func lift() { guard dot.opacity > 0 else { return }; lifted = true; let d = dot.position; DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in if let self, lifted, dot.position == d { undot() } } }

    // MARK: A page's: a tap clicks, a finger scrolls, one held drags, two look closer.

    private func point(_ p: CGPoint, edge: Bool = false) -> [String: Any]? {
        guard at.width > 0 else { return nil }
        var x = (p.x - at.minX) / at.width * shown.width, y = (p.y - at.minY) / at.height * shown.height
        if edge { x = min(max(x, 0), shown.width); y = min(max(y, 0), shown.height) }
        return x >= 0 && y >= 0 && x <= shown.width && y <= shown.height ? ["x": Double(x), "y": Double(y)] : nil
    }
    private func input(_ i: [String: Any]) { pictures.say(kind == .page ? "browser.input" : "simulator.input", (tab.map { ["tab": $0, "input": i] } ?? ["input": i])) }
    private func mouse(_ t: String, _ p: [String: Any], down: Bool) { input(p.merging(["kind": "mouse", "type": t, "buttons": down ? 1 : 0, "clickCount": 1].merging(t == "move" ? [:] : ["button": "left"]) { a, _ in a }) { a, _ in a }) }
    @objc private func tapped(_ g: UITapGestureRecognizer) {
        stopCoast()
        guard let p = point(g.location(in: self)) else { return }
        dotted(g.location(in: self)); lift()
        mouse("move", p, down: false); mouse("down", p, down: true); mouse("up", p, down: false)
        taps += 1; look(taps, 0)
    }
    private var taps = 0
    /** A field that was tapped gets the keyboard, as one on the phone does; a tap elsewhere puts it away. A page may take a moment to give a field the focus. */
    private func look(_ n: Int, _ again: Int) {
        pictures.ask("browser.typing", tab.map { ["tab": $0] } ?? [:]) { [weak self] r in
            guard let self, n == taps, window != nil else { return }
            if let k = r["kind"] as? String { board(k); if !isFirstResponder { _ = becomeFirstResponder() } }
            else if again < 1 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in if self?.taps == n { self?.look(n, again + 1) } } }
            else if isFirstResponder { _ = resignFirstResponder() }
        }
    }
    private func board(_ k: String) {
        let t: UIKeyboardType = switch k { case "email": .emailAddress; case "url": .URL; case "tel": .phonePad; case "number", "decimal": .decimalPad; case "numeric": .numberPad; default: .default }
        if t != keyboardType { keyboardType = t; if isFirstResponder { reloadInputViews() } }
    }
    private var dragging = false
    @objc private func pressed(_ g: UILongPressGestureRecognizer) {
        // Let go of beside the picture, it's let go of at its edge.
        guard g.state == .began || dragging, let p = point(g.location(in: self), edge: dragging) else { return }
        dragging = g.state == .began || g.state == .changed
        switch g.state {
        case .began: UIImpactFeedbackGenerator(style: .medium).impactOccurred(); mouse("move", p, down: false); mouse("down", p, down: true)
        case .changed: mouse("move", p, down: true)
        case .ended, .cancelled, .failed: mouse("up", p, down: false)
        default: break
        }
    }
    private func wheel(_ d: CGPoint, _ p: CGPoint) {
        guard let q = point(p), at.width > 0 else { return }
        let k = shown.width / at.width
        turned.x -= d.x * k; turned.y -= d.y * k
        often { [weak self] in guard let self else { return }; let t = turned; turned = .zero; input(q.merging(["kind": "wheel", "deltaX": Double(t.x), "deltaY": Double(t.y)]) { a, _ in a }) }
    }
    private var turned = CGPoint.zero
    /// What a finger does many times a second: each at once, or on a slow connection the latest some times a second.
    private func often(_ f: @escaping () -> Void) {
        guard pictures.far else { latest = nil; return f() }
        latest = f
        guard !ticking else { return }
        ticking = true; now()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.045) { [weak self] in guard let self else { return }; ticking = false; if let f = latest { often(f) } }
    }
    private var latest: (() -> Void)?, ticking = false
    private func now() { let f = latest; latest = nil; f?() }
    @objc private func panned(_ g: UIPanGestureRecognizer) {
        let p = g.location(in: self)
        switch g.state {
        case .began, .changed:
            if g.state == .began { stopCoast(); coastAt = p }
            wheel(g.translation(in: self), coastAt); g.setTranslation(.zero, in: self)
        case .ended:
            speed = g.velocity(in: self)
            if hypot(speed.x, speed.y) > 120 { let l = CADisplayLink(target: self, selector: #selector(coasting)); l.preferredFrameRateRange = .init(minimum: 30, maximum: 60); l.add(to: .main, forMode: .common); coast = l }
        default: break
        }
    }
    @objc private func coasting(_ l: CADisplayLink) {
        let dt = CGFloat(l.targetTimestamp - l.timestamp)
        wheel(.init(x: speed.x * dt, y: speed.y * dt), coastAt)
        let k = pow(0.998, dt * 1000); speed.x *= k; speed.y *= k
        if hypot(speed.x, speed.y) < 24 { stopCoast() }
    }
    private func stopCoast() { coast?.invalidate(); coast = nil }
    @objc private func pinched(_ g: UIPinchGestureRecognizer) {
        let c = g.location(in: self), was = zoom
        zoom = min(5, max(1, zoom * g.scale)); g.scale = 1
        shift.x = c.x - (c.x - at.minX) * zoom / was; shift.y = c.y - (c.y - at.minY) * zoom / was
        setNeedsLayout()
    }
    @objc private func moved(_ g: UIPanGestureRecognizer) { let t = g.translation(in: self); g.setTranslation(.zero, in: self); shift.x += t.x; shift.y += t.y; setNeedsLayout() }

    // MARK: A device's: the finger is the finger.

    private var finger: UITouch?
    /// Whether a finger there is on the picture, or as good as.
    private func on(_ p: CGPoint) -> Bool { at.width > 0 && at.insetBy(dx: -14, dy: -14).contains(p) }
    private func touch(_ phase: String, _ t: UITouch) {
        guard at.width > 0 else { return }
        let p = t.location(in: self)
        let w: [String: Any] = ["kind": "touch", "x": Double(min(1, max(0, (p.x - at.minX) / at.width))), "y": Double(min(1, max(0, (p.y - at.minY) / at.height)))]
        func say(_ phase: String) { input(w.merging(["phase": phase]) { a, _ in a }) }
        switch phase {
        case "down":
            dotted(p)
            guard pictures.far, pictures.film else { return say("down") }
            // Held back a moment: a tap goes as one, or its end could be held up on the way and make it a long press.
            held = (p, { say("down") })
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { [weak self] in self?.press() }
        case "move":
            if dot.opacity > 0 { dot.position = p }
            if let h = held { if hypot(p.x - h.0.x, p.y - h.0.y) < 8 { return }; press() }
            often { say("move") }
        default:
            lift()
            if held != nil { held = nil; return say("tap") }
            now(); say("up")
        }
    }
    private var held: (CGPoint, () -> Void)?
    private func press() { let h = held; held = nil; h?.1() }
    override func touchesBegan(_ s: Set<UITouch>, with e: UIEvent?) { guard kind == .device else { return super.touchesBegan(s, with: e) }; if finger == nil, let t = s.first, on(t.location(in: self)) { finger = t; touch("down", t) } }
    override func touchesMoved(_ s: Set<UITouch>, with e: UIEvent?) { guard kind == .device else { return super.touchesMoved(s, with: e) }; if let f = finger, s.contains(f) { touch("move", f) } }
    override func touchesEnded(_ s: Set<UITouch>, with e: UIEvent?) { guard kind == .device else { return super.touchesEnded(s, with: e) }; if let f = finger, s.contains(f) { touch("up", f); finger = nil } }
    override func touchesCancelled(_ s: Set<UITouch>, with e: UIEvent?) { guard kind == .device else { return super.touchesCancelled(s, with: e) }; if let f = finger, s.contains(f) { touch("up", f); finger = nil } }

    // MARK: Typing

    override var canBecomeFirstResponder: Bool { true }
    override func becomeFirstResponder() -> Bool { let r = super.becomeFirstResponder(); if r { typing(true) }; return r }
    override func resignFirstResponder() -> Bool { let r = super.resignFirstResponder(); if r { typing(false) }; return r }
    var hasText: Bool { true }
    var autocorrectionType: UITextAutocorrectionType = .no
    var autocapitalizationType: UITextAutocapitalizationType = .none
    var spellCheckingType: UITextSpellCheckingType = .no
    var smartQuotesType: UITextSmartQuotesType = .no
    var smartDashesType: UITextSmartDashesType = .no
    var keyboardType: UIKeyboardType = .default
    func key(_ k: String) {
        if kind == .page { for t in ["down", "up"] { input(["kind": "key", "type": t, "key": k, "code": k]) } }
        else { for d in [true, false] { input(["kind": "key", "code": k, "down": d]) } }
    }
    func insertText(_ t: String) { if t == "\n" { key("Enter") } else if t == "\t" { key("Tab") } else { input(["kind": "text", "text": t]) } }
    func deleteBackward() { key("Backspace") }
    func button(_ name: String) { input(["kind": "button", "name": name]) }

    func gone() { stopCoast(); due?.cancel(); if let f = finger { touch("up", f) }; pictures.call(kind == .page ? "browser.unwatch" : "simulator.unwatch"); let p = pictures; DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { p.stop() } }
}

private struct GlassView: UIViewRepresentable {
    let kind: Glass.Kind, session: String
    var tab: Int?; var wide = false; var corner: CGFloat = 0; var preview = false
    var made: (Glass) -> Void
    func makeUIView(context _: Context) -> Glass { let g = Glass(kind: kind, pictures: Pictures(session: session), preview: preview); g.tab = tab; g.wide = wide; g.corner = corner; g.pictures.start(); DispatchQueue.main.async { made(g) }; return g }
    func updateUIView(_ g: Glass, context _: Context) { g.tab = tab; g.wide = wide; g.corner = corner }
    static func dismantleUIView(_ g: Glass, coordinator _: ()) { g.gone() }
}

/// The agent's screen, floating over the conversation: a page under its title, or the device itself. A finger moves it to
/// either side, at any height; two, or its corner, resize it. Only the full pane takes input.
struct ChatPreview: View {
    let session: String, preview: J
    /// Beside the conversation, which leaves it this much: on its side, an approval takes the room over the composer.
    var beside: CGFloat?
    @Environment(\.nav) private var nav
    @Environment(\.p) private var p
    @Environment(\.scenePhase) private var phase
    @Environment(Store.self) private var store
    /// Where it was put, and how large: its side, how far down its room, and its longer side by kind.
    @AppStorage("preview.left") private var left = false
    @AppStorage("preview.down") private var down = 0.0
    @AppStorage("preview.page") private var pageLong = 236.0
    @AppStorage("preview.device") private var deviceLong = 270.0
    /// The shape its pictures have.
    @State private var shape: CGFloat?
    /// Under a finger: how far it's been taken, and its box while it's resized.
    @State private var moved = CGSize.zero
    @State private var sizing: CGRect?
    @State private var held = false
    private static let gap: CGFloat = 12, bar: CGFloat = 36, bezel: CGFloat = 5
    private var page: Bool { preview.kind.str == "browser" }
    private var ipad: Bool { preview.ipad.bool }
    private var name: String { page ? "Browser" : "Simulator" }
    private var which: String { "\(preview.kind.str):\(preview.device.str):\(preview.tab.int ?? 0)" }
    /// Width over height: the agent's page is 1280×800 unless it's made another.
    private var ratio: CGFloat { shape ?? preview.ratio.double.map { CGFloat($0) } ?? (page ? 1.6 : ipad ? 0.75 : 0.46) }

    var body: some View {
        GeometryReader { g in
            let room = CGRect(origin: .zero, size: g.size).insetBy(dx: Self.gap, dy: 8)
            // What's docked can fill the space above the composer: it's what's needed then.
            if room.height > 90 {
                let box = sizing ?? rest(in: room)
                Group { if page { browser } else { device } }
                    .frame(width: box.width, height: box.height)
                    .contentShape(.rect).onTapGesture(perform: open)
                    .overlay { Arc(left: left, round: round(box.size)).stroke(p.fg3.opacity(sizing == nil ? 0.6 : 1), style: .init(lineWidth: 3, lineCap: .round)).allowsHitTesting(false) }
                    .overlay(alignment: left ? .bottomTrailing : .bottomLeading) { corner(room) }
                    .overlay(alignment: left ? .topTrailing : .topLeading) { if !page { close.frame(width: 30, height: 30).pane().frame(width: 44, height: 44).offset(x: left ? 46 : -46, y: -4) } }
                    .gesture(Pan { ph, by, speed in move(ph, by, speed, room) })
                    .simultaneousGesture(MagnifyGesture(minimumScaleDelta: 0.02).onChanged { m in resize(from: rest(in: room), by: m.magnification, room) }.onEnded { _ in keep(room) })
                    .shadow(color: .black.opacity(held ? 0.26 : 0.16), radius: held ? 22 : 14, y: held ? 12 : 6)
                    .offset(x: box.minX + moved.width, y: box.minY + moved.height)
                    .accessibilityElement(children: .contain)
                    .accessibilityAction(named: "Move to the other side") { withAnimation(.snappy) { left.toggle() } }
                    .accessibilityAction(named: "Larger") { step(1.2, room) }.accessibilityAction(named: "Smaller") { step(1 / 1.2, room) }
            }
        }.onChange(of: which) { shape = nil }
    }

    // MARK: Its size and place

    /// Its box for a picture this wide: a page has its title over it, a device its bezel around it.
    private func size(_ wide: CGFloat) -> CGSize { page ? CGSize(width: wide, height: wide / ratio + Self.bar) : CGSize(width: wide + 2 * Self.bezel, height: wide / ratio + 2 * Self.bezel) }
    /// The widest its picture can be in a room, and the narrowest that can still be read.
    private func fit(_ wide: CGFloat, _ room: CGSize) -> CGFloat {
        let edge = page ? 0 : 2 * Self.bezel, over = page ? Self.bar : edge
        // A device keeps room for its button beside it.
        let most = min(room.width - edge - (page ? 0 : 46), (room.height - over) * ratio)
        return max(min(wide, most), min(most, page ? 150 : 130 * min(ratio, 1)))
    }
    private func wide(_ long: CGFloat) -> CGFloat { long * min(ratio, 1) }
    private func rest(in room: CGRect) -> CGRect {
        let s = size(fit(wide(page ? pageLong : deviceLong), CGSize(width: beside ?? room.width, height: room.height)))
        return CGRect(x: left ? room.minX : room.maxX - s.width, y: room.minY + down * max(0, room.height - s.height), width: s.width, height: s.height)
    }
    /// To the side it was let go toward, as far down as it would have gone.
    private func move(_ ph: UIGestureRecognizer.State, _ by: CGPoint, _ speed: CGPoint, _ room: CGRect) {
        switch ph {
        case .began, .changed: held = true; moved = CGSize(width: by.x, height: by.y)
        default:
            let box = rest(in: room), free = room.height - box.height, on = ph == .ended ? 0.12 : 0
            withAnimation(.spring(duration: 0.38, bounce: 0.16)) {
                held = false; moved = .zero
                guard ph == .ended else { return }
                left = box.midX + by.x + speed.x * on < room.midX
                if free > 1 { down = min(1, max(0, (box.minY + by.y + speed.y * on - room.minY) / free)) }
            }
        }
    }
    /// It grows from its side and its top, and upward once it reaches the bottom.
    private func resize(from box: CGRect, by k: CGFloat, _ room: CGRect) {
        let was = page ? box.width : box.width - 2 * Self.bezel
        let s = size(fit(was * k, CGSize(width: beside ?? room.width, height: room.height)))
        held = true
        sizing = CGRect(x: left ? box.minX : box.maxX - s.width, y: min(box.minY, room.maxY - s.height), width: s.width, height: s.height)
    }
    private func keep(_ room: CGRect) {
        guard let b = sizing else { held = false; return }
        let long = (page ? b.width : b.width - 2 * Self.bezel) / min(ratio, 1), free = room.height - b.height
        if page { pageLong = long } else { deviceLong = long }
        if free > 1 { down = min(1, max(0, (b.minY - room.minY) / free)) }
        withAnimation(.snappy) { sizing = nil; held = false }
    }
    private func step(_ k: CGFloat, _ room: CGRect) { resize(from: rest(in: room), by: k, room); keep(room) }

    // MARK: What it draws

    private func open() { nav.go(page ? .browser(session) : .simulator(session)) }
    private var browser: some View {
        VStack(spacing: 0) {
            Text(preview.title.str).font(.ui(12.5, .medium)).foregroundStyle(p.fg2).lineLimit(1).padding(.leading, 12).padding(.trailing, 36).frame(maxWidth: .infinity, alignment: .leading).frame(height: Self.bar - 1)
            Rectangle().fill(p.cardStroke).frame(height: 1)
            picture.background(p.well)
        }.background(p.card).clipShape(.rect(cornerRadius: 14, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(p.cardStroke, lineWidth: 1) }
            .modifier(Opens(label: "Open \(name), \(preview.title.str)", go: open))
            .overlay(alignment: .topTrailing) { close.frame(width: 40, height: Self.bar) }
    }
    private var device: some View {
        picture.padding(Self.bezel).background {
            GeometryReader { g in
                let r = RoundedRectangle(cornerRadius: round(g.size), style: .continuous)
                r.fill(Color(white: 0.11)).overlay { r.strokeBorder(Color(white: 0.27), lineWidth: 1) }
            }
        }.modifier(Opens(label: "Open \(name), \(preview.title.str)", go: open))
    }
    private var picture: some View {
        ZStack {
            Color.clear
            if phase == .active, nav.path.last == .session(session), store.sheets.isEmpty {
                ScreenPicture(session: session, preview: preview) { s in if s.height > 0 { shape = s.width / s.height } }.id(which)
            }
        }
    }
    private var close: some View {
        Button { store.act("toggle", ["session": session, "key": preview.key.str, "on": false]) } label: {
            Image(systemName: "xmark").font(.system(size: 11.5, weight: .bold)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(.rect)
        }.buttonStyle(.plain).accessibilityLabel("Dismiss \(name) preview for this turn")
    }
    /// The corner toward the middle, with an arc around it: pulled, it resizes.
    private func corner(_ room: CGRect) -> some View {
        Color.clear.frame(width: 44, height: 44).contentShape(.rect)
            .gesture(Pan { ph, by, _ in
                let box = rest(in: room)
                guard ph == .began || ph == .changed else { return keep(room) }
                resize(from: box, by: max((box.width + (left ? by.x : -by.x)) / box.width, (box.height + by.y) / box.height), room)
            })
            .offset(x: left ? 18 : -18, y: 18).accessibilityHidden(true)
    }
    /// How round its corners are drawn.
    private func round(_ box: CGSize) -> CGFloat { page ? 14 : (min(box.width, box.height) - 2 * Self.bezel) * (ipad ? 0.03 : 0.12) + Self.bezel }
    /// Just outside that corner, around its own center.
    private struct Arc: Shape {
        var left: Bool, round: CGFloat
        func path(in r: CGRect) -> Path {
            Path { $0.addArc(center: .init(x: left ? r.maxX - round : r.minX + round, y: r.maxY - round), radius: round + 6, startAngle: .degrees(left ? 14 : 104), endAngle: .degrees(left ? 76 : 166), clockwise: false) }
        }
    }
    private struct Opens: ViewModifier {
        var label: String, go: () -> Void
        func body(content: Content) -> some View { content.accessibilityElement(children: .ignore).accessibilityLabel(label).accessibilityAddTraits(.isButton).accessibilityAction(.default, go) }
    }
    /// A finger's drag of it. iOS takes a swipe anywhere as the way back, and one here is this view's.
    private struct Pan: UIGestureRecognizerRepresentable {
        var on: (UIGestureRecognizer.State, CGPoint, CGPoint) -> Void
        final class First: NSObject, UIGestureRecognizerDelegate {
            func gestureRecognizer(_ a: UIGestureRecognizer, shouldBeRequiredToFailBy b: UIGestureRecognizer) -> Bool { b is UIPanGestureRecognizer && !(b.delegate is First) }
        }
        func makeCoordinator(converter _: CoordinateSpaceConverter) -> First { First() }
        func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer { let g = UIPanGestureRecognizer(); g.maximumNumberOfTouches = 1; g.delegate = context.coordinator; return g }
        // In the window's space: the view it's on moves with it.
        func handleUIGestureRecognizerAction(_ g: UIPanGestureRecognizer, context _: Context) { if g.state != .possible { on(g.state, g.translation(in: g.view?.window), g.velocity(in: g.view?.window)) } }
    }
}

private struct ScreenPicture: View {
    let session: String, preview: J
    var sized: (CGSize) -> Void
    @Environment(\.p) private var p
    @State private var drawn = false
    @State private var slow = false
    var body: some View {
        let page = preview.kind.str == "browser"
        GlassView(kind: page ? .page : .device, session: session, tab: preview.tab.int, corner: page ? 0 : preview.ipad.bool ? 0.03 : 0.12, preview: true) { g in
            g.first = { drawn = true }
            g.sized = sized
            g.pictures.disconnected = { [weak g] in g?.clear(); drawn = false }
        }.allowsHitTesting(false).accessibilityHidden(true)
            .overlay {
                if !drawn {
                    if slow { Text("Preview unavailable").font(.ui(14)).multilineTextAlignment(.center).foregroundStyle(page ? p.fg3 : .white.opacity(0.6)).padding(8) }
                    else { Late { Waiting() } }
                }
            }
            .task(id: drawn) {
                slow = false
                if !drawn { try? await Task.sleep(for: .seconds(8)); if !Task.isCancelled { slow = true } }
            }
    }
}

/// The session's browser, on its machine: the agent's tabs and yours.
struct BrowserScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.nav) private var nav
    @Environment(\.p) private var p
    @State private var glass: Glass?
    @State private var address = ""
    @FocusState private var editing: Bool
    /// A tab being opened: its address is still to be typed.
    @State private var fresh = false
    @State private var typing = false
    @State private var drawn = false
    @AppStorage("wide") private var wide = false
    @State private var finding = false
    @State private var find = ""
    @State private var found = J()
    @FocusState private var findOn: Bool
    @State private var reply = ""
    /// The list answered: it needn't be closed too.
    @State private var picked: Int?
    private func go(_ command: String, _ more: [String: Any] = [:]) { _ = glass?.resignFirstResponder(); store.act("browser.do", more.merging(["id": id, "command": command]) { a, _ in a }) }
    var body: some View {
        Watch(name: "browser", params: ["id": id]) { v in
            let t = v.tab
            ZStack {
                if t.exists, !v.onMac.bool {
                    GlassView(kind: .page, session: id, tab: t.id.int, wide: wide) { g in glass = g; g.typing = { typing = $0 }; g.first = { drawn = true } }
                    if t.crashed.bool { say("This page crashed", "Reload") { go("reload") } } else if !drawn { Late { Waiting() } }
                } else {
                    let s = v.status.str
                    if v.away.exists { EmptyView() } else if !v.ready.bool && !v.status.exists { Late { Waiting() } }
                    else { VStack(spacing: 8) {
                        Text(v.onMac.bool ? "This page is open on your Mac." : s == "unavailable" ? "No browser to run" : s == "starting" ? "Starting the browser…" : s == "crashed" ? "The browser stopped" : "No page open").font(.ui(18, .medium)).foregroundStyle(p.fg2)
                        if v.onMac.bool, t.url.str.hasPrefix("http") { Button("Open on this iPhone") { store.act("browser.outside", ["id": id, "url": t.url.str]) }.buttonStyle(Press(kind: .ink, height: 44, wide: false)) }
                        if s == "unavailable" || s == "crashed", let e = v.error.string { Text(e).font(.ui(15)).foregroundStyle(p.fg3) }
                    }.multilineTextAlignment(.center).padding(40) }
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .bottom) { ToastView().padding(.horizontal, 12).padding(.bottom, 8) }
                .safeAreaInset(edge: .bottom, spacing: 0) { bar(v, t).padding(.horizontal, 12).padding(.vertical, 8) }
                .onChange(of: v.gone.bool) { _, on in if on { nav.back() } }
                .onChange(of: t.url.str, initial: true) { _, u in if !editing { address = plainly(u) } }
                // What was being typed in is gone with the page, or waits on what it asks.
                .onChange(of: t.dialog.exists) { _, on in if on { _ = glass?.resignFirstResponder(); reply = t.dialog.defaultPrompt.str } }
                .onChange(of: t.choice.exists) { _, on in if !on { picked = nil } }
                .onChange(of: t.id.int) { drawn = false; found = J(); finding = false }
                .alert(host(t).map { "\($0) says" } ?? "The page says", isPresented: .init(get: { t.dialog.exists }, set: { _ in })) {
                    if t.dialog.type.str == "prompt" { TextField(t.dialog.defaultPrompt.str, text: $reply) }
                    if t.dialog.type.str != "alert" { Button("Cancel", role: .cancel) { answer(false, t) } }
                    Button("OK") { answer(true, t) }
                } message: { Text(t.dialog.message.str) }
                .sheet(isPresented: .init(get: { t.choice.exists && t.choice.id.int != picked }, set: { if !$0, t.choice.exists, t.choice.id.int != picked { store.act("browser.pick", ["id": id, "tab": t.id.int ?? 0, "list": t.choice.id.int ?? 0]) } })) { choice(t).environment(\.p, p) }
                .toolbar {
                    ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(t.label.string ?? "Browser").font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1); if let a = v.away.string { Text(a).font(.ui(12.5)).foregroundStyle(p.warn).lineLimit(1) } else if v.status.str == "agent", store.row(id).status.str == "working" { Text("Agent is using this tab").font(.ui(12.5)).foregroundStyle(p.accentText) } }.frame(maxWidth: 220) }
                    ToolbarItem(placement: .topBarTrailing) { Menu {
                        Button("New tab", systemImage: "plus") { go("new_tab"); fresh = true; editing = true }
                        if t.exists {
                            Toggle(isOn: $wide) { Label("Desktop width", systemImage: "desktopcomputer") }
                            Button("Find in page", systemImage: "magnifyingglass") { finding = true; findOn = true }
                            if t.url.str.hasPrefix("http") { Button("Open on this iPhone", systemImage: "safari") { store.act("browser.outside", ["id": id, "url": t.url.str]) }; Button("Copy address", systemImage: "square.on.square") { UIPasteboard.general.string = t.url.str } }
                            Button("Close tab", systemImage: "xmark", role: .destructive) { go("close_tab", ["tab": t.id.int ?? 0]) }
                        }
                    } label: { Image(systemName: "ellipsis") }.disabled(v.status.str == "unavailable").accessibilityLabel("Browser actions") }
                }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline).toolbarBackground(p.ground, for: .navigationBar).toolbarBackgroundVisibility(.visible, for: .navigationBar)
    }
    @ViewBuilder private func bar(_ v: J, _ t: J) -> some View {
        if finding {
            HStack(spacing: 4) {
                TextField("Find in page", text: $find).font(.ui(16)).tint(p.accent).focused($findOn).autocorrectionDisabled().textInputAutocapitalization(.never).submitLabel(.search).onSubmit { look(1) }.onChange(of: find) { look(0) }.padding(.leading, 18)
                if !find.isEmpty { Text("\(found.active.int ?? 0)/\(found.matches.int ?? 0)").font(.ui(14)).monospacedDigit().foregroundStyle(p.fg3) }
                tool("chevron.up", "Previous") { look(-1) }; tool("chevron.down", "Next") { look(1) }
                tool("xmark", "Done") { find = ""; finding = false; store.act("browser.find", ["id": id, "query": ""]) }
            }.frame(height: 52).pane()
        } else {
            HStack(spacing: 0) {
                if !editing {
                    tool("chevron.left", "Back") { go("back") }.disabled(!t.back.bool).opacity(t.back.bool ? 1 : 0.35)
                    if t.forward.bool { tool("chevron.right", "Forward") { go("forward") } }
                }
                TextField("Address, like localhost:3000", text: $address).font(.ui(16)).tint(p.accent).foregroundStyle(p.fg).focused($editing).keyboardType(.URL).textContentType(.URL).autocorrectionDisabled().textInputAutocapitalization(.never).submitLabel(.go)
                    .onSubmit { let a = address.trimmingCharacters(in: .whitespaces); if !a.isEmpty { go("goto", ["url": a]) } }.padding(.leading, editing ? 18 : 4)
                    .onChange(of: editing) { _, on in if on { address = fresh ? "" : t.url.str; fresh = false; DispatchQueue.main.async { UIApplication.shared.sendAction(#selector(UIResponder.selectAll(_:)), to: nil, from: nil, for: nil) } } else { address = plainly(t.url.str) } }
                if editing { tool("xmark", "Cancel") { editing = false } }
                else {
                    if t.loading.bool { Image(systemName: "arrow.clockwise").font(.system(size: 16, weight: .medium)).foregroundStyle(p.fg).shine().frame(width: 44).accessibilityLabel("Loading") } else if t.exists { tool("arrow.clockwise", "Reload") { go("reload") } }
                    if t.exists { tool(typing ? "keyboard.chevron.compact.down" : "keyboard", "Keyboard") { if typing { _ = glass?.resignFirstResponder() } else { _ = glass?.becomeFirstResponder() } } }
                    if v.tabs.list.count > 1 { Menu { ForEach(v.tabs.list, id: \.id.int) { x in Button { go("switch_tab", ["tab": x.id.int ?? 0]) } label: { Label(x.label.str, systemImage: x.on.bool ? "checkmark" : x.agent.bool ? "sparkle" : "globe") } } } label: { Text("\(v.tabs.list.count)").font(.ui(14, .semibold)).foregroundStyle(p.fg).frame(width: 25, height: 25).overlay { RoundedRectangle(cornerRadius: 7).strokeBorder(p.fg, lineWidth: 1.6) }.frame(width: 46, height: 48).contentShape(.rect) }.accessibilityLabel("\(v.tabs.list.count) tabs") }
                }
            }.padding(.horizontal, 4).frame(height: 52).pane().animation(.snappy(duration: 0.25), value: editing)
        }
    }
    private func tool(_ i: String, _ l: String, _ f: @escaping () -> Void) -> some View { Button(action: f) { Image(systemName: i).font(.system(size: 16, weight: .medium)).foregroundStyle(p.fg).frame(width: 42, height: 48).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel(l) }
    private func look(_ step: Int) { let q = find; Task { let r = await store.run("browser.find", ["id": id, "query": q, "step": step]); if q == find { found = r } } }
    private func answer(_ yes: Bool, _ t: J) { store.act("browser.answer", ["id": id, "accept": yes, "tab": t.id.int ?? 0].merging(yes && t.dialog.type.str == "prompt" ? ["text": reply] : [:]) { a, _ in a }); reply = "" }
    private func plainly(_ u: String) -> String { var s = u.replacingOccurrences(of: "^https?://(www\\.)?", with: "", options: .regularExpression); if s.hasSuffix("/"), s.filter({ $0 == "/" }).count == 1 { s.removeLast() }; return s }
    private func host(_ t: J) -> String? { URL(string: t.url.str)?.host() }
    private func say(_ t: String, _ b: String, _ f: @escaping () -> Void) -> some View { VStack(spacing: 14) { Text(t).font(.ui(17)).foregroundStyle(p.fg2); Button(b, action: f).buttonStyle(Press(kind: .quiet, height: 44, wide: false)) }.frame(maxWidth: .infinity, maxHeight: .infinity).background(p.ground) }
    private func choice(_ t: J) -> some View {
        ScrollView { LazyVStack(alignment: .leading, spacing: 0) { ForEach(Array(t.choice.options.list.enumerated()), id: \.offset) { i, o in
            Button { picked = t.choice.id.int; store.act("browser.pick", ["id": id, "index": i, "tab": t.id.int ?? 0, "list": t.choice.id.int ?? 0]) } label: { HStack(spacing: 12) { Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).opacity(t.choice.selected.int == i ? 1 : 0); Text(o.label.str).font(.ui(17)); Spacer() }.foregroundStyle(p.fg).padding(.horizontal, 20).frame(minHeight: 50).contentShape(.rect) }.buttonStyle(.plain).disabled(o.disabled.bool).opacity(o.disabled.bool ? 0.4 : 1)
        } }.padding(.top, 20) }.presentationDetents(t.choice.options.list.count < 8 ? [.height(CGFloat(t.choice.options.list.count) * 50 + 44)] : [.medium, .large]).presentationBackground(p.card)
    }
}

/// The session's simulator, on its Mac.
struct SimulatorScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var glass: Glass?
    @State private var typing = false
    @State private var drawn = false
    private func go(_ command: String, _ udid: String? = nil) { store.act("simulator.do", ["id": id, "command": command].merging(udid.map { ["udid": $0] } ?? [:]) { a, _ in a }) }
    var body: some View {
        Watch(name: "simulator", params: ["id": id]) { v in
            let n = v.note, on = v.status.str == "ready"
            ZStack {
                // Watching also tells of a device started elsewhere, so the socket's there before one runs.
                if v.ready.bool { GlassView(kind: .device, session: id, corner: v.device.kind.str == "ipad" ? 0.03 : 0.12) { g in glass = g; g.typing = { typing = $0 }; g.first = { drawn = true } }.opacity(on ? 1 : 0).padding(.horizontal, 10).padding(.vertical, 6) }
                if on, !drawn { Late { Waiting() } }
                if n.exists {
                    VStack(spacing: 14) {
                        if !n.title.str.isEmpty { Text(n.title.str).font(.ui(18, .medium)).foregroundStyle(p.fg2) }
                        if let d = n.detail.string { Text(d).font(.ui(15)).foregroundStyle(p.fg3) }
                        if n.busy.bool { Late { Waiting() } }
                        if n.start.bool { Button(n.show.bool ? "Show" : "Start") { if n.show.bool { go("select", v.device.id.str) } else { go("boot") } }.buttonStyle(Press(kind: .ink, wide: false)) }
                        if n.retry.bool { Button("Try again") { glass?.watch() }.buttonStyle(Press(kind: .quiet, wide: false)) }
                    }.multilineTextAlignment(.center).padding(40)
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                .onChange(of: "\(v.device.id.str)\(on)") { glass?.clear(); drawn = false; if on { glass?.watch() } else { _ = glass?.resignFirstResponder() } }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    VStack(spacing: 8) {
                        ToastView()
                        if let t = v.taken.string { HStack { VStack(alignment: .leading, spacing: 1) { Text(t).foregroundStyle(p.fg2); Text("Taking control closes its apps").foregroundStyle(p.fg3) }.font(.ui(14)); Spacer(); Button("Take control") { go("take_control") }.font(.ui(15, .medium)).foregroundStyle(p.accentText) }.padding(.horizontal, 18).padding(.vertical, 9).pane(24) }
                        if on { HStack(spacing: 4) {
                            tool("circle", "Home") { glass?.button("home") }.disabled(v.noButtons.bool); tool("lock", "Lock") { glass?.button("lock") }.disabled(v.noButtons.bool)
                            tool(typing ? "keyboard.chevron.compact.down" : "keyboard", "Keyboard") { if typing { _ = glass?.resignFirstResponder() } else { _ = glass?.becomeFirstResponder() } }
                        }.padding(.horizontal, 6).pane() }
                    }.padding(.horizontal, 12).padding(.vertical, 8)
                }
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        Menu { ForEach(v.devices.list, id: \.id.str) { d in Button { go(d.up.bool ? "select" : "boot", d.id.str) } label: { MenuLine(d.name.str, d.detail.string, d.on.bool ? "checkmark" : nil) } } } label: { VStack(spacing: 1) { HStack(spacing: 5) { Text(v.device.name.string ?? "Simulator").font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1); if v.devices.list.count > 1 { Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(p.fg3) } }; if let a = v.away.string { Text(a).font(.ui(12.5)).foregroundStyle(p.warn).lineLimit(1) } else if v.agent.bool { Text("Agent is using this").font(.ui(12.5)).foregroundStyle(p.accentText) } } }.disabled(v.devices.list.count < 2)
                    }
                    if on { ToolbarItem(placement: .topBarTrailing) { Menu { Button("Shut down", systemImage: "power", role: .destructive) { go("shutdown") } } label: { Image(systemName: "ellipsis") }.accessibilityLabel("Simulator actions") } }
                }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline)
    }
    private func tool(_ i: String, _ l: String, _ f: @escaping () -> Void) -> some View { Button(action: f) { Image(systemName: i).font(.system(size: 17, weight: .medium)).foregroundStyle(p.fg).frame(width: 58, height: 48).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel(l) }
}
