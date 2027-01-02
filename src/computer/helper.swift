// Cavvy Computer Use: reads and uses other apps' windows for Cavvy's computer tools, in the background: the user's
// pointer, front app and typing stay theirs. Its own small app, so macOS's two permissions (device control, screen
// recording) are given to it and not to Cavvy, whose every child process would have them.
//
// Commands come in as JSON lines with an id, answers go out the same way. One at a time, in order.
//
// How input reaches an app that isn't in front (measured on macOS 27, AppKit and Chromium):
// - Accessibility actions (press, set a value, select) need nothing.
// - Events posted to the process reach it, but a window that isn't key ignores a first click, and a shortcut. So the
//   app alone is told that its window is active and key (SkyLight event records), then sent the event. The window
//   server isn't told: the user's front app stays in front and keeps the keyboard.
// - When the app is the one the user has in front, that would move their typing to the agent's window. So
//   accessibility actions come first there, and events wait for a pause in the user's input, make the window main
//   for as long as they take, and give the user's window back.

import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit
import Security

struct Failure: Error { let message: String; init(_ m: String) { message = m } }

// MARK: Its own identity

/// Starts itself again as its own responsible process: macOS then asks its permissions of this app, not of Cavvy.
func ownIdentity() {
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    guard getenv("CAVVY_COMPUTER_OWN") == nil, let f = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { return }
    setenv("CAVVY_COMPUTER_OWN", "1", 1)
    var attr: posix_spawnattr_t?
    posix_spawnattr_init(&attr)
    posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETEXEC))
    _ = unsafeBitCast(f, to: Disclaim.self)(&attr, 1)
    var size: UInt32 = 0
    _NSGetExecutablePath(nil, &size)
    var path = [CChar](repeating: 0, count: Int(size) + 1)
    _NSGetExecutablePath(&path, &size)
    var argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    var pid: pid_t = 0
    posix_spawn(&pid, path, nil, &attr, &argv, environ)
    // Only reached when it couldn't: it goes on as it is, and says which permissions it lacks.
}

/// Whether Cavvy started it. A build signed with a certificate serves only a Cavvy signed with the same one, and not
/// one started as a plain Bun, which runs any script: other programs don't get the user's permissions through it.
func startedByCavvy() -> Bool {
    #if CAVVY_DEV_HELPER
    return true
    #else
    func signing(_ code: SecCode?) -> (id: String, leaf: Data)? {
        guard let code else { return nil }
        var still: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopyStaticCode(code, [], &still) == errSecSuccess, let still,
              SecCodeCopySigningInformation(still, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess, let d = info as? [String: Any],
              let id = d[kSecCodeInfoIdentifier as String] as? String, let certs = d[kSecCodeInfoCertificates as String] as? [SecCertificate], let leaf = certs.first else { return nil }
        return (id, SecCertificateCopyData(leaf) as Data)
    }
    var me: SecCode?
    SecCodeCopySelf([], &me)
    // Built on this machine without a certificate: there's nothing to tell Cavvy by.
    guard let own = signing(me) else { return true }
    let parent = getppid()
    var code: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid: parent] as CFDictionary, [], &code) == errSecSuccess, let code,
          SecCodeCheckValidity(code, [], nil) == errSecSuccess, let theirs = signing(code), theirs.leaf == own.leaf, theirs.id == "dev.cavvy.desktop.server" else { return false }
    var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, parent]
    var size = 0
    guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 0 else { return false }
    var buf = [UInt8](repeating: 0, count: size)
    guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0 else { return false }
    return Data(buf[0..<size]).range(of: Data("\0BUN_BE_BUN=".utf8)) == nil
    #endif
}

// MARK: What macOS doesn't offer publicly

enum Sky {
    static let lib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
    static func sym<T>(_ n: String, _ t: T.Type) -> T? { (dlsym(lib, n) ?? dlsym(UnsafeMutableRawPointer(bitPattern: -2), n)).map { unsafeBitCast($0, to: t) } }
    static let post = sym("SLEventPostToPid", (@convention(c) (pid_t, CGEvent) -> Void).self)
    static let record = sym("SLPSPostEventRecordTo", (@convention(c) (UnsafeRawPointer, UnsafeRawPointer) -> Int32).self)
    static let psn = sym("GetProcessForPID", (@convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32).self)
    static let front = sym("_SLPSGetFrontProcess", (@convention(c) (UnsafeMutableRawPointer) -> Int32).self)
    static let setFront = sym("_SLPSSetFrontProcessWithOptions", (@convention(c) (UnsafeRawPointer, UInt32, UInt32) -> Int32).self)
    static let pidOf = sym("GetProcessPID", (@convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> Int32).self)
    static let takeKeys = sym("SLPSStealKeyFocus", (@convention(c) (UnsafeRawPointer) -> Int32).self)
    static let leaveKeys = sym("SLPSReleaseKeyFocus", (@convention(c) (UnsafeRawPointer) -> Int32).self)
    static let keysAt = sym("SLPSGetKeyFocusProcess", (@convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Int32).self)
    static let windowOf = sym("_AXUIElementGetWindow", (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)
    static let windowPoint = sym("CGEventSetWindowLocation", (@convention(c) (CGEvent, CGPoint) -> Void).self)

    static func frontPid() -> pid_t {
        var p = [UInt8](repeating: 0, count: 8)
        var pid: pid_t = 0
        if let front, let pidOf, front(&p) == 0, pidOf(p, &pid) == 0 { return pid }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    }

    /// Who gets what the user types: the front app, but for an open menu, which takes the keyboard to its own app.
    static func keysPid() -> pid_t {
        var p = [UInt8](repeating: 0, count: 64), more = [UInt8](repeating: 0, count: 64)
        var pid: pid_t = 0
        if let keysAt, let pidOf, keysAt(&p, &more) == 0, pidOf(p, &pid) == 0 { return pid }
        return 0
    }

    static func bringFront(_ pid: pid_t) {
        var p = [UInt8](repeating: 0, count: 8)
        guard let psn, let setFront, psn(pid, &p) == 0 else { return }
        _ = setFront(p, 0, 0x400)
    }
}

// MARK: Accessibility

func attr(_ e: AXUIElement, _ a: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ a: String) -> String? { attr(e, a) as? String }
func elements(_ e: AXUIElement, _ a: String) -> [AXUIElement] { attr(e, a) as? [AXUIElement] ?? [] }
func element(_ e: AXUIElement, _ a: String) -> AXUIElement? {
    guard let v = attr(e, a), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}
func point(_ v: AnyObject?) -> CGPoint? { var p = CGPoint.zero; guard let v, CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetValue(v as! AXValue, .cgPoint, &p) else { return nil }; return p }
func size(_ v: AnyObject?) -> CGSize? { var s = CGSize.zero; guard let v, CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetValue(v as! AXValue, .cgSize, &s) else { return nil }; return s }
func frame(_ e: AXUIElement) -> CGRect? { guard let p = point(attr(e, "AXPosition")), let s = size(attr(e, "AXSize")) else { return nil }; return CGRect(origin: p, size: s) }
func settable(_ e: AXUIElement, _ a: String) -> Bool { var b: DarwinBoolean = false; return AXUIElementIsAttributeSettable(e, a as CFString, &b) == .success && b.boolValue }
@discardableResult func set(_ e: AXUIElement, _ a: String, _ v: CFTypeRef) -> Bool { AXUIElementSetAttributeValue(e, a as CFString, v) == .success }
func actions(_ e: AXUIElement) -> [String] { var n: CFArray?; return AXUIElementCopyActionNames(e, &n) == .success ? n as? [String] ?? [] : [] }
func windowId(_ e: AXUIElement) -> CGWindowID { var w: CGWindowID = 0; _ = Sky.windowOf?(e, &w); return w }
func pause(_ ms: Int) { usleep(UInt32(ms) * 1000) }

let TEXT_ROLES: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]
let WRAPPERS: Set<String> = ["AXGroup", "AXUnknown", "AXLayoutArea", "AXLayoutItem", "AXSplitGroup", "AXGenericElement", "AXSection", "AXScrollArea", "AXHostingView"]

/// What a ref stands for: the element, and what it was, to tell when it has become something else.
struct Known { let element: AXUIElement; let role: String; let label: String; var window: CGWindowID = 0 }

/// An element as a dictionary's key: the same one keeps its ref from one outline to the next.
struct Same: Hashable {
    let e: AXUIElement
    static func == (a: Same, b: Same) -> Bool { CFEqual(a.e, b.e) }
    func hash(into h: inout Hasher) { h.combine(CFHash(e)) }
}

/// Where the user's own clicks, scrolls and keys go, counted: never which keys. An agent stops when they're for its
/// window. What the helper sends is marked as its own.
enum Hands {
    static let ours: Int64 = 0x6361_7676
    private static let lock = NSLock()
    private static var windows: [Int: Int] = [:]
    private static var keys: [pid_t: Int] = [:]
    private static var tap: CFMachPort?

    static func counts(_ window: CGWindowID, _ pid: pid_t) -> (clicks: Int, keys: Int) {
        lock.lock()
        defer { lock.unlock() }
        return (windows[Int(window)] ?? 0, keys[pid] ?? 0)
    }

    /// Listening only, where macOS has settled which app and window each event is for.
    static func watch() {
        if tap != nil { return }
        let kinds: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown]
        let mask = kinds.reduce(CGEventMask(0)) { $0 | CGEventMask(1) << CGEventMask($1.rawValue) }
        tap = CGEvent.tapCreate(tap: .cgAnnotatedSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, e, _ in
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { if let t = Hands.tap { CGEvent.tapEnable(tap: t, enable: true) } } else if e.getIntegerValueField(.eventSourceUserData) != Hands.ours {
                Hands.lock.lock()
                if type == .keyDown { Hands.keys[pid_t(truncatingIfNeeded: e.getIntegerValueField(.eventTargetUnixProcessID)), default: 0] += 1 } else {
                    if Hands.windows.count > 2000 { Hands.windows.removeAll() }
                    Hands.windows[Int(e.getIntegerValueField(CGEventField(rawValue: 91)!)), default: 0] += 1
                }
                Hands.lock.unlock()
            }
            return Unmanaged.passUnretained(e)
        }, userInfo: nil)
        guard let tap else { return }
        CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    }
}

final class App {
    let pid: pid_t
    let ax: AXUIElement
    var web = false
    /// A browser on Chrome's engine, which gives its pages only to a screen reader; whether it's been told there is one.
    var chrome = false
    var told = false
    /// Its pages are drawn by Chrome's engine: a browser, or an Electron app.
    var blink: Bool { web || chrome }
    var used = Date()
    /// Any browser: Cavvy's own page can be open in it.
    var browser = false
    init(_ pid: pid_t) {
        self.pid = pid
        ax = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(ax, 3)
    }
    var windows: [AXUIElement] {
        let here = elements(ax, "AXWindows").filter { windowId($0) != 0 }
        return here + elsewhere(than: Set(here.map(windowId)))
    }

    private var away: [CGWindowID: AXUIElement] = [:]
    private var sought: [CGWindowID: Date] = [:]
    /// Its windows on other desktops, as when the user is in a full-screen app: macOS lists only those on the one in view.
    /// These are found by trying the numbers apps give their elements, once for each, a fifth of a second at most.
    private func elsewhere(than here: Set<CGWindowID>) -> [AXUIElement] {
        guard let make = Sky.sym("_AXUIElementCreateWithRemoteToken", (@convention(c) (CFData) -> Unmanaged<AXUIElement>?).self), let me = Sky.sym("SLSMainConnectionID", (@convention(c) () -> Int32).self),
              let spaces = Sky.sym("SLSCopySpacesForWindows", (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self) else { return [] }
        let all = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let mine = all.filter { $0[kCGWindowOwnerPID as String] as? Int == Int(pid) }
        let ids = mine.compactMap { w -> CGWindowID? in
            guard w[kCGWindowLayer as String] as? Int == 0, w[kCGWindowIsOnscreen as String] as? Bool != true, let n = w[kCGWindowNumber as String] as? Int, !here.contains(CGWindowID(n)) else { return nil }
            // An app keeps windows it isn't showing anywhere too.
            return (spaces(me(), 7, [NSNumber(value: n)] as CFArray)?.takeRetainedValue() as? [Any])?.isEmpty == false ? CGWindowID(n) : nil
        }
        // Kept while it's in view: the user may go back.
        let still = Set(mine.compactMap { $0[kCGWindowNumber as String] as? Int }.map { CGWindowID($0) })
        away = away.filter { still.contains($0.key) && windowId($0.value) == $0.key }
        var missing = Set(ids.filter { away[$0] == nil && Date().timeIntervalSince(sought[$0] ?? .distantPast) > 10 })
        if !missing.isEmpty {
            for id in missing { sought[id] = Date() }
            var token = Data(count: 20)
            token.withUnsafeMutableBytes { $0.storeBytes(of: pid, as: Int32.self); $0.storeBytes(of: 0x636F_636F, toByteOffset: 8, as: Int32.self) }
            let until = Date().addingTimeInterval(0.2)
            for n in UInt32(0)..<4000 {
                if missing.isEmpty || Date() > until { break }
                token.withUnsafeMutableBytes { $0.storeBytes(of: n, toByteOffset: 12, as: UInt32.self) }
                guard let e = make(token as CFData)?.takeRetainedValue(), str(e, "AXRole") == "AXWindow", missing.remove(windowId(e)) != nil else { continue }
                away[windowId(e)] = e
                sought[windowId(e)] = nil
            }
        }
        return ids.compactMap { away[$0] }
    }
}

final class Helper {
    var apps: [pid_t: App] = [:]
    /// Refs by session and app, those of its last outline there only: one is never good for another app than its own.
    struct Place: Hashable { let session: String; let pid: pid_t }
    var refs: [Place: [String: Known]] = [:]
    var names: [Place: [Same: String]] = [:]
    /// Those of parts read by their ref, out of view too: good until the element is gone.
    var parts: [Place: [String: Known]] = [:]
    var nextRef = 0
    /// The app that has been told its window is active, though it isn't in front.
    var told: (pid: pid_t, window: CGWindowID)?
    /// The windows that were above the app's when an action on it began.
    var shut = false
    var covered: (pid: pid_t, above: [(id: CGWindowID, pid: pid_t)])?
    let source: CGEventSource? = {
        let s = CGEventSource(stateID: .privateState)
        s?.userData = Hands.ours
        return s
    }()

    /// Commands the user stopped, by id: sessions share the helper, and only the one that was stopped is.
    private let stopping = NSLock()
    private var stopped: Set<Int> = []
    var current = 0
    var cancelled: Bool {
        stopping.lock()
        defer { stopping.unlock() }
        return stopped.contains(current)
    }
    func stop(_ id: Int, _ on: Bool = true) {
        stopping.lock()
        defer { stopping.unlock() }
        if on { stopped.insert(id) } else { stopped.remove(id) }
    }

    /// How much the user had used each window when a session last read it, and the keys counted for each window so far.
    var looked: [String: [CGWindowID: Int]] = [:]
    var typed: [CGWindowID: (counted: Int, seen: Int)] = [:]
    /// What an action under way checks: the user hasn't taken its window up.
    var mine: (app: App, window: AXUIElement, uses: Int)?
    /// Windows moved a little to show past another, by session: put back at its turn's end.
    var shifted: [String: [(window: AXUIElement, from: CGPoint, to: CGPoint)]] = [:]

    func app(_ pid: pid_t) throws -> App {
        guard let running = NSRunningApplication(processIdentifier: pid), !running.isTerminated else { apps[pid] = nil; throw Failure("The app has quit.") }
        if let a = apps[pid] { return a }
        let a = App(pid)
        apps[pid] = a
        Hands.watch()
        // Electron and Chrome build their pages' tree only once something asks for it this way.
        if set(a.ax, "AXManualAccessibility", kCFBooleanTrue) { a.web = true; pause(500) }
        a.chrome = chrome(running)
        if #available(macOS 12.0, *), let url = running.bundleURL?.standardizedFileURL { a.browser = a.chrome || NSWorkspace.shared.urlsForApplications(toOpen: URL(string: "http://127.0.0.1")!).contains { $0.standardizedFileURL == url } }
        return a
    }

    // MARK: Browsers

    /// Whether it's Chrome or a browser built like it, and not an Electron app: by the engine's own crash handler.
    func chrome(_ r: NSRunningApplication) -> Bool {
        guard let dir = r.bundleURL?.appendingPathComponent("Contents/Frameworks") else { return false }
        func list(_ u: URL) -> [String] { (try? FileManager.default.contentsOfDirectory(atPath: u.path)) ?? [] }
        return list(dir).contains { name in
            guard name.hasSuffix(".framework"), !name.hasPrefix("Electron") else { return false }
            let versions = dir.appendingPathComponent(name).appendingPathComponent("Versions")
            return list(versions).contains { FileManager.default.fileExists(atPath: versions.appendingPathComponent($0).appendingPathComponent("Helpers/chrome_crashpad_handler").path) }
        }
    }

    func page(_ e: AXUIElement, _ depth: Int = 0) -> AXUIElement? {
        if str(e, "AXRole") == "AXWebArea" { return e }
        if depth > 12 { return nil }
        for k in elements(e, "AXChildren") { if let p = page(k, depth + 1) { return p } }
        return nil
    }

    /// Chrome keeps a page's contents to itself until it's told a screen reader is there. That costs it work on every
    /// page, so it's told there's none again once agents have left it alone (hidePages). VoiceOver's own is left alone.
    func showPages(_ a: App, _ w: AXUIElement) {
        a.used = Date()
        guard a.chrome, !a.told, !NSWorkspace.shared.isVoiceOverEnabled, attr(a.ax, "AXEnhancedUserInterface") as? Bool != true else { return }
        set(a.ax, "AXEnhancedUserInterface", kCFBooleanTrue)
        a.told = true
        for _ in 0..<35 where !cancelled {
            rest(100)
            guard let p = page(w), !elements(p, "AXChildren").isEmpty else { continue }
            // The rest of the page follows its first part by a moment: until it stops growing.
            var had = 0
            for _ in 0..<8 where !cancelled {
                rest(60)
                let has = count(p, 400)
                if has == had { return }
                had = has
            }
            return
        }
    }

    /// How many elements it has in it, up to `most`.
    func count(_ e: AXUIElement, _ most: Int) -> Int {
        var n = 1
        for k in elements(e, "AXChildren") { if n >= most { return n }; n += count(k, most - n) }
        return n
    }

    func hidePages(_ idle: TimeInterval = 0) {
        for a in apps.values where a.told && Date().timeIntervalSince(a.used) >= idle {
            a.told = false
            if !NSWorkspace.shared.isVoiceOverEnabled { set(a.ax, "AXEnhancedUserInterface", kCFBooleanFalse) }
        }
    }

    private var loaders: [CGWindowID: [AXUIElement]] = [:]
    /// What Chrome's Reload button says it does: something else while a page is on its way (Stop), in any language.
    func loading(_ a: App, _ w: AXUIElement) -> String? {
        guard a.chrome else { return nil }
        // Its text in a page's own way, and as Chrome's older toolbar has it.
        func says(_ e: AXUIElement) -> String? {
            if let h = str(e, "AXHelp"), !h.isEmpty { return h }
            guard let d = attr(e, "AXCustomContent") as? Data, let p = try? PropertyListSerialization.propertyList(from: d, format: nil) as? [String: Any], let o = p["$objects"] as? [Any] else { return nil }
            let words = o.compactMap { $0 as? String }.filter { !$0.hasPrefix("$") && !$0.hasPrefix("NS") && !$0.hasPrefix("AX") }
            return words.isEmpty ? nil : words.joined(separator: " ")
        }
        let id = windowId(w)
        if let known = loaders[id], known.contains(where: { str($0, "AXRole") != nil }) { return known.compactMap(says).joined(separator: "\n") }
        var found: [AXUIElement] = []
        func seek(_ e: AXUIElement, _ depth: Int) {
            let role = str(e, "AXRole") ?? ""
            if ["AXButton", "AXPopUpButton"].contains(role) {
                let c = attr(e, "AXDOMClassList") as? [String] ?? []
                if c.contains("ReloadButton") || c.contains("iph-visual-target") { found.append(e) }
                return
            }
            // A page's own, not one the toolbar is drawn as.
            if depth > 14 || role == "AXTabGroup" || (role == "AXWebArea" && !bar) { return }
            let was = bar
            if role == "AXToolbar" { bar = true }
            defer { bar = was }
            for k in elements(e, "AXChildren") { seek(k, depth + 1) }
        }
        var bar = false
        seek(w, 0)
        if loaders.count > 40 { loaders = [:] }
        loaders[id] = found
        return found.isEmpty ? nil : found.compactMap(says).joined(separator: "\n")
    }

    /// The app's window that lies over the whole of `w`, if one does.
    func over(_ a: App, _ w: AXUIElement) -> CGRect? {
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        guard let me = frame(w) else { return nil }
        for o in all where o[kCGWindowOwnerPID as String] as? Int == Int(a.pid) && o[kCGWindowLayer as String] as? Int == 0 {
            if o[kCGWindowNumber as String] as? Int == Int(windowId(w)) { return nil }
            if let b = o[kCGWindowBounds as String] as? NSDictionary, let f = CGRect(dictionaryRepresentation: b), f.contains(me) { return f }
        }
        return nil
    }

    /// Chrome stops drawing a page whose window lies wholly under another of its own. Behind the user's app, the agent's
    /// becomes the browser's first; beside the user in the browser, it's moved until a strip of it shows. True when
    /// neither did it (theirs fills the screen).
    func uncover(_ session: String, _ a: App, _ w: AXUIElement) -> Bool {
        guard a.chrome, let f = over(a, w), let me = frame(w) else { return false }
        if Sky.frontPid() != a.pid {
            set(w, "AXMain", kCFBooleanTrue)
            for _ in 0..<20 where over(a, w) != nil { rest(20) }
        } else {
            let strip: CGFloat = 36, top = NSScreen.screens.first?.frame.maxY ?? 0
            let screens = NSScreen.screens.map { CGRect(x: $0.frame.minX, y: top - $0.frame.maxY, width: $0.frame.width, height: $0.frame.height) }
            guard let s = screens.first(where: { $0.contains(CGPoint(x: f.midX, y: f.midY)) }) else { return true }
            var to = me.origin
            if f.maxX + strip <= s.maxX { to.x = f.maxX + strip - me.width } else if f.minX - strip >= s.minX { to.x = f.minX - strip } else if f.maxY + strip <= s.maxY { to.y = f.maxY + strip - me.height } else { return true }
            guard let v = AXValueCreate(.cgPoint, &to), set(w, "AXPosition", v) else { return true }
            shifted[session, default: []].append((w, me.origin, to))
        }
        // Until it's drawn again.
        rest(400)
        return over(a, w) != nil
    }

    /// The windows moved for a session go back, but for one the user has moved since.
    func unshift(_ session: String) {
        for s in (shifted.removeValue(forKey: session) ?? []).reversed() {
            var from = s.from
            if let now = frame(s.window)?.origin, abs(now.x - s.to.x) < 2, abs(now.y - s.to.y) < 2, let v = AXValueCreate(.cgPoint, &from) { set(s.window, "AXPosition", v) }
        }
    }

    /// Cavvy's own page (`cavvy gui`) in a browser: where the user answers agents and stops them.
    func cavvys(_ a: App, _ w: AXUIElement) -> Bool {
        a.browser && (str(w, "AXTitle") ?? "").range(of: #"(^|^\(\d+\) | · )Cavvy($| [-–—] )"#, options: .regularExpression) != nil
    }

    // MARK: The user in the agent's window

    /// How much the user has used this window: clicks and scrolls in it, and keys typed while it's the app's own.
    func uses(_ a: App, _ w: AXUIElement) -> Int {
        let id = windowId(w), now = Hands.counts(id, a.pid)
        var t = typed[id] ?? (0, now.keys)
        if now.keys != t.seen, element(a.ax, "AXFocusedWindow").map(windowId) == id { t.counted += now.keys - t.seen }
        t.seen = now.keys
        typed[id] = t
        return now.clicks + t.counted
    }

    /// Stops an action whose window the user has taken up since the agent read it.
    func stillMine(begun: Bool = false) throws {
        if let m = mine, uses(m.app, m.window) != m.uses { throw Failure(begun ? "USER_STOPPED" : "USER_USED") }
    }

    // MARK: Windows

    func window(_ a: App, _ id: CGWindowID?) throws -> AXUIElement {
        var all = a.windows
        if let id, id != 0 {
            guard let w = all.first(where: { windowId($0) == id }) else { throw Failure("That window is gone.") }
            if cavvys(a, w) { throw Failure("CAVVY_PAGE") }
            return w
        }
        if let w = element(a.ax, "AXFocusedWindow"), windowId(w) != 0, !cavvys(a, w) { return w }
        if let w = element(a.ax, "AXMainWindow"), windowId(w) != 0, !cavvys(a, w) { return w }
        let others = all.filter { !cavvys(a, $0) }
        if others.isEmpty, !all.isEmpty { throw Failure("CAVVY_PAGE") }
        all = others
        guard let w = all.first(where: { str($0, "AXSubrole") == "AXStandardWindow" }) ?? all.first else { throw Failure("NO_WINDOW") }
        return w
    }

    func windowList(_ a: App) -> [[String: Any]] {
        a.windows.filter { !cavvys(a, $0) }.map { ["id": Int(windowId($0)), "title": str($0, "AXTitle") ?? "", "minimized": attr($0, "AXMinimized") as? Bool ?? false] }
    }

    // MARK: Reading

    static let ATTRS = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXPlaceholderValue", "AXEnabled", "AXFocused", "AXSelected", "AXPosition", "AXSize", "AXExpanded"]

    struct Read {
        var nodes: [[String: Any]] = []
        var known: [String: Known] = [:]
        let before: [Same: String]
        var names: [Same: String] = [:]
        var hidden = 0
        var cut = false
        let until: Date
        let origin: CGPoint
        let limit: Int
        /// Chrome's engine: its own dropdowns are told from a page's menu buttons another way than WebKit's.
        let web: Bool
        /// Text looked for in what's scrolled out of view too, and where the first of it is.
        var find = ""
        var found: [String: Any]?
        var looks = 1500
        /// The window it's of.
        var window: CGWindowID = 0
        /// The largest page in it.
        var page: (element: AXUIElement, area: CGFloat)?
        /// What has more out of view (a ref, or "" for the window), and which way.
        var off: [String: Set<String>] = [:]
    }

    /// Whether a page's button opens something the page draws itself: a menu, a list. Its own dropdown (a select) has the
    /// chosen item in it on Chrome's engine, and a value on WebKit, where the other has neither.
    func opensOwn(_ e: AXUIElement, web: Bool) -> Bool {
        guard attr(e, "AXDOMClassList") != nil else { return false }
        return web ? !elements(e, "AXChildren").contains { str($0, "AXRole") == "AXMenuItem" } : (str(e, "AXValue") ?? "").isEmpty
    }

    /// The first text in an element that has what's looked for.
    func seek(_ e: AXUIElement, _ out: inout Read, _ level: Int = 0) -> String? {
        if level > 40 || out.looks <= 0 || Date() > out.until { return nil }
        out.looks -= 1
        if guarding != nil { onGuard() }
        if str(e, "AXSubrole") != "AXSecureTextField" { for a in ["AXTitle", "AXDescription", "AXValue"] { if let t = str(e, a), t.range(of: out.find, options: .caseInsensitive) != nil { return t } } }
        for k in elements(e, "AXChildren") { if let t = seek(k, &out, level + 1) { return t } }
        return nil
    }

    /// `within`: the nearest thing around it with a ref that isn't a row or cell.
    func read(_ e: AXUIElement, _ out: inout Read, depth: Int, clip: CGRect, parentLabel: String, within: String = "", level: Int = 0) {
        if out.cut || level > 80 { return }
        if guarding != nil { onGuard() }
        if out.nodes.count >= out.limit || Date() > out.until { out.cut = true; return }
        var raw: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(e, Helper.ATTRS as CFArray, AXCopyMultipleAttributeOptions(), &raw) == .success, let v = raw as? [AnyObject], v.count == Helper.ATTRS.count else { return }
        let role = v[0] as? String ?? "AXUnknown"
        let sub = v[1] as? String ?? ""
        if role == "AXScrollBar" || role == "AXSplitter" || role == "AXValueIndicator" || role == "AXMenuBar" { return }
        let secure = sub == "AXSecureTextField"
        var label = [v[2], v[3]].compactMap { $0 as? String }.first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
        let isText = TEXT_ROLES.contains(role)
        var value = ""
        if let s = v[4] as? String { value = s } else if let n = v[4] as? NSNumber { value = n.stringValue }
        if label.isEmpty, isText || role == "AXPopUpButton" || role == "AXSlider" || role == "AXCheckBox", let t = element(e, "AXTitleUIElement") { label = str(t, "AXValue") ?? str(t, "AXTitle") ?? "" }
        if label.isEmpty, isText { label = v[5] as? String ?? "" }
        if role == "AXStaticText", label.isEmpty || !value.isEmpty { label = value; value = "" }
        let p = point(v[9]), s = size(v[10])
        let rect = p.flatMap { p in s.map { CGRect(origin: p, size: $0) } }
        var inner = clip
        if let rect, rect.width > 0, rect.height > 0 {
            let seen = rect.intersection(clip)
            // A menu opens outside its window.
            if (seen.isNull || seen.width < 1 || seen.height < 1), role != "AXMenu", role != "AXMenuItem" {
                out.hidden += 1
                let side = rect.minY >= clip.maxY ? "down" : rect.maxY <= clip.minY ? "up" : rect.minX >= clip.maxX ? "right" : "left"
                // A pixel or none: text for screen readers alone.
                if rect.width > 1, rect.height > 1 { out.off[within, default: []].insert(side) }
                if !out.find.isEmpty, out.found == nil, let t = seek(e, &out) { out.found = ["in": within, "side": side, "text": String(t.prefix(200))] }
                return
            }
            if !clip.isInfinite, role == "AXScrollArea" || role == "AXWebArea" || role == "AXWindow" || role == "AXSheet" { inner = seen }
            if role == "AXMenu" { inner = .infinite }
        }
        if role == "AXWebArea", let rect, rect.width * rect.height > out.page?.area ?? 0 { out.page = (e, rect.width * rect.height) }
        let enabled = v[6] as? Bool ?? true, focused = v[7] as? Bool ?? false
        let wrapper = WRAPPERS.contains(role) && label.isEmpty
        let repeats = role == "AXStaticText" && (label.isEmpty || label == parentLabel)
        let unnamed = (role == "AXImage" || role == "AXHeading") && label.isEmpty
        var next = depth, within = within
        if !wrapper && !repeats && !unnamed && role != "AXWebArea" {
            let same = Same(e: e)
            var ref = out.before[same] ?? ""
            if ref.isEmpty || out.known[ref] != nil { nextRef += 1; ref = "e\(nextRef)" }
            out.names[same] = ref
            out.known[ref] = Known(element: e, role: role, label: label, window: out.window)
            var n: [String: Any] = ["ref": ref, "role": role, "depth": depth]
            if !sub.isEmpty { n["sub"] = sub }
            if !label.isEmpty { n["label"] = String(label.prefix(400)) }
            if !value.isEmpty, !secure {
                // The part that was asked for says more of its own.
                let most = clip.isInfinite && level == 0 ? 8000 : 600
                n["value"] = String(value.prefix(most))
                if value.count > most { n["length"] = value.count }
            }
            if !enabled { n["disabled"] = true }
            if focused { n["focused"] = true }
            if v[8] as? Bool == true { n["selected"] = true }
            if let x = v[11] as? Bool { n["expanded"] = x }
            // Chrome says a password it filled in itself isn't there, until something on the page has been clicked.
            if secure { n["secure"] = true; if !value.isEmpty { n["filled"] = true } else if out.web, attr(e, "AXDOMClassList") != nil { n["unsure"] = true } }
            if role == "AXPopUpButton", opensOwn(e, web: out.web) { n["opens"] = true }
            if let rect { n["x"] = Int(rect.midX - out.origin.x); n["y"] = Int(rect.midY - out.origin.y) }
            out.nodes.append(n)
            next += 1
            if role != "AXRow", role != "AXCell" { within = ref }
        }
        // Only the rows that show, of a list that says which they are.
        var kids: [AXUIElement] = []
        if clip.isInfinite { if role == "AXTable" || role == "AXOutline" { kids = elements(e, "AXRows") } } else if role == "AXTable" || role == "AXOutline" { kids = elements(e, "AXVisibleRows") } else if role == "AXList" || role == "AXBrowser" { kids = elements(e, "AXVisibleChildren") }
        // It has more than those: which way, by the first and last that show.
        if !kids.isEmpty, !clip.isInfinite, role == "AXTable" || role == "AXOutline" {
            var total: CFIndex = 0
            if AXUIElementGetAttributeValueCount(e, "AXRows" as CFString, &total) == .success, total > kids.count {
                let first = attr(kids[0], "AXIndex") as? Int ?? 0, last = attr(kids[kids.count - 1], "AXIndex") as? Int ?? 0
                out.hidden += total - kids.count
                if first > 0 { out.off[within, default: []].insert("up") }
                if last < total - 1 { out.off[within, default: []].insert("down") }
                if !out.find.isEmpty, out.found == nil {
                    // Its own share of what's looked at: what comes after it is looked through all the same.
                    let looks = out.looks
                    defer { out.looks = looks }
                    out.looks = 1500
                    for (i, row) in elements(e, "AXRows").enumerated() where i < first || i > last { if let t = seek(row, &out) { out.found = ["in": within, "side": i < first ? "up" : "down", "text": String(t.prefix(200))]; break } }
                }
            }
        }
        if kids.isEmpty, !isText || role == "AXComboBox" { kids = elements(e, "AXChildren") }
        for k in kids { read(k, &out, depth: next, clip: inner, parentLabel: label, within: within, level: level + 1) }
    }

    func snapshot(_ c: [String: Any]) throws -> [String: Any] {
        let a = try app(pid(c))
        let session = c["session"] as? String ?? ""
        let w = try window(a, (c["window"] as? Int).map { CGWindowID($0) })
        try mark(session, w)
        showPages(a, w)
        let under = uncover(session, a, w)
        guard let f = frame(w) else { throw Failure("The window can't be read.") }
        let place = Place(session: session, pid: a.pid)
        // One part, in full: what's scrolled out of view too.
        if let ref = c["ref"] as? String {
            let k = try known(session, a, w, ref)
            let secure = str(k.element, "AXSubrole") == "AXSecureTextField"
            if !secure, !TEXT_ROLES.contains(k.role), k.role != "AXStaticText" {
                var out = Read(before: names[place] ?? [:], until: Date().addingTimeInterval(5), origin: f.origin, limit: 700, web: a.blink)
                out.window = windowId(w)
                read(k.element, &out, depth: 0, clip: .infinite, parentLabel: "")
                if out.nodes.count > 1 {
                    if parts[place, default: [:]].count > 3000 { parts[place] = [:] }
                    parts[place, default: [:]].merge(out.known) { $1 }
                    names[place, default: [:]].merge(out.names) { $1 }
                    return ["nodes": out.nodes, "cut": out.cut]
                }
            }
            let value = secure ? "" : str(k.element, "AXValue") ?? ""
            // What isn't a field has its text as its name.
            let text = value.isEmpty && !secure && !TEXT_ROLES.contains(k.role) ? k.label : value
            return ["text": String(text.prefix(30_000)), "length": text.count, "role": k.role, "label": k.label, "secure": secure, "filled": secure && !(str(k.element, "AXValue") ?? "").isEmpty]
        }
        // From here on, what the user does there is news to the agent.
        // `aim`: read only to act in, the agent isn't shown it.
        let n = uses(a, w), before = looked[session]?[windowId(w)]
        if before == nil || c["aim"] as? Bool != true { looked[session, default: [:]][windowId(w)] = n }
        var out = Read(before: names[place] ?? [:], until: Date().addingTimeInterval(5), origin: f.origin, limit: 700, web: a.blink)
        out.find = c["find"] as? String ?? ""
        out.window = windowId(w)
        for k in elements(w, "AXChildren") { read(k, &out, depth: 0, clip: f, parentLabel: "") }
        refs[place] = out.known
        names[place] = out.names
        let menus = element(a.ax, "AXMenuBar").map { elements($0, "AXChildren").dropFirst().compactMap { str($0, "AXTitle") } } ?? []
        return ["nodes": out.nodes, "hidden": out.hidden, "off": out.off.map { ["ref": $0.key, "sides": $0.value.sorted()] }, "found": out.found ?? [:], "cut": out.cut, "menus": Array(menus), "windows": windowList(a), "window": Int(windowId(w)), "title": str(w, "AXTitle") ?? "", "width": Int(f.width), "height": Int(f.height),
                "minimized": attr(w, "AXMinimized") as? Bool ?? false, "front": Sky.frontPid() == a.pid,
                "used": before != nil && before != n, "under": under].merging(news(session, a, w)) { $1 }.merging(out.page.map { ["page": Int(CFHash($0.element) % 1_000_000_007)] } ?? [:]) { $1 }
    }

    /// What a read says besides what's in the window, when there's something to say.
    func news(_ session: String, _ a: App, _ w: AXUIElement) -> [String: Any] {
        var r: [String: Any] = [:]
        if let l = loading(a, w) { r["reload"] = l }
        if shutFor == session { r["shut"] = true; shutFor = nil }
        return r
    }

    /// The element a ref stands for, if it's still that.
    func known(_ session: String, _ a: App, _ w: AXUIElement, _ ref: String) throws -> Known {
        let place = Place(session: session, pid: a.pid)
        guard let k = refs[place]?[ref] ?? parts[place]?[ref] else { throw Failure("STALE") }
        // Of the window it's used in: that's the one checked for the user's own use.
        guard k.window == 0 || k.window == windowId(w) else { throw Failure("STALE") }
        guard let role = str(k.element, "AXRole"), role == k.role else { throw Failure("STALE") }
        if !TEXT_ROLES.contains(role), !k.label.isEmpty {
            let now = [str(k.element, "AXTitle"), str(k.element, "AXDescription"), str(k.element, "AXValue")].compactMap { $0 }
            // Named by something else (a label beside it) it can't be checked this way.
            if now.contains(where: { !$0.isEmpty }), !now.contains(k.label), role != "AXPopUpButton", role != "AXSlider", role != "AXCheckBox" { throw Failure("STALE") }
        }
        return k
    }

    // MARK: The window's picture

    func screenshot(_ c: [String: Any]) throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else { throw Failure("NO_SCREEN") }
        guard #available(macOS 14.0, *) else { throw Failure("Screenshots need macOS 14 or later.") }
        let a = try app(pid(c))
        let w = try window(a, (c["window"] as? Int).map { CGWindowID($0) })
        if attr(w, "AXMinimized") as? Bool == true { throw Failure("The window is minimized: open the app to bring it back.") }
        let id = windowId(w)
        guard let f = frame(w) else { throw Failure("The window can't be read.") }
        try mark(c["session"] as? String ?? "", w)
        _ = uncover(c["session"] as? String ?? "", a, w)
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let sharpest = NSScreen.screens.filter { $0.frame.intersects(CGRect(x: f.minX, y: top - f.maxY, width: f.width, height: f.height)) }.map(\.backingScaleFactor).max() ?? 1
        // As sharp as its screen shows it, within what models take without scaling it down: places are in its pixels.
        let side = c["side"] as? Double ?? 1400, pixels = c["pixels"] as? Double ?? 1_150_000
        let scale = min(Double(sharpest), side / max(f.width, f.height, 1), (pixels / max(f.width * f.height, 1)).squareRoot())
        let done = DispatchSemaphore(value: 0)
        var image: CGImage?
        var failed: String?
        Task {
            defer { done.signal() }
            do {
                image = try await picture(of: id, f.size, scale)
                if image == nil { failed = "The window can't be captured." }
            } catch { failed = error.localizedDescription }
        }
        if done.wait(timeout: .now() + 10) == .timedOut { throw Failure("The screenshot took too long.") }
        guard let image, let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { throw Failure(failed ?? "The window couldn't be captured.") }
        return ["png": png.base64EncodedString(), "width": image.width, "height": image.height, "scale": scale]
    }

    #if CAVVY_DEV_HELPER
    /// A window with its marks, and nothing else that's on the screen: for looking at them while working on them.
    func look(_ c: [String: Any]) throws -> [String: Any] {
        guard #available(macOS 14.0, *), let f = frame(try window(app(pid(c)), nil)) else { throw Failure("no") }
        let done = DispatchSemaphore(value: 0), theirs = [try pid(c), getpid()]
        var why = "no picture"
        var image: CGImage?
        Task {
            defer { done.signal() }
            guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true), let d = content.displays.first(where: { $0.frame.contains(CGPoint(x: f.midX, y: f.midY)) }) else { return }
            let conf = SCStreamConfiguration(), area = f.insetBy(dx: -40, dy: -40).intersection(d.frame)
            conf.sourceRect = area.offsetBy(dx: -d.frame.minX, dy: -d.frame.minY)
            conf.width = Int(area.width * 2)
            conf.height = Int(area.height * 2)
            conf.showsCursor = false
            do { image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: d, including: content.windows.filter { theirs.contains($0.owningApplication?.processID ?? 0) }), configuration: conf) } catch { why = "\(error)" }
        }
        done.wait()
        guard let image, let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { throw Failure(why) }
        return ["png": png.base64EncodedString()]
    }
    #endif

    // MARK: Making a window take input

    func tell(_ pid: pid_t, _ window: CGWindowID, active: Bool) {
        var psn = [UInt8](repeating: 0, count: 8)
        guard let record = Sky.record, let get = Sky.psn, get(pid, &psn) == 0 else { return }
        func send(_ fill: (inout [UInt8]) -> Void) {
            var b = [UInt8](repeating: 0, count: 0xf8)
            b[0x04] = 0xf8
            withUnsafeBytes(of: window) { for i in 0..<4 { b[0x3c + i] = $0[i] } }
            fill(&b)
            _ = record(psn, b)
        }
        send { $0[0x08] = 0x0d; $0[0x8a] = active ? 1 : 2 }
        guard active else { return }
        pause(30)
        // Key: a press and release on the window that no view gets.
        for kind: UInt8 in [1, 2] { send { $0[0x08] = kind; $0[0x3a] = 0x10; for i in 0x20..<0x30 { $0[i] = 0xff } } }
        pause(40)
    }

    /// The app told its window was active is told it isn't any more, unless the user has brought it to the front since.
    func release() {
        guard let t = told else { return }
        told = nil
        if Sky.frontPid() != t.pid { tell(t.pid, t.window, active: false) }
    }

    /// Seconds since the user touched the keyboard, mouse or trackpad: what's posted to an app doesn't count.
    func idle() -> Double {
        #if CAVVY_DEV_HELPER
        if let s = getenv("CAVVY_DEV_IDLE"), let d = Double(String(cString: s)) { return d }
        #endif
        let kinds: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .leftMouseDragged, .scrollWheel, .flagsChanged]
        return kinds.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? 99
    }

    /// The user is changing apps by themselves: a click just now, or Command held (its Tab, a shortcut).
    func switching() -> Bool {
        CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseDown) < 0.5 || CGEventSource.flagsState(.hidSystemState).contains(.maskCommand)
    }

    /// The window the app takes as active; for a sheet, the one it's on.
    func active(_ a: App) -> CGWindowID? {
        guard let e = element(a.ax, "AXFocusedWindow") else { return nil }
        return str(e, "AXRole") == "AXWindow" ? windowId(e) : element(e, "AXParent").map(windowId) ?? windowId(e)
    }

    /// Runs `body` with the window taking the app's input, and leaves the user's own window and typing as they were.
    func holding(_ a: App, _ w: AXUIElement, _ body: () throws -> Void) throws {
        let id = windowId(w)
        func another() -> Bool { active(a).map { $0 != id } ?? false }
        if Sky.frontPid() != a.pid {
            if told?.pid != a.pid || told?.window != id || element(a.ax, "AXFocusedWindow").map(windowId) != id {
                if told?.pid != a.pid { release() }
                tell(a.pid, id, active: true)
                told = (a.pid, id)
                // The app takes that up in its own time, and what isn't sent as an event would be there before it.
                if another() { set(w, "AXMain", kCFBooleanTrue); for _ in 0..<15 where another() { pause(20) } }
            }
            try body()
            return
        }
        // The user is in this app.
        told = nil
        let until = Date().addingTimeInterval(8)
        while idle() < 0.8 {
            if cancelled { throw Failure("CANCELLED") }
            try stillMine()
            if Date() > until { throw Failure("USER_BUSY") }
            pause(100)
        }
        let theirs = element(a.ax, "AXFocusedWindow")
        guard let theirs, windowId(theirs) != id else { return try body() }
        defer {
            pause(60)
            set(theirs, "AXMain", kCFBooleanTrue)
            for _ in 0..<10 where element(a.ax, "AXFocusedWindow").map(windowId) != windowId(theirs) { pause(20) }
        }
        set(w, "AXMain", kCFBooleanTrue)
        for _ in 0..<15 where element(a.ax, "AXFocusedWindow").map(windowId) != id { pause(20) }
        guard element(a.ax, "AXFocusedWindow").map(windowId) == id else { throw Failure("The window didn't take the keyboard: nothing was done.") }
        try body()
    }

    /// The ordinary windows on screen, front to back, and whether the app has a menu open over them.
    func stack(_ pid: pid_t) -> (windows: [(id: CGWindowID, pid: pid_t)], menu: Bool) {
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var out: [(CGWindowID, pid_t)] = [], menu = false
        for w in all {
            guard let owner = w[kCGWindowOwnerPID as String] as? Int, let id = w[kCGWindowNumber as String] as? Int, let layer = w[kCGWindowLayer as String] as? Int else { continue }
            if owner == Int(getpid()) { continue }
            if layer == 0 { out.append((CGWindowID(id), pid_t(owner))) } else if layer >= 101, pid_t(owner) == pid { menu = true }
        }
        return (out, menu)
    }

    /// Opening a menu brings its window in front of others. Once the menu is closed, the windows that were above it are
    /// raised again, the backmost first. The user's front app's come before the others: another app's window goes right
    /// behind those when it's raised, so while they're below, it would stay below too (measured).
    /// `early`: before it's sure to have come up, so if it hasn't, what was above is kept for later.
    func restoreOrder(_ a: App, early: Bool = false) {
        guard let c = covered, c.pid == a.pid, !stack(a.pid).menu else { return }
        func below(_ id: CGWindowID) -> Bool {
            let w = stack(a.pid).windows
            guard let i = w.firstIndex(where: { $0.id == id }), let mine = w.firstIndex(where: { $0.pid == a.pid }) else { return false }
            return i > mine
        }
        let front = Sky.frontPid()
        if early, front == a.pid || switching() || !c.above.contains(where: { below($0.id) }) { return }
        covered = nil
        guard !switching(), front != a.pid else { return }
        let up = Array(c.above.reversed())
        for w in up.filter({ $0.pid == front }) + up.filter({ $0.pid != front }) where below(w.id) {
            let owner = AXUIElementCreateApplication(w.pid)
            AXUIElementSetMessagingTimeout(owner, 0.5)
            guard let e = elements(owner, "AXWindows").first(where: { windowId($0) == w.id }) else { continue }
            AXUIElementPerformAction(e, "AXRaise" as CFString)
            // Its app says yes before it's up, and the next one's place goes by it.
            for _ in 0..<12 where below(w.id) { pause(10) }
        }
    }

    /// Keeps the user's app in front, and their windows above, when what was done made the other one come forward.
    /// It can come a moment after: that's watched for (Guard) while the agent already reads what it did.
    func keepingFront(_ a: App, _ body: () throws -> Void) rethrows {
        let before = Sky.frontPid()
        if covered?.pid != a.pid { covered = (a.pid, Array(stack(a.pid).windows.prefix { $0.pid != a.pid })) }
        do { try body() } catch { restoreOrder(a); throw error }
        guard before != 0, before != a.pid else { return restoreOrder(a) }
        restoreOrder(a, early: true)
        guarding = Guard(app: a, before: before, left: 8, next: Date().addingTimeInterval(Helper.WATCH))
        later(Helper.WATCH) { self.watch() }
    }

    /// A pause with the user's app and keyboard watched over meanwhile.
    func rest(_ ms: Int) {
        let until = Date().addingTimeInterval(Double(ms) / 1000)
        while Date() < until { onGuard(); pause(min(20, max(1, Int(until.timeIntervalSinceNow * 1000)))) }
    }

    static let WATCH = 0.04
    struct Guard { let app: App; let before: pid_t; var left: Int; var next: Date; var tells: String? }
    /// The user's app and keyboard, watched over for a third of a second after an action.
    var guarding: Guard?
    /// Runs something on the queue commands run on, that many seconds later.
    var later: (Double, @escaping () -> Void) -> Void = { _, _ in }
    /// A menu on its way out, watched over with the rest.
    var fading: (menu: AXUIElement, until: Date)?
    /// The session whose action opened a menu that was closed only once the action had been answered: it's told with its next read.
    var shutFor: String?

    func watch() {
        guard guarding != nil else { return }
        onGuard()
        if guarding != nil { later(Helper.WATCH) { self.watch() } }
    }

    /// One look at whether the app has come forward or taken the keyboard, when it's time for one.
    func onGuard() {
        guard var g = guarding, Date() >= g.next else { return }
        let was = shut
        giveKeys(g.app)
        if shut, !was, let s = g.tells { shutFor = s }
        // A menu that was chosen from fades out for a third of a second, with the keyboard in it.
        if let f = fading {
            if !stack(g.app.pid).menu { fading = nil } else if Date() > f.until { fading = nil; close(g.app, f.menu) } else { g.left = max(g.left, 2) }
        }
        g.left -= 1
        g.next = Date().addingTimeInterval(Helper.WATCH)
        let came = Sky.frontPid() == g.app.pid
        // The user's own click or shortcut brought it there.
        if came, !switching() { Sky.bringFront(g.before) }
        if came || g.left <= 0 { guarding = nil; restoreOrder(g.app) } else { guarding = g }
    }

    /// Before something else is done: seen through for another app. For the same one a last look is enough, as what's
    /// done next has a watch of its own.
    @discardableResult func endGuard(_ next: pid_t = 0) -> Guard? {
        while let g = guarding {
            if fading != nil { pause(max(1, Int(g.next.timeIntervalSinceNow * 1000))); onGuard(); continue }
            if g.app.pid == next { guarding?.next = .distantPast; guarding?.left += 1 } else { pause(max(1, Int(g.next.timeIntervalSinceNow * 1000))) }
            onGuard()
            guard g.app.pid == next else { continue }
            // Sent back just now: until it is, it would pass for the app the user is in.
            if guarding == nil, !switching() { for _ in 0..<20 where Sky.frontPid() == next { pause(10) } }
            defer { guarding = nil }
            return guarding
        }
        return nil
    }

    // MARK: Events

    func post(_ e: CGEvent, _ a: App, _ window: CGWindowID, at p: CGPoint? = nil, in f: CGRect? = nil) {
        for field: UInt32 in [51, 91, 92] { if let k = CGEventField(rawValue: field) { e.setIntegerValueField(k, value: Int64(window)) } }
        if let p, let f { Sky.windowPoint?(e, CGPoint(x: p.x - f.minX, y: p.y - f.minY)) }
        if let post = Sky.post { post(a.pid, e) } else { e.postToPid(a.pid) }
    }

    func mouse(_ a: App, _ w: AXUIElement, _ p: CGPoint, button: CGMouseButton = .left, count: Int = 1, flags: CGEventFlags = []) throws {
        guard let f = frame(w), f.contains(p) else { throw Failure("That point is outside the window.") }
        let (down, up): (CGEventType, CGEventType) = button == .right ? (.rightMouseDown, .rightMouseUp) : (.leftMouseDown, .leftMouseUp)
        try holding(a, w) {
            for i in 1...count { for t in [down, up] {
                guard let e = CGEvent(mouseEventSource: source, mouseType: t, mouseCursorPosition: p, mouseButton: button) else { continue }
                e.setIntegerValueField(.mouseEventClickState, value: Int64(i))
                e.flags = flags
                post(e, a, windowId(w), at: p, in: f)
                pause(25)
            } }
        }
    }

    /// The keys held with another, pressed as a keyboard does: what passes keys on (a phone's screen) goes by them.
    static let HELD: [(CGEventFlags, CGKeyCode)] = [(.maskCommand, 55), (.maskControl, 59), (.maskAlternate, 58), (.maskShift, 56)]

    /// Between keys, in microseconds. What's typed into a field takes them faster (measured, none lost, also by a page
    /// that spends 6 ms on each); a phone's screen has a pace of its own.
    var pace: UInt32 = 4000

    func key(_ a: App, _ w: CGWindowID, _ code: CGKeyCode, _ flags: CGEventFlags = [], text: String? = nil) {
        var now: CGEventFlags = []
        func hold(_ k: CGKeyCode, _ down: Bool) {
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: k, keyDown: down) else { return }
            e.type = .flagsChanged
            e.flags = now
            post(e, a, w)
            usleep(pace)
        }
        let held = Helper.HELD.filter { flags.contains($0.0) }
        for (f, k) in held { now.insert(f); hold(k, true) }
        defer { for (f, k) in held.reversed() { now.remove(f); hold(k, false) } }
        for down in [true, false] {
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
            if let text { let u = Array(text.utf16); e.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u) }
            e.flags = flags
            post(e, a, w)
            usleep(pace)
        }
    }

    // MARK: Acting

    /// Shows the user that the session is at work in this window, and where in it, once its cursor has got there: a
    /// click is seen coming.
    func mark(_ session: String, _ w: AXUIElement, _ p: CGPoint? = nil, _ doing: String = "", press: Bool = false) throws {
        let id = windowId(w)
        var wait = 0.0
        DispatchQueue.main.sync {
            Marks.shared.on(session, id)
            if let p { wait = Marks.shared.at(session, p, doing, press: press) }
        }
        let until = Date().addingTimeInterval(wait)
        while Date() < until {
            if cancelled { throw Failure("CANCELLED") }
            pause(10)
        }
    }

    /// The middle of what shows of an element in its window.
    func middle(_ k: Known, in f: CGRect) throws -> CGPoint {
        guard var r = frame(k.element) else { throw Failure("STALE") }
        // The part that shows: a scrolled document's own frame goes on past what it's scrolled in.
        var clip = f, inside = true
        var up = element(k.element, "AXParent")
        for _ in 0..<60 {
            guard let e = up, let role = str(e, "AXRole"), role != "AXWindow" else { break }
            if let c = frame(e) {
                if role == "AXScrollArea" || role == "AXWebArea" { clip = clip.intersection(c) }
                // Out of the box it's in: a page can scroll any of them.
                if c.width > 0, c.height > 0, !c.insetBy(dx: -1, dy: -1).contains(r) { inside = false }
            }
            up = element(e, "AXParent")
        }
        if !inside || !clip.contains(r), actions(k.element).contains("AXScrollToVisible") {
            AXUIElementPerformAction(k.element, "AXScrollToVisible" as CFString)
            // Until it has moved and stopped, or didn't have to.
            let from = r
            for i in 1...12 {
                pause(15)
                guard let now = frame(k.element) else { throw Failure("STALE") }
                if now == r, now != from || i >= 4 { break }
                r = now
            }
        }
        let seen = r.intersection(clip)
        guard !seen.isNull, seen.width >= 1, seen.height >= 1 else { throw Failure("It's scrolled out of the window: scroll to it first.") }
        return CGPoint(x: seen.midX, y: seen.midY)
    }

    func act(_ c: [String: Any]) throws -> [String: Any] {
        let cut = endGuard(try pid(c))
        guard let a = try? app(pid(c)) else { guarding = cut; throw Failure("The app has quit.") }
        // The last one's watch goes on when this one ends before it has its own.
        defer { if guarding == nil { if let cut { guarding = cut; later(Helper.WATCH) { self.watch() } } else { restoreOrder(a) } } }
        let session = c["session"] as? String ?? ""
        let w = try window(a, (c["window"] as? Int).map { CGWindowID($0) })
        guard let f = frame(w) else { throw Failure("The window can't be read.") }
        let target = try (c["ref"] as? String).map { try known(session, a, w, $0) }
        var at: CGPoint?
        if let x = c["x"] as? Double, let y = c["y"] as? Double { at = CGPoint(x: f.minX + x, y: f.minY + y) }
        func center(_ k: Known) throws -> CGPoint { try middle(k, in: f) }
        let flags = modifiers(c["modifiers"] as? [String] ?? [])
        var note = ""
        let action = c["action"] as? String ?? ""
        mine = looked[session]?[windowId(w)].map { (a, w, $0) }
        defer { mine = nil; DispatchQueue.main.async { Marks.shared.quiet(session) } }
        if action != "restore" { try stillMine() }
        let words = ["click": "Clicking", "double_click": "Clicking", "right_click": "Clicking", "select": "Choosing", "type": "Typing", "press": "Typing", "scroll": "Scrolling", "drag": "Dragging"]
        let place = at ?? target.flatMap { try? center($0) }
        try mark(session, w, place.flatMap { f.contains($0) ? CGPoint(x: $0.x - f.minX, y: $0.y - f.minY) : nil }, words[action] ?? "", press: action.hasSuffix("click") || action == "select")
        if action != "restore" { try stillMine() }
        let chosen = action == "menu" ? [] : c["menu"] as? [String] ?? []
        func said(_ r: (chose: Bool, items: [String])?) throws -> String {
            guard let r else { if chosen.isEmpty { return "" }; throw Failure("No menu of the app's opened there. If the window draws its own, it's in a new snapshot.") }
            if r.chose { return "" }
            let has = r.items.prefix(60).joined(separator: ", ")
            if !chosen.isEmpty { throw Failure("There's no \"\(chosen.joined(separator: " > "))\" to choose in its menu. It has: \(has)") }
            return "Its menu has: \(has). It's closed again: to choose one, do the same with menu, the item's name."
        }
        shut = false
        // Whatever it did, what the user types is theirs.
        defer { giveKeys(a) }
        try keepingFront(a) {
            switch action {
            case "click":
                if flags.isEmpty, target?.role == "AXMenuButton" || !chosen.isEmpty {
                    if let k = target, attr(k.element, "AXEnabled") as? Bool == false { throw Failure("It's disabled.") }
                    let p = try at ?? target.map(center) ?? .zero
                    return try holding(a, w) {
                        note = try said(popUp(a, target?.element, chosen, wait: 1) {
                            if let k = target, actions(k.element).contains("AXPress") { self.aside(k.element, "AXPress") } else { try self.mouse(a, w, p) }
                        })
                    }
                }
                if let k = target, flags.isEmpty, try press(a, w, k) { return }
                let p = try at ?? target.map(center) ?? { throw Failure("click needs a ref, or x and y") }()
                // In the app the user is in, an element that can be pressed is, without moving their window.
                if flags.isEmpty, target == nil, Sky.frontPid() == a.pid, let e = hit(a, w, p), try press(a, w, e) { return }
                try mouse(a, w, p, flags: flags)
            case "double_click":
                try mouse(a, w, try at ?? target.map(center) ?? .zero, count: 2, flags: flags)
            case "right_click":
                let p = try at ?? target.map(center) ?? .zero
                try holding(a, w) {
                    var r: (chose: Bool, items: [String])?
                    if let k = target, flags.isEmpty, actions(k.element).contains("AXShowMenu") { r = try popUp(a, nil, chosen, wait: 0.3) { self.aside(k.element, "AXShowMenu") } }
                    // Some say they have one and open none.
                    if r == nil { r = try popUp(a, nil, chosen, wait: 0.6) { try self.mouse(a, w, p, button: .right, flags: flags) } }
                    note = try said(r)
                }
            case "select":
                guard let k = target else { throw Failure("select needs a ref") }
                try select(a, w, k, c["text"] as? String ?? "")
            case "type":
                note = try type(a, w, target, c["text"] as? String ?? "", clear: c["clear"] as? Bool ?? false, submit: c["submit"] as? Bool ?? false)
            case "press":
                guard let name = c["key"] as? String, let (code, shift) = keyCode(name) else { throw Failure("There's no key \"\(c["key"] as? String ?? "")\".") }
                if let k = target { try focus(a, w, k) }
                try holding(a, w) { key(a, windowId(w), code, flags.union(shift)) }
            case "scroll":
                let p = try at ?? target.map(center) ?? CGPoint(x: f.midX, y: f.midY)
                let dx = c["dx"] as? Double ?? 0, dy = c["dy"] as? Double ?? 0
                for _ in 0..<4 {
                    guard let e = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: Int32(-dy / 4), wheel2: Int32(-dx / 4), wheel3: 0) else { break }
                    e.location = p
                    post(e, a, windowId(w), at: p, in: f)
                    pause(20)
                }
            case "drag":
                guard let tx = c["toX"] as? Double, let ty = c["toY"] as? Double else { throw Failure("drag needs toX and toY") }
                let from = try at ?? target.map(center) ?? .zero, to = CGPoint(x: f.minX + tx, y: f.minY + ty)
                guard f.contains(from), f.contains(to) else { throw Failure("That point is outside the window.") }
                try holding(a, w) {
                    DispatchQueue.main.async { Marks.shared.drag(session, CGPoint(x: tx, y: ty)) }
                    func send(_ t: CGEventType, _ p: CGPoint) {
                        guard let e = CGEvent(mouseEventSource: source, mouseType: t, mouseCursorPosition: p, mouseButton: .left) else { return }
                        e.setIntegerValueField(.mouseEventClickState, value: 1)
                        e.setDoubleValueField(.mouseEventPressure, value: t == .leftMouseUp ? 0 : 1)
                        post(e, a, windowId(w), at: p, in: f)
                        pause(16)
                    }
                    send(.leftMouseDown, from)
                    for i in 1...12 { let k = Double(i) / 12; send(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k)) }
                    send(.leftMouseUp, to)
                }
            case "menu":
                try menu(a, w, c["menu"] as? [String] ?? [])
            case "restore":
                set(w, "AXMinimized", kCFBooleanFalse)
            default: throw Failure("Unknown action")
            }
        }
        giveKeys(a)
        if note.isEmpty, chosen.isEmpty, action != "select", action != "menu" { guarding?.tells = session }
        shutFor = nil
        if note.isEmpty, shut, chosen.isEmpty, action != "select", action != "menu" { note = "A menu opened and was closed again. To choose in it, do the same with menu, the item's name: any name lists what it has." }
        return note.isEmpty ? [:] : ["note": note]
    }

    /// Does something that can block until a menu or dialog it opened is closed: a second is enough to have started it.
    @discardableResult func quick(_ e: AXUIElement, _ body: (AXUIElement) -> AXError) -> AXError {
        AXUIElementSetMessagingTimeout(e, 1)
        defer { AXUIElementSetMessagingTimeout(e, 3) }
        return body(e)
    }

    /// An app that doesn't answer in time has most likely done it: a dialog it opened holds the answer up.
    func did(_ e: AXError) -> Bool { e == .success || e == .cannotComplete }

    // MARK: Menus that open in place
    //
    // While one is open the user's keyboard goes to its app, whatever is in front, and taking it back closes the menu
    // (measured). So none is left open: it's opened in a pause in the user's typing, read or chosen from, and closed.

    /// Waits for the user to stop typing for a moment.
    func unhurried() throws {
        let until = Date().addingTimeInterval(8)
        while min(idle(), 99) < 0.5, CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .keyDown) < 0.5 {
            if cancelled { throw Failure("CANCELLED") }
            if Date() > until { throw Failure("USER_BUSY") }
            pause(20)
        }
    }

    /// Gives the user their keyboard back, if the app has it while another is in front. An open menu closes with it.
    /// Only the one who has the keyboard can let go of it: the helper takes it over, and lets go at once.
    /// Whether a menu was open then is kept, for the agent to be told.
    func giveKeys(_ a: App) {
        var me = [UInt8](repeating: 0, count: 8)
        let front = Sky.frontPid()
        guard front != 0, front != a.pid, Sky.keysPid() == a.pid, let take = Sky.takeKeys, let leave = Sky.leaveKeys, let get = Sky.psn, get(getpid(), &me) == 0 else { return }
        if stack(a.pid).menu { shut = true }
        _ = take(me)
        for _ in 0..<10 {
            _ = leave(me)
            if Sky.keysPid() != getpid() { return }
            usleep(1000)
        }
    }

    /// The menu that's open: the button's own, or the one drawn over the app's windows.
    func openMenu(_ a: App, of button: AXUIElement?) -> AXUIElement? {
        if let button, let m = elements(button, "AXChildren").first(where: { str($0, "AXRole") == "AXMenu" }) { return m }
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        guard let w = all.first(where: { $0[kCGWindowOwnerPID as String] as? Int == Int(a.pid) && ($0[kCGWindowLayer as String] as? Int ?? 0) >= 101 }), let b = w[kCGWindowBounds as String] as? NSDictionary, let f = CGRect(dictionaryRepresentation: b) else { return nil }
        // Its middle can be a line between items.
        for y in stride(from: f.midY, to: f.maxY, by: 6) {
            var e: AXUIElement?
            guard AXUIElementCopyElementAtPosition(a.ax, Float(f.midX), Float(y), &e) == .success, var at = e else { continue }
            for _ in 0..<6 { if str(at, "AXRole") == "AXMenu" { return at }; guard let up = element(at, "AXParent") else { break }; at = up }
        }
        return nil
    }

    func close(_ a: App, _ m: AXUIElement) {
        AXUIElementSetMessagingTimeout(m, 0.3)
        AXUIElementPerformAction(m, "AXCancel" as CFString)
        giveKeys(a)
        for _ in 0..<30 where stack(a.pid).menu { pause(10) }
    }

    /// Opens a menu with `open`, chooses `want` in it (an item, or a path through its submenus), and leaves it closed.
    /// With nothing to choose, or no such item, what it has. Nothing when no menu opened.
    func popUp(_ a: App, _ button: AXUIElement?, _ want: [String], wait: Double, _ open: @escaping () throws -> Void) throws -> (chose: Bool, items: [String])? {
        func name(_ e: AXUIElement) -> String { [str(e, "AXTitle"), str(e, "AXValue"), str(e, "AXDescription")].compactMap { $0 }.first { !$0.isEmpty } ?? "" }
        func items(_ e: AXUIElement, _ d: Int = 0) -> [AXUIElement] {
            if d > 5 { return [] }
            return elements(e, "AXChildren").flatMap { str($0, "AXRole") == "AXMenuItem" ? [$0] : items($0, d + 1) }
        }
        func clean(_ s: String) -> String { s.lowercased().replacingOccurrences(of: "…", with: "...").trimmingCharacters(in: .whitespaces) }
        if want.dropLast().contains(where: Helper.services) { throw Failure(Helper.NO_SERVICES) }
        try unhurried()
        try open()
        let until = Date().addingTimeInterval(wait)
        var menu: AXUIElement?, found: [AXUIElement] = []
        while found.isEmpty, Date() < until, !cancelled {
            // The closed button lists only what's chosen: it's the menu that's waited for.
            if let m = openMenu(a, of: button) { menu = m; found = items(m) }
            if found.isEmpty { pause(5) }
        }
        guard let menu, !found.isEmpty else { giveKeys(a); return nil }
        var level = found, picked: AXUIElement?
        for (i, part) in want.enumerated() {
            picked = level.first { name($0) == part } ?? level.first { clean(name($0)) == clean(part) }
            guard let p = picked else { break }
            if i < want.count - 1 { level = items(p) }
        }
        let names = level.map(name).filter { !$0.isEmpty }
        guard let picked, attr(picked, "AXEnabled") as? Bool != false else { close(a, menu); return (false, picked == nil ? names : names.filter { !want.contains($0) }) }
        AXUIElementSetMessagingTimeout(picked, 1)
        if !did(AXUIElementPerformAction(picked, "AXPress" as CFString)) { close(a, menu); throw Failure("\(want.joined(separator: " > ")) couldn't be chosen.") }
        // It's chosen by now: what's left is the menu's fading out, a third of a second with the keyboard still in it.
        pause(20)
        giveKeys(a)
        if Sky.frontPid() != a.pid { fading = (menu, Date().addingTimeInterval(0.6)); return (true, names) }
        for _ in 0..<60 where stack(a.pid).menu { pause(10) }
        if stack(a.pid).menu { close(a, menu) }
        giveKeys(a)
        return (true, names)
    }

    /// An accessibility action that opens a menu can answer only once it's closed: it's sent from the side.
    func aside(_ e: AXUIElement, _ action: String) {
        DispatchQueue.global().async { AXUIElementSetMessagingTimeout(e, 1); AXUIElementPerformAction(e, action as CFString) }
    }

    func hit(_ a: App, _ w: AXUIElement, _ p: CGPoint) -> Known? {
        var e: AXUIElement?
        guard AXUIElementCopyElementAtPosition(a.ax, Float(p.x), Float(p.y), &e) == .success, let e, let own = element(e, "AXWindow"), windowId(own) == windowId(w) else { return nil }
        return Known(element: e, role: str(e, "AXRole") ?? "", label: "")
    }

    /// Clicks an element by its accessibility action; false when it has none that does what a click does.
    func press(_ a: App, _ w: AXUIElement, _ k: Known) throws -> Bool {
        if attr(k.element, "AXEnabled") as? Bool == false { throw Failure("It's disabled.") }
        if TEXT_ROLES.contains(k.role) {
            guard set(k.element, "AXFocused", kCFBooleanTrue) else { return false }
            pause(30)
            return attr(k.element, "AXFocused") as? Bool == true
        }
        if k.role == "AXPopUpButton", !opensOwn(k.element, web: a.blink) { throw Failure("It's a dropdown: use select with the option's text.") }
        if k.role == "AXRow" || k.role == "AXCell" {
            guard let row = k.role == "AXRow" ? k.element : element(k.element, "AXParent"), str(row, "AXRole") == "AXRow", settable(row, "AXSelected"), let list = element(row, "AXParent") else { return false }
            set(list, "AXSelectedRows", [row] as CFArray)
            if attr(row, "AXSelected") as? Bool != true { set(row, "AXSelected", kCFBooleanTrue) }
            return attr(row, "AXSelected") as? Bool == true
        }
        guard actions(k.element).contains("AXPress") else { return false }
        switch quick(k.element, { AXUIElementPerformAction($0, "AXPress" as CFString) }) {
        case .success, .cannotComplete: return true
        case .invalidUIElement: throw Failure("STALE")
        default: return false
        }
    }

    func focus(_ a: App, _ w: AXUIElement, _ k: Known) throws {
        if attr(k.element, "AXFocused") as? Bool == true { return }
        set(k.element, "AXFocused", kCFBooleanTrue)
        for _ in 0..<8 { if attr(k.element, "AXFocused") as? Bool == true { return }; pause(25) }
        guard let f = frame(w) else { throw Failure("The window can't be read.") }
        try mouse(a, w, middle(k, in: f))
        pause(80)
    }

    func select(_ a: App, _ w: AXUIElement, _ k: Known, _ want: String) throws {
        // Anything else would be pressed.
        if !["AXPopUpButton", "AXMenuButton", "AXComboBox"].contains(k.role) { throw Failure("It isn't a dropdown, so nothing was done.") }
        if k.role == "AXPopUpButton", opensOwn(k.element, web: a.blink) { throw Failure("It opens a menu the page draws itself, so nothing was done: click it, then click the item.") }
        // Opening a page's dropdown brings its window in front of the user's: typing chooses without opening it.
        if a.web, k.role == "AXPopUpButton" {
            func now() -> String { str(k.element, "AXValue") ?? "" }
            if now() == want { return }
            try focus(a, w, k)
            try holding(a, w) { for ch in want { key(a, windowId(w), 0, text: String(ch)) } }
            for _ in 0..<10 { if now() == want { return }; pause(40) }
            throw Failure("It didn't take \"\(want)\": it's at \"\(now())\" now. Give the option's text exactly as the list has it.")
        }
        try holding(a, w) {
            guard let r = try popUp(a, k.element, [want], wait: 1, { self.aside(k.element, "AXPress") }) else { throw Failure("Its options didn't open.") }
            if !r.chose { throw Failure("There's no option \"\(want)\" to choose. It has: \(r.items.prefix(60).joined(separator: ", "))") }
        }
    }

    /// The Services menu runs other apps' commands (a terminal, a script of the user's), which no yes to this app covers.
    static func services(_ title: String) -> Bool { ["services", "dienste", "servicios", "servizi", "serviços", "diensten", "voorzieningen", "службы", "サービス", "服务", "服務", "서비스"].contains(title.lowercased().trimmingCharacters(in: .whitespaces)) }
    static let NO_SERVICES = "The Services menu runs other apps' commands, so agents can't use it."

    func menu(_ a: App, _ w: AXUIElement, _ path: [String]) throws {
        guard let bar = element(a.ax, "AXMenuBar") else { throw Failure("The app has no menus.") }
        func clean(_ s: String) -> String { s.lowercased().replacingOccurrences(of: "…", with: "...").trimmingCharacters(in: .whitespaces) }
        // The Apple menu is the system's: it restarts and logs out.
        var level = Array(elements(bar, "AXChildren").dropFirst())
        var item: AXUIElement?
        for (i, part) in path.enumerated() {
            guard let found = level.first(where: { clean(str($0, "AXTitle") ?? "") == clean(part) }) else {
                throw Failure("There's no \"\(part)\" in \(i == 0 ? "the menus" : path[0..<i].joined(separator: " > ")). There is: \(level.compactMap { str($0, "AXTitle") }.filter { !$0.isEmpty }.joined(separator: ", "))")
            }
            item = found
            level = elements(found, "AXChildren").flatMap { elements($0, "AXChildren") }
        }
        guard let item else { throw Failure("menu needs a path like File > Save") }
        if path.count > 1, path.dropLast().contains(where: Helper.services) { throw Failure(Helper.NO_SERVICES) }
        if !level.isEmpty { throw Failure("\(path.joined(separator: " > ")) has: \(level.compactMap { str($0, "AXTitle") }.filter { !$0.isEmpty }.joined(separator: ", "))") }
        try holding(a, w) {
            // An app that isn't in front says most of its commands are off, until it takes its window as active.
            for _ in 0..<10 where attr(item, "AXEnabled") as? Bool == false && !cancelled { pause(30) }
            if attr(item, "AXEnabled") as? Bool == false {
                // Some look again only when their menu is opened. Their shortcut makes them look too.
                let m = attr(item, "AXMenuItemCmdModifiers") as? Int ?? 8, c = str(item, "AXMenuItemCmdChar") ?? ""
                let keys = [(8, "cmd", 0), (4, "ctrl", 4), (2, "alt", 2), (1, "shift", 1)].filter { m & $0.0 == $0.2 }.map(\.1) + [c.lowercased()]
                throw Failure("\(path.joined(separator: " > ")) is disabled now." + (c.isEmpty || keys.count < 2 ? "" : " If it shouldn't be, press its shortcut: \(keys.joined(separator: "+"))."))
            }
            // It goes to whichever window is the app's active one: saved, closed or printed.
            let now = active(a)
            guard now == windowId(w) || now == nil && a.windows.map(windowId) == [windowId(w)] else { throw Failure("Another window of the app is the active one, so nothing was done.") }
            if cancelled { throw Failure("CANCELLED") }
            if !did(quick(item) { AXUIElementPerformAction($0, "AXPress" as CFString) }) { throw Failure("\(path.joined(separator: " > ")) couldn't be chosen.") }
        }
    }

    func type(_ a: App, _ w: AXUIElement, _ k: Known?, _ text: String, clear: Bool, submit: Bool) throws -> String {
        let id = windowId(w)
        guard let field = k?.element ?? element(w, "AXFocusedUIElement") ?? element(a.ax, "AXFocusedUIElement") else { throw Failure("Nothing has the keyboard in that window: give the field's ref.") }
        if k == nil, let own = element(field, "AXWindow"), windowId(own) != id { throw Failure("Nothing has the keyboard in that window: give the field's ref.") }
        let secure = str(field, "AXSubrole") == "AXSecureTextField"
        let theirs = Sky.frontPid() == a.pid && element(a.ax, "AXFocusedWindow").map(windowId) != id
        // Beside the user, in the app they're in, no field of another window ever says it's focused, and a click to focus
        // it waits for them to pause. Text goes in without: focused only when it doesn't.
        var unfocused = false
        if let k { if theirs, !secure, settable(field, "AXSelectedText") { unfocused = true } else { try focus(a, w, k) } }
        func ready() throws { if unfocused, let k { unfocused = false; try focus(a, w, k) } }
        let before = str(field, "AXValue") ?? ""
        // What has the keyboard can't be read (a phone's screen, a canvas): what's in it can't be told, or that text arrived.
        let blind = !secure && attr(field, "AXValue") as? String == nil && !["AXTextField", "AXTextArea", "AXComboBox", "AXWebArea"].contains(str(field, "AXRole") ?? "")
        var missed = ""
        if clear, blind { throw Failure("What's typed in here can't be read, so clear can't work, and nothing was typed. Press cmd+a, then type.") }
        // The same again: there's nothing to replace, and typed over its own selection some fields would have it twice.
        let same = clear && !secure && !text.isEmpty && text == before
        if clear, !same, !before.isEmpty || secure {
            var r = CFRange(location: 0, length: (before as NSString).length)
            if !secure, let v = AXValueCreate(.cfRange, &r), set(field, "AXSelectedTextRange", v) { pause(20) } else { try ready(); try holding(a, w) { key(a, id, strokes["a"]?.0 ?? 0, .maskCommand); pause(30) } }
            if text.isEmpty { try ready(); try holding(a, w) { key(a, id, 51) } }
        } else if k != nil || same, !before.isEmpty, !secure {
            // Named by its ref, the field gets the text after what it has: where its cursor is, the agent can't see.
            let end = (before as NSString).length
            var r = CFRange(location: end, length: 0), now = CFRange()
            if let v = AXValueCreate(.cfRange, &r) { set(field, "AXSelectedTextRange", v) }
            pause(20)
            let there = attr(field, "AXSelectedTextRange").map { CFGetTypeID($0) == AXValueGetTypeID() && AXValueGetValue($0 as! AXValue, .cfRange, &now) && now.location == end && now.length == 0 } ?? false
            if !there { try ready(); try holding(a, w) { key(a, id, str(field, "AXRole") == "AXTextArea" ? 125 : 124, .maskCommand); pause(30) } }
        }
        if !text.isEmpty, !same {
            // Without the keyboard where that's what the user is using, and for long text, which is quicker so. Some apps
            // say yes and do nothing (Chromium), so what's in the field after is what counts.
            var done = false
            if !secure, theirs || text.count > 300, settable(field, "AXSelectedText"), set(field, "AXSelectedText", text as CFString) {
                for _ in 0..<6 { pause(40); if (str(field, "AXValue") ?? "") != before { done = true; break } }
            }
            if !done {
                try ready()
                let area = str(field, "AXRole") == "AXTextArea"
                let chars = Array(text.replacingOccurrences(of: "\r\n", with: "\n"))
                if !blind { pace = 1000 }
                defer { pace = 4000 }
                var i = 0
                while i < chars.count {
                    let end = min(chars.count, i + 40)
                    try stillMine(begun: i > 0)
                    try holding(a, w) {
                        for ch in chars[i..<end] {
                            if cancelled { throw Failure("CANCELLED") }
                            // In a page's text box Return often sends: Shift with it is a new line everywhere.
                            if ch == "\n" { key(a, id, 36, a.web && area ? .maskShift : []) } else if ch == "\t" { key(a, id, 48) } else if let s = strokes[ch] { key(a, id, s.0, s.1, text: String(ch)) }
                            // On no key (é, 好): a Mac app goes by the text with it. A phone's screen would go by the key, a wrong one.
                            else if blind { missed.append(ch) } else { key(a, id, 0, text: String(ch)) }
                        }
                    }
                    i = end
                }
            }
        }
        if submit {
            pause(80)
            try ready()
            try holding(a, w) {
                if cancelled { throw Failure("CANCELLED") }
                try stillMine(begun: true)
                key(a, id, 36)
            }
        }
        if secure || submit { return "" }
        // The app takes the keys up in its own time: until they're all there, or no more come.
        var now = str(field, "AXValue") ?? "", since = Date()
        if !blind, !text.isEmpty, !same {
            let until = Date().addingTimeInterval(3)
            while !cancelled, Date() < until, !(now != before && now.contains(text)), Date().timeIntervalSince(since) < 0.15 {
                pause(15)
                let v = str(field, "AXValue") ?? ""
                if v != now { now = v; since = Date() }
            }
        } else { pause(60); now = str(field, "AXValue") ?? "" }
        if blind {
            return "Take a screenshot to see whether the text arrived." + (missed.isEmpty ? "" : " Left out, as no key types them: \(missed)")
        }
        return !text.isEmpty && now == before && !before.contains(text) ? "The field's text hasn't changed." : ""
    }

    // MARK: Keys

    static let NAMED: [String: CGKeyCode] = ["return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126, "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111]

    /// How each character is typed on the keyboard layout in use: its key, and Shift where it needs it.
    lazy var strokes: [Character: (CGKeyCode, CGEventFlags)] = {
        var map: [Character: (CGKeyCode, CGEventFlags)] = [:]
        guard let src = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(), let raw = TISGetInputSourceProperty(src, kTISPropertyUnicodeKeyLayoutData) else { return map }
        let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
        data.withUnsafeBytes { b in
            guard let l = b.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
            for (state, flags) in [(UInt32(0), CGEventFlags()), (UInt32(shiftKey >> 8), .maskShift)] {
                // The main keys: those after are the number pad's and the function keys.
                for code in 0..<UInt16(51) {
                    var dead: UInt32 = 0, n = 0
                    var out = [UniChar](repeating: 0, count: 4)
                    guard UCKeyTranslate(l, code, UInt16(kUCKeyActionDown), state, UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, 4, &n, &out) == noErr, n == 1, out[0] >= 32 else { continue }
                    let ch = Character(String(utf16CodeUnits: out, count: 1))
                    if map[ch] == nil { map[ch] = (code, flags) }
                }
            }
        }
        return map
    }()

    /// A key by its name, or by what it types: with Shift where that takes it ("?"), but for a letter's case.
    func keyCode(_ name: String) -> (CGKeyCode, CGEventFlags)? {
        if let named = Helper.NAMED[name.lowercased()] { return (named, []) }
        return name.count == 1 ? name.lowercased().first.flatMap { strokes[$0] } : nil
    }

    func modifiers(_ names: [String]) -> CGEventFlags {
        var f: CGEventFlags = []
        for n in names {
            switch n {
            case "cmd": f.insert(.maskCommand)
            case "shift": f.insert(.maskShift)
            case "alt": f.insert(.maskAlternate)
            case "ctrl": f.insert(.maskControl)
            default: break
            }
        }
        return f
    }

    // MARK: Apps

    /// An app's process id. macOS says -1 for some of its own (Device Hub, on macOS 27): then it's the process that runs its program.
    func pid(_ r: NSRunningApplication) -> pid_t {
        if r.processIdentifier > 0 { return r.processIdentifier }
        guard let program = r.executableURL?.resolvingSymlinksInPath().path else { return 0 }
        var pids = [pid_t](repeating: 0, count: 8192)
        let n = Int(proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size)))
        var path = [CChar](repeating: 0, count: 4096)
        return pids.prefix(max(0, n)).first { $0 > 0 && proc_pidpath($0, &path, UInt32(path.count)) > 0 && String(cString: path) == program } ?? 0
    }

    /// What Cavvy runs in: itself, and a terminal or editor `cavvy` was started from, where its questions show.
    static let hosts: Set<pid_t> = {
        var all: Set<pid_t> = [], p = getppid()
        while p > 1, all.insert(p).inserted {
            var info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride, mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, p]
            guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { break }
            p = info.kp_eproc.e_ppid
        }
        return all
    }()

    func describe(_ r: NSRunningApplication) -> [String: Any] {
        let pid = self.pid(r)
        return ["name": r.localizedName ?? "", "bundleId": r.bundleIdentifier ?? "", "pid": Int(pid), "front": pid == Sky.frontPid(), "hidden": r.isHidden, "host": Helper.hosts.contains(pid)]
    }

    func running() -> [NSRunningApplication] { NSWorkspace.shared.runningApplications.filter { $0.activationPolicy != .prohibited && $0.bundleIdentifier != nil && !$0.isTerminated } }

    /// A name as it's compared: "device hub" and "Device-Hub.app" are DeviceHub.
    func plain(_ name: String) -> String {
        let n = name.lowercased()
        return String(String.UnicodeScalarView((n.hasSuffix(".app") ? String(n.dropLast(4)) : n).unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }))
    }

    /// Every app installed where apps are, those inside a folder or another app too (Xcode's), as Spotlight knows them.
    func installed() -> [URL] {
        let p = Process(), out = Pipe()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/mdfind")
        p.arguments = ["kMDItemContentType == 'com.apple.application-bundle'"]
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return [] }
        let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        p.waitUntilExit()
        // Not from anywhere: an app in a download or a repository could take the name of one the user means.
        let roots = ["/Applications/", "/System/", NSHomeDirectory() + "/Applications/"]
        return text.split(separator: "\n").map(String.init).filter { path in roots.contains { path.hasPrefix($0) } }.sorted { $0.count < $1.count }.map { URL(fileURLWithPath: $0) }
    }

    /// The app a name or bundle id means: one that's running, else an installed one.
    func find(_ q: String) throws -> [String: Any] {
        let l = plain(q)
        func named(_ u: URL) -> Bool { plain(u.lastPathComponent) == l || plain(FileManager.default.displayName(atPath: u.path)) == l }
        let exact = l.isEmpty ? [] : running().filter { $0.bundleIdentifier?.lowercased() == q.lowercased() || plain($0.localizedName ?? "") == l || $0.bundleURL.map(named) == true }
        if let r = exact.first(where: { $0.activationPolicy == .regular }) ?? exact.first { return describe(r) }
        endGuard()
        var url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: q)
        if url == nil, !l.isEmpty {
            for dir in ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/Applications/Utilities", NSHomeDirectory() + "/Applications", "/System/Library/CoreServices", "/System/Library/CoreServices/Applications"] where url == nil {
                url = ((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).filter { $0.hasSuffix(".app") }.map { URL(fileURLWithPath: dir).appendingPathComponent($0) }.first(where: named)
            }
            if url == nil {
                let all = installed()
                url = all.first(where: named)
                if url == nil {
                    // "Xcode's device hub", "photoshop": the apps it may mean, for the agent to choose from.
                    var near: [String] = []
                    for u in all { let n = plain(u.lastPathComponent); if n.count > 2, l.count > 2, n.contains(l) || l.contains(n), near.count < 5 { near.append(u.deletingPathExtension().lastPathComponent) } }
                    if !near.isEmpty { return ["near": near] }
                }
            }
        }
        guard let url, let b = Bundle(url: url), let id = b.bundleIdentifier else { throw Failure("NO_APP") }
        return ["name": FileManager.default.displayName(atPath: url.path).replacingOccurrences(of: ".app", with: ""), "bundleId": id, "path": url.path]
    }

    func open(_ c: [String: Any]) throws -> [String: Any] {
        endGuard()
        guard let id = c["bundleId"] as? String, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else { throw Failure("NO_APP") }
        let before = Sky.frontPid()
        let above = stack(0).windows
        let conf = NSWorkspace.OpenConfiguration()
        conf.activates = false
        conf.addsToRecentItems = false
        let done = DispatchSemaphore(value: 0)
        var opened: NSRunningApplication?
        var failed: String?
        let then: (NSRunningApplication?, Error?) -> Void = { r, e in opened = r; failed = e?.localizedDescription; done.signal() }
        if let file = c["file"] as? String { NSWorkspace.shared.open([URL(fileURLWithPath: file)], withApplicationAt: url, configuration: conf, completionHandler: then) } else { NSWorkspace.shared.openApplication(at: url, configuration: conf, completionHandler: then) }
        if done.wait(timeout: .now() + 20) == .timedOut { throw Failure("The app didn't open in time.") }
        guard let opened else { throw Failure(failed ?? "The app didn't open.") }
        let a = try app(pid(opened))
        // An app can come forward by itself as it starts: the user's goes back in front.
        for _ in 0..<40 {
            if cancelled { throw Failure("CANCELLED") }
            if before != 0, before != a.pid, Sky.frontPid() == a.pid, !switching() { Sky.bringFront(before) }
            if !a.windows.isEmpty { break }
            pause(150)
        }
        let title = (c["title"] as? String ?? "").lowercased()
        let titled = a.windows.map { ($0, (str($0, "AXTitle") ?? "").lowercased()) }
        let named = title.isEmpty ? a.windows.first { Int(windowId($0)) == c["window"] as? Int } : (titled.first { $0.1 == title } ?? titled.first { $0.1.contains(title) })?.0
        // A file's window may not be there yet: the app shows it itself, and the others stay as they are.
        if c["file"] != nil {} else if let named, attr(named, "AXMinimized") as? Bool == true { set(named, "AXMinimized", kCFBooleanFalse) } else if let w = a.windows.first, a.windows.allSatisfy({ attr($0, "AXMinimized") as? Bool == true }) { set(w, "AXMinimized", kCFBooleanFalse) }
        pause(200)
        if before != 0, before != a.pid, Sky.frontPid() == a.pid, !switching() { Sky.bringFront(before) }
        covered = (a.pid, Array(above.prefix { $0.pid != a.pid }))
        restoreOrder(a)
        return describe(opened)
    }

    func pid(_ c: [String: Any]) throws -> pid_t { guard let p = c["pid"] as? Int else { throw Failure("Which app?") }; return pid_t(p) }

    func handle(_ c: [String: Any]) throws -> [String: Any] {
        let cmd = c["cmd"] as? String ?? ""
        if cmd == "status" { return ["control": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess(), "bundle": Bundle.main.bundlePath] }
        if cmd == "ask" {
            LSRegisterURL(Bundle.main.bundleURL as CFURL, true)
            if c["what"] as? String == "screen" { CGRequestScreenCaptureAccess() } else { AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary) }
            return [:]
        }
        if cmd == "find" { return try find(c["app"] as? String ?? "") }
        if cmd == "apps" { return ["apps": running().filter { $0.activationPolicy == .regular }.map(describe)] }
        guard AXIsProcessTrusted() else { throw Failure("NO_CONTROL") }
        // Locked, macOS hides every app's windows from accessibility: what's read then would be an app without any.
        if cmd != "release", cmd != "rest", (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true { throw Failure("LOCKED") }
        // What can take long, or is another app's, doesn't hold up the watch: only reading the same app has it going on inside.
        if let g = guarding, cmd != "act", cmd != "snapshot" || c["pid"] as? Int != Int(g.app.pid) { endGuard() }
        switch cmd {
        case "open": return try open(c)
        case "snapshot": return try snapshot(c)
        case "screenshot": return try screenshot(c)
        case "act": return try act(c)
        case "rest", "release":
            let s = c["session"] as? String ?? ""
            DispatchQueue.main.async { Marks.shared.off(s) }
            unshift(s)
            if cmd == "release" { release(); refs = refs.filter { $0.key.session != s }; names = names.filter { $0.key.session != s }; parts = parts.filter { $0.key.session != s }; looked[s] = nil }
            return [:]
        default: throw Failure("Unknown command")
        }
    }
}

// MARK: What the user sees

/// A window alone, without its shadow, this many pixels to a point.
@available(macOS 14.0, *)
func picture(of id: CGWindowID, _ size: CGSize, _ scale: Double) async throws -> CGImage? {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    guard let w = content.windows.first(where: { $0.windowID == id }) else { return nil }
    let conf = SCStreamConfiguration()
    conf.width = max(1, Int(size.width * scale))
    conf.height = max(1, Int(size.height * scale))
    conf.showsCursor = false
    conf.ignoreShadowsSingleWindow = true
    conf.scalesToFit = true
    return try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: w), configuration: conf)
}

/// Where a picture isn't see-through, and how round each corner of that part is: top left, top right, bottom right, bottom left.
func solid(_ i: CGImage) -> (box: CGRect, radii: [CGFloat])? {
    let w = i.width, h = i.height
    var alpha = [UInt8](repeating: 0, count: w * h)
    let drawn: Bool = alpha.withUnsafeMutableBytes {
        guard let c = CGContext(data: $0.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue) else { return false }
        c.draw(i, in: CGRect(x: 0, y: 0, width: w, height: h))
        return true
    }
    guard drawn else { return nil }
    var left = w, right = -1, top = h, bottom = -1
    for y in 0..<h { for x in 0..<w where alpha[y * w + x] > 127 { left = min(left, x); right = max(right, x); top = min(top, y); bottom = y } }
    guard right - left >= 40, bottom - top >= 40 else { return nil }
    // A round corner of radius r is 0.29 r from the box's own, going in from it at 45°.
    let most = min(right - left, bottom - top) / 2
    func radius(_ x: Int, _ y: Int, _ dx: Int, _ dy: Int) -> CGFloat {
        var k = 0
        while k < most, alpha[(y + k * dy) * w + x + k * dx] <= 127 { k += 1 }
        return k == most ? 0 : min(CGFloat(k) / 0.293, CGFloat(most))
    }
    let radii = [radius(left, top, 1, 1), radius(right, top, -1, 1), radius(right, bottom, -1, -1), radius(left, bottom, 1, -1)]
    return (CGRect(x: left, y: top, width: right - left + 1, height: bottom - top + 1), radii)
}

/// The window an agent is using, shown to the user: a glow round it, a tab that says so, and the agent's own cursor
/// with what it's doing, while its turn goes on. Each window's are drawn in a clear window of the helper's that clicks
/// go through, kept right above the agent's: behind whatever that one is behind. Main thread only. Nothing in it moves
/// by itself, so between actions it costs only the look for where the window is now.
final class Marks {
    static let shared = Marks()

    final class Panel: NSPanel {
        // As placed: AppKit would keep a window clear of the menu bar.
        override func constrainFrameRect(_ r: NSRect, to: NSScreen?) -> NSRect { r }
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }

    /// White words on Cavvy's blue.
    final class Chip: CALayer {
        let words = CATextLayer()
        init(_ size: CGFloat, _ weight: NSFont.Weight) {
            super.init()
            backgroundColor = Marks.accent
            words.font = NSFont.systemFont(ofSize: size, weight: weight)
            words.fontSize = size
            words.foregroundColor = .white
            words.alignmentMode = .center
            addSublayer(words)
        }
        override init(layer: Any) { super.init(layer: layer) }
        required init?(coder: NSCoder) { nil }

        /// As large as its words, with this much round them.
        func say(_ s: String, _ dx: CGFloat, _ dy: CGFloat) {
            let w = (s as NSString).size(withAttributes: [.font: words.font as! NSFont])
            words.string = s
            bounds.size = CGSize(width: ceil(w.width) + 2 * dx, height: ceil(w.height) + 2 * dy)
            words.frame = CGRect(x: 0, y: dy, width: bounds.width, height: ceil(w.height))
        }
    }

    struct Sheet: Equatable {
        let window: CGWindowID
        /// From the parent window's top left, even where the sheet sticks out past it.
        let frame: CGRect
        let radius: CGFloat
    }

    typealias WindowInfo = (parent: CGWindowID, radius: CGFloat)

    final class Mark {
        let window: CGWindowID
        let panel = Panel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        /// The glow is two: one wide and soft, one close and bright, on the window's edge.
        let halo = CAShapeLayer(), ring = CAShapeLayer(), cursor = CALayer()
        let tab = Chip(12, .semibold), label = Chip(11, .medium)
        var frame = CGRect.null
        var sheets: [Sheet] = []
        /// Keep window server queries out of the timer while the same windows overlap.
        var details: [CGWindowID: WindowInfo] = [:]
        /// What of the window can be seen, from its top left: an app that draws its own shape (iPhone Mirroring) has clear space round it.
        var shape = CGRect.zero
        var radii: [CGFloat] = []
        /// When that was last looked at, where macOS doesn't shape the window itself.
        var measured: Date?
        var shown = false
        var last = Date()
        /// Counts what the cursor did: a label is taken down only if nothing has come since.
        var steps = 0

        init(_ window: CGWindowID) {
            self.window = window
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = false
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.isReleasedWhenClosed = false
            panel.animationBehavior = .none
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .transient]
            let view = NSView()
            view.wantsLayer = true
            panel.contentView = view
            for (l, width, radius) in [(halo, 3, 17), (ring, 2, 7)] as [(CAShapeLayer, CGFloat, CGFloat)] {
                l.fillColor = nil
                l.strokeColor = Marks.color
                l.lineWidth = width
                l.shadowColor = Marks.color
                l.shadowOpacity = 1
                l.shadowRadius = radius
                l.shadowOffset = .zero
                view.layer?.addSublayer(l)
            }
            tab.cornerRadius = 8
            tab.say("Cavvy is working here", 14, 4)
            view.layer?.addSublayer(tab)
            label.opacity = 0
            label.anchorPoint = .zero
            cursor.addSublayer(Marks.arrow())
            cursor.addSublayer(label)
            cursor.opacity = 0
            view.layer?.addSublayer(cursor)
        }

        /// A place in the window (from its top left) in the panel.
        func place(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x + Marks.margin, y: frame.height - p.y + Marks.margin) }
    }

    static let color = CGColor(srgbRed: 0.36, green: 0.50, blue: 1, alpha: 1)
    static let accent = CGColor(srgbRed: 0x2F / 255, green: 0x55 / 255, blue: 0xE8 / 255, alpha: 1)
    /// How far the glow reaches past the window; its tab stands there too.
    static let margin: CGFloat = 44
    /// Its turn's end takes a mark down (`off`); one left alone this long, as session.ts frees its app then too.
    static let idle: TimeInterval = 600

    private var marks: [String: Mark] = [:]
    private var timer: Timer?
    private var still: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    /// The agent's cursor: an arrow like the user's, in Cavvy's colour. Its tip is the layer's origin.
    static func arrow() -> CALayer {
        let p = CGMutablePath()
        p.addLines(between: [(0, 0), (0, -17), (4.6, -12.8), (7.6, -19.6), (10.4, -18.3), (7.5, -11.7), (13, -11.7)].map { CGPoint(x: $0.0, y: $0.1) })
        p.closeSubpath()
        let l = CAShapeLayer()
        l.path = p
        l.fillColor = accent
        l.strokeColor = .white
        l.lineWidth = 1.5
        l.lineJoin = .round
        l.shadowColor = .black
        l.shadowOpacity = 0.35
        l.shadowRadius = 3
        l.shadowOffset = CGSize(width: 0, height: -1)
        return l
    }

    /// The session is at work in this window.
    func on(_ session: String, _ window: CGWindowID) {
        guard window != 0 else { return }
        if marks[session]?.window != window { off(session); marks[session] = Mark(window) }
        let m = marks[session]!
        m.last = Date()
        look()
        // It can change without the window's size doing so: iPhone Mirroring has its bar on top only at times.
        if let t = m.measured, Date().timeIntervalSince(t) > 2 { measure(m) }
    }

    private func now(_ body: () -> Void) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        body()
        CATransaction.commit()
    }

    /// It's about to do this at `p` (from the window's top left). The cursor goes there as a hand would, along a slight
    /// curve and a little longer for further, from the middle of the window the first time. How long that takes.
    func at(_ session: String, _ p: CGPoint, _ doing: String, press: Bool) -> Double {
        guard let m = marks[session], m.shown else { return 0 }
        let to = m.place(p), hidden = m.cursor.opacity == 0
        let from = hidden ? m.place(CGPoint(x: m.frame.width / 2, y: m.frame.height / 2)) : m.cursor.presentation()?.position ?? m.cursor.position
        let dx = to.x - from.x, dy = to.y - from.y, far = hypot(dx, dy)
        let time = still || far < 2 ? 0 : min(0.14, 0.08 + Double(far) / 8000)
        m.steps += 1
        now {
            m.cursor.position = to
            m.cursor.opacity = 1
            m.label.removeAllAnimations()
            m.label.opacity = doing.isEmpty ? 0 : 1
            m.label.say(doing, 7, 3)
            m.label.cornerRadius = m.label.bounds.height / 2
            // Beside the arrow, on the side where there's room.
            let size = m.label.bounds.size
            m.label.position = CGPoint(x: to.x + 15 + size.width > m.frame.width + Marks.margin ? -size.width - 4 : 15, y: to.y - 19 - size.height < 4 ? 6 : -19 - size.height)
        }
        if hidden { fade(m.cursor, from: 0, to: 1, 0.15) }
        if time > 0 {
            let path = CGMutablePath(), bow = min(60, far * 0.14) * (dx >= 0 ? 1 : -1)
            path.move(to: from)
            path.addQuadCurve(to: to, control: CGPoint(x: from.x + dx / 2 - dy / far * bow, y: from.y + dy / 2 + dx / far * bow))
            let a = CAKeyframeAnimation(keyPath: "position")
            a.path = path
            a.calculationMode = .paced
            a.duration = time
            a.timingFunction = CAMediaTimingFunction(controlPoints: 0.65, 0, 0.35, 1)
            m.cursor.add(a, forKey: "glide")
        }
        if press { ripple(m, to, after: time) }
        return time
    }

    /// With what it drags, for as long as that takes.
    func drag(_ session: String, _ p: CGPoint) {
        guard let m = marks[session], m.shown, m.cursor.opacity == 1 else { return }
        let from = m.cursor.position
        now { m.cursor.position = m.place(p) }
        if still { return }
        let a = CABasicAnimation(keyPath: "position")
        a.fromValue = from
        a.duration = 0.22
        m.cursor.add(a, forKey: "glide")
    }

    /// What it was doing is done: while it thinks, the cursor stays and its label goes.
    func quiet(_ session: String) {
        guard let m = marks[session], m.label.opacity == 1 else { return }
        let step = m.steps
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [unowned self] in
            guard m.steps == step else { return }
            now { m.label.opacity = 0 }
            fade(m.label, from: 1, to: 0, 0.25)
        }
    }

    /// Its turn is over, or it went to another window.
    func off(_ session: String) {
        guard let m = marks.removeValue(forKey: session) else { return }
        guard m.shown, let l = m.panel.contentView?.layer else { return m.panel.close() }
        l.opacity = 0
        fade(l, from: 1, to: 0, 0.25)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { m.panel.close() }
    }

    private func fade(_ l: CALayer, from: Float, to: Float, _ time: Double) {
        let a = CABasicAnimation(keyPath: "opacity")
        a.fromValue = from
        a.toValue = to
        a.duration = time
        l.add(a, forKey: "fade")
    }

    private func ripple(_ m: Mark, _ p: CGPoint, after: Double) {
        guard let root = m.panel.contentView?.layer else { return }
        let c = CAShapeLayer()
        c.contentsScale = m.panel.backingScaleFactor
        c.path = CGPath(ellipseIn: CGRect(x: -18, y: -18, width: 36, height: 36), transform: nil)
        c.fillColor = Marks.color.copy(alpha: 0.35)
        c.strokeColor = Marks.color
        c.lineWidth = 1.5
        c.position = p
        c.opacity = 0
        root.insertSublayer(c, below: m.cursor)
        let size = CABasicAnimation(keyPath: "transform.scale"), seen = CABasicAnimation(keyPath: "opacity"), both = CAAnimationGroup()
        size.fromValue = still ? 1 : 0.25
        size.toValue = 1
        seen.fromValue = 1
        seen.toValue = 0
        both.animations = [size, seen]
        both.duration = 0.45
        both.beginTime = CACurrentMediaTime() + after
        both.timingFunction = CAMediaTimingFunction(name: .easeOut)
        c.add(both, forKey: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + after + 0.5) { c.removeFromSuperlayer() }
    }

    /// Puts each mark where its window is now: moved, covered, uncovered, on another desktop or gone.
    private func look() {
        timer?.invalidate()
        timer = nil
        for (s, m) in marks where Date().timeIntervalSince(m.last) > Marks.idle { off(s) }
        guard !marks.isEmpty else { return }
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let ids = all.map { CGWindowID($0[kCGWindowNumber as String] as? Int ?? 0) }
        var moving = false
        for m in marks.values {
            guard let i = ids.firstIndex(of: m.window), let b = all[i][kCGWindowBounds as String] as? NSDictionary, let f = CGRect(dictionaryRepresentation: b) else {
                if m.shown { m.panel.orderOut(nil); m.shown = false; m.details.removeAll() }
                continue
            }
            let level = NSWindow.Level(all[i][kCGWindowLayer as String] as? Int ?? 0)
            // A sheet can extend below or beside its window. Only follow actual attachments, never a
            // second document that happens to overlap. Walk outwards so a sheet can have its own sheet.
            var sheets: [Sheet] = [], front = i
            var details: [CGWindowID: WindowInfo] = [:]
            if let owner = all[i][kCGWindowOwnerPID as String] as? Int {
                for j in (0..<i).reversed() {
                    guard all[j][kCGWindowOwnerPID as String] as? Int == owner,
                          all[j][kCGWindowLayer as String] as? Int == level.rawValue,
                          let bounds = all[j][kCGWindowBounds as String] as? NSDictionary,
                          let rect = CGRect(dictionaryRepresentation: bounds), rect.intersects(f) else { continue }
                    let id = ids[j], info = m.details[id] ?? windowInfo(id)
                    details[id] = info
                    guard info.parent == m.window || sheets.contains(where: { $0.window == info.parent }) else { continue }
                    sheets.append(Sheet(window: id, frame: rect.offsetBy(dx: -f.minX, dy: -f.minY), radius: info.radius))
                    front = j
                }
            }
            m.details = details
            if f != m.frame || sheets != m.sheets {
                moving = moving || m.shown
                place(m, f, sheets)
            }
            if m.panel.level != level { m.panel.level = level }
            if !m.shown || front == 0 || ids[front - 1] != CGWindowID(m.panel.windowNumber) { m.panel.order(.above, relativeTo: Int(ids[front])) }
            sharpen(m)
            if !m.shown, let l = m.panel.contentView?.layer { fade(l, from: 0, to: 1, 0.25) }
            m.shown = true
        }
        // While the user moves it, with it.
        let next = Timer(timeInterval: moving ? 1.0 / 60 : 0.12, repeats: false) { [unowned self] _ in look() }
        next.tolerance = moving ? 0 : 0.03
        RunLoop.main.add(next, forMode: .common)
        timer = next
    }

    /// Draws a mark as sharp as the screen it's on: the window may have moved to another.
    private func sharpen(_ m: Mark) {
        let scale = m.panel.backingScaleFactor
        guard m.ring.contentsScale != scale else { return }
        now { for l in [m.halo, m.ring, m.tab, m.tab.words, m.cursor, m.cursor.sublayers![0], m.label, m.label.words] { l.contentsScale = scale } }
    }

    private func place(_ m: Mark, _ f: CGRect, _ sheets: [Sheet]) {
        let g = Marks.margin, top = NSScreen.screens.first?.frame.maxY ?? 0
        let resized = f.size != m.frame.size
        let changed = sheets != m.sheets
        let down = f.height - (m.frame.isNull ? f.height : m.frame.height)
        m.frame = f
        m.sheets = sheets
        defer { hang(m) }
        let box = sheets.reduce(CGRect(origin: .zero, size: f.size)) { $0.union($1.frame) }
        m.panel.setFrame(CGRect(x: f.minX + box.minX - g, y: top - f.minY - box.maxY - g, width: box.width + 2 * g, height: box.height + 2 * g), display: false)
        guard resized || changed else { return }
        // Keep all drawing, including a cursor in flight, relative to the parent as the panel grows.
        now { m.panel.contentView?.layer?.sublayerTransform = CATransform3DMakeTranslation(-box.minX, box.maxY - f.height, 0) }
        guard resized else { return outline(m, m.shape, m.radii) }
        let r = windowInfo(m.window).radius, own = r < 1
        now {
            for l in [m.halo, m.ring] { l.frame = CGRect(x: 0, y: 0, width: f.width + 2 * g, height: f.height + 2 * g) }
            // Its place is from the window's top.
            m.cursor.position.y += down
            // Not drawn round space the user sees nothing in, for the moment it takes to know.
            for l in [m.halo, m.ring, m.tab] as [CALayer] { l.opacity = own ? 0 : 1 }
        }
        outline(m, CGRect(origin: .zero, size: f.size), [r, r, r, r])
        m.measured = nil
        if own { measure(m) }
    }

    /// Draws the glow on this part of the window.
    private func outline(_ m: Mark, _ shape: CGRect, _ radii: [CGFloat]) {
        m.shape = shape
        m.radii = radii
        let path = Marks.perimeter(shape, radii, m.sheets, height: m.frame.height)
        now { for l in [m.halo, m.ring] { l.path = path } }
    }

    /// Stroke the outside of the combined shape once. A bounding box would light up empty space,
    /// and separate strokes would run straight through the sheet.
    static func perimeter(_ shape: CGRect, _ radii: [CGFloat], _ sheets: [Sheet], height: CGFloat) -> CGPath {
        func place(_ r: CGRect) -> CGRect {
            CGRect(x: margin + r.minX, y: margin + height - r.maxY, width: r.width, height: r.height)
        }
        let b = place(shape)
        let corners = [CGPoint(x: b.minX, y: b.maxY), CGPoint(x: b.maxX, y: b.maxY), CGPoint(x: b.maxX, y: b.minY), CGPoint(x: b.minX, y: b.minY)]
        let edge = CGMutablePath()
        edge.move(to: CGPoint(x: b.minX, y: b.midY))
        for i in 0..<4 { edge.addArc(tangent1End: corners[i], tangent2End: corners[(i + 1) % 4], radius: min(radii[i], b.width / 2, b.height / 2)) }
        edge.closeSubpath()
        var path: CGPath = edge
        for sheet in sheets {
            let rect = place(sheet.frame)
            let r = min(sheet.radius, rect.width / 2, rect.height / 2)
            path = path.union(CGPath(roundedRect: rect, cornerWidth: r, cornerHeight: r, transform: nil))
        }
        return path
    }

    /// Looks at what of the window can be seen, and draws the glow there. Without leave to take pictures it's the window's frame.
    private func measure(_ m: Mark) {
        let size = m.frame.size, id = m.window
        m.measured = Date()
        let done: ((box: CGRect, radii: [CGFloat])?) -> Void = { [weak self] seen in
            DispatchQueue.main.async {
                guard let self, m.frame.size == size else { return }
                if let seen, seen.box != m.shape || seen.radii != m.radii { self.outline(m, seen.box, seen.radii); self.hang(m) }
                guard m.ring.opacity == 0 else { return }
                self.now { for l in [m.halo, m.ring, m.tab] as [CALayer] { l.opacity = 1 } }
                for l in [m.halo, m.ring, m.tab] as [CALayer] { self.fade(l, from: 0, to: 1, 0.25) }
            }
        }
        guard #available(macOS 14.0, *), CGPreflightScreenCaptureAccess() else { return done(nil) }
        Task.detached { done((try? await picture(of: id, size, 1)).flatMap { $0 }.flatMap(solid)) }
    }

    /// The tab stands on the window's top edge, clear of its title; inside it where the screen has no room above.
    private func hang(_ m: Mark) {
        let top = NSScreen.screens.first?.frame.maxY ?? 0, size = m.tab.bounds.size
        let middle = CGPoint(x: m.frame.midX, y: top - m.frame.midY)
        let screen = NSScreen.screens.first { $0.frame.contains(middle) } ?? NSScreen.screens.first
        let edge = m.frame.minY + m.shape.minY
        let above = top - edge + size.height <= (screen?.visibleFrame.maxY ?? 0)
        now {
            m.tab.isHidden = m.shape.width < size.width + 40
            m.tab.maskedCorners = above ? [.layerMinXMaxYCorner, .layerMaxXMaxYCorner] : [.layerMinXMinYCorner, .layerMaxXMinYCorner]
            m.tab.position = CGPoint(x: Marks.margin + m.shape.midX, y: Marks.margin + m.frame.height - m.shape.minY + (above ? 1 : -1) * size.height / 2)
        }
    }

    /// The window it's attached to, if any, and how round macOS draws its corners.
    private func windowInfo(_ window: CGWindowID) -> WindowInfo {
        typealias Get = @convention(c) (CFTypeRef) -> Unmanaged<CFTypeRef>?
        guard let me = Sky.sym("SLSMainConnectionID", (@convention(c) () -> Int32).self), let query = Sky.sym("SLSWindowQueryWindows", (@convention(c) (Int32, CFArray, Int32) -> Unmanaged<CFTypeRef>?).self),
              let copy = Sky.sym("SLSWindowQueryResultCopyWindows", Get.self), let advance = Sky.sym("SLSWindowIteratorAdvance", (@convention(c) (CFTypeRef) -> Bool).self),
              let q = query(me(), [NSNumber(value: window)] as CFArray, 1)?.takeRetainedValue(), let i = copy(q)?.takeRetainedValue(), advance(i) else { return (0, 12) }
        let parent = Sky.sym("SLSWindowIteratorGetParentID", (@convention(c) (CFTypeRef) -> CGWindowID).self)
        let radii = Sky.sym("SLSWindowIteratorGetCornerRadii", Get.self)
        let all = radii?(i)?.takeUnretainedValue() as? [NSNumber]
        return (parent?(i) ?? 0, all?.map(\.doubleValue).max() ?? 12)
    }
}

// MARK: Running

#if !CAVVY_HELPER_TEST
ownIdentity()
setvbuf(stdout, nil, _IOFBF, 1 << 16)
func reply(_ d: [String: Any]) {
    guard let j = try? JSONSerialization.data(withJSONObject: d) else { return }
    FileHandle.standardOutput.write(j + Data([10]))
}
guard startedByCavvy() else { reply(["event": "refused"]); exit(3) }

let nsapp = NSApplication.shared
nsapp.setActivationPolicy(.accessory)
let helper = Helper()
let work = DispatchQueue(label: "work")
helper.later = { s, body in work.asyncAfter(deadline: .now() + s, execute: body) }
var paging = false
let quiet = DispatchSource.makeTimerSource(queue: work), pages = DispatchSource.makeTimerSource(queue: work)
quiet.setEventHandler { helper.release() }
pages.setEventHandler {
    helper.hidePages(110)
    if !helper.apps.values.contains(where: \.told) { paging = false; pages.schedule(deadline: .distantFuture) }
}
for t in [quiet, pages] { t.schedule(deadline: .distantFuture); t.activate() }
// Once the user has been in it, an app is only as active as macOS says: left again, it has to be told anew.
let visits = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { n in
    let pid = (n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier
    work.async { if let pid, helper.told?.pid == pid { helper.told = nil } }
}
Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        guard let c = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { continue }
        // That one, running or still waiting for its turn.
        if c["cmd"] as? String == "cancel" { if let id = c["of"] as? Int { helper.stop(id) }; continue }
        #if CAVVY_DEV_HELPER
        if c["cmd"] as? String == "look" { DispatchQueue.global().async { var o = (try? helper.look(c)) ?? ["error": "no picture"]; o["id"] = c["id"]; reply(o) }; continue }
        #endif
        work.async {
            let id = c["id"] as? Int ?? 0
            helper.current = id
            defer { helper.stop(id, false) }
            var out: [String: Any]
            do { if helper.cancelled { throw Failure("CANCELLED") }; out = try helper.handle(c) } catch let e as Failure { out = ["error": e.message] } catch { out = ["error": error.localizedDescription] }
            out["id"] = c["id"]
            reply(out)
            // After it was last used: an app let go of, and a browser told there's no screen reader any more.
            quiet.schedule(deadline: .now() + 20, leeway: .seconds(1))
            if !paging, helper.apps.values.contains(where: \.told) { paging = true; pages.schedule(deadline: .now() + 30, repeating: 30, leeway: .seconds(1)) }
        }
    }
    // Cavvy has gone.
    work.async { helper.endGuard(); helper.release(); helper.hidePages(); for s in helper.shifted.keys { helper.unshift(s) }; exit(0) }
}
reply(["event": "ready"])
nsapp.run()
#endif
