// Cavvy Desktop Control: reads and acts in the Mac apps the person approved, for src/desktop/session.ts. It's an app of
// its own (dev.cavvy.desktop.control), which Cavvy.app carries or Cavvy builds with swiftc on first use (src/desktop/helper.ts). It reads apps through the accessibility API, takes pictures of
// approved apps' windows with ScreenCaptureKit, and acts in them.
//
// It acts in the background: the app stays where it is and the person keeps their pointer and keyboard. An element is
// used through accessibility where it can be (pressed, focused, selected, its text set), a menu command by its item,
// and anything else by mouse and key events sent to the app's own process (never to the system, so they can't land in
// another app). Where it acts is shown by a pointer of its own, drawn just above the app's window. Asked to
// (`front`), it acts as the person would instead: the app in front, the real pointer and keyboard.
//
// The grants macOS asks for (Accessibility, Screen Recording) are this helper's own: it starts by disclaiming its
// parent's responsibility for it, so they're never Cavvy's (whose shell commands would then have them too) or the
// terminal's that `cavvy` runs in.
//
// What it may touch is checked here, right before each action, against the pids Cavvy sends with it: an element or a
// point must be an approved app's, in one of its windows. In front, a click lands only where the accessibility
// hit-test finds an approved app, and a key goes only while one has focus; a listen-only event tap tells the person's
// input from the helper's own (each event it posts carries OURS), and an action in front stops as soon as they move
// the mouse, click, scroll or type.
//
// It never acts on what's never offered (src/desktop/apps.ts, whose list Cavvy sends right after the secret; until it
// has the list, every app is), whatever it's sent: terminals, password managers, Cavvy and the processes it runs in.
//
// Commands arrive on stdin, one JSON object per line with an "id"; each is answered on stdout with one JSON line,
// {"id", ...} or {"id", "error", "code"?}, and every answer carries "human" (how many times the person has used the
// mouse or keyboard since the helper started) and "used" (how many of those were clicks, keys or scrolls into the apps
// the command names). {"op":"cancel","token"} (no id, no answer) stops the actions sent with that token, under way
// or still to come.

import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Responsibility

typealias ResponsibleFn = @convention(c) (pid_t) -> pid_t
typealias DisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32

/// Runs this program again in place (same pid, same pipes), responsible for itself, unless it already is.
func disclaim() {
    let h = dlopen(nil, RTLD_NOW)
    guard let r = dlsym(h, "responsibility_get_pid_responsible_for_pid"), let d = dlsym(h, "responsibility_spawnattrs_setdisclaim") else { return }
    if unsafeBitCast(r, to: ResponsibleFn.self)(getpid()) == getpid() { return }
    if getenv("CAVVY_DESKTOP_DISCLAIMED") != nil { return }
    setenv("CAVVY_DESKTOP_DISCLAIMED", "1", 1)
    var attr: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attr)
    _ = unsafeBitCast(d, to: DisclaimFn.self)(&attr, 1)
    posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETEXEC))
    let path = Bundle.main.executablePath ?? CommandLine.arguments[0]
    var argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    var pid: pid_t = 0
    _ = posix_spawn(&pid, path, nil, &attr, &argv, environ)
    // Back here only if that failed: go on as we are.
}

disclaim()

// MARK: - Who may drive it

/// Cavvy hands a secret made for this start on file descriptor 3, a pipe only it holds (never argv or the
/// environment, which `ps` shows), and sends it back as the first line on stdin. Run any other way (no such pipe, a
/// wrong or missing secret), the helper takes no command. This stops other programs from simply running it; something
/// already running as the person could still imitate Cavvy.
func admitted() -> Bool {
    guard fcntl(3, F_GETFD) != -1 else { return false }
    // One line: Cavvy keeps its end open (it's closed when the helper ends), so it's read to the newline, not the end.
    var buf = [UInt8]()
    var byte: UInt8 = 0
    while buf.count < 256, read(3, &byte, 1) == 1, byte != 0x0A { buf.append(byte) }
    let got = buf.count
    close(3)
    let secret = Array(String(decoding: buf[0..<got], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).utf8)
    guard secret.count >= 32, let line = readLine(strippingNewline: true), let data = line.data(using: .utf8),
          let hello = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], hello["op"] as? String == "hello",
          let given = (hello["secret"] as? String).map({ Array($0.utf8) }), given.count == secret.count else { return false }
    // Compared in constant time.
    var diff: UInt8 = 0
    for i in 0..<secret.count { diff |= secret[i] ^ given[i] }
    return diff == 0
}

if !admitted() {
    FileHandle.standardError.write(Data("Cavvy Desktop Control takes commands only from the Cavvy that started it.\n".utf8))
    exit(2)
}

/// Known to LaunchServices by its bundle id, so System Settings can find it to list it, turn its switch on and take it
/// with +: macOS doesn't register an app inside another one, nor one only ever started by its path (seen on 27.0).
/// Not in Cavvy's tests, unless a live run asks (CAVVY_DESKTOP_LIVE).
func registerWithLaunchServices() {
    let env = ProcessInfo.processInfo.environment
    if env["CAVVY_TEST"] == "1" && env["CAVVY_DESKTOP_LIVE"] != "1" { return }
    let url = Bundle.main.bundleURL
    guard url.pathExtension == "app" else { return }
    DispatchQueue.global(qos: .utility).async { _ = LSRegisterURL(url as CFURL, true) }
}

registerWithLaunchServices()

// MARK: - Never offered

/// The apps never offered, as Cavvy sends them on the line after the secret: {"op":"never","ids":[…],"patterns":[…]}.
/// Set once, before any command is read. Without it (no such line, or one that doesn't read whole), every app is
/// refused: the helper fails closed.
struct NeverList {
    let ids: Set<String>
    let patterns: [NSRegularExpression]
}

func receiveNeverOffered() -> NeverList? {
    guard let line = readLine(strippingNewline: true), let data = line.data(using: .utf8),
          let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], msg["op"] as? String == "never",
          let ids = msg["ids"] as? [String], let sources = msg["patterns"] as? [String], !ids.isEmpty, !sources.isEmpty else { return nil }
    let patterns = sources.compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }
    // A pattern that doesn't compile would let its apps through.
    guard patterns.count == sources.count else { return nil }
    return NeverList(ids: Set(ids.map { $0.lowercased() }), patterns: patterns)
}

let NEVER = receiveNeverOffered()

// MARK: - Output

let outLock = NSLock()

func send(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
    outLock.lock()
    defer { outLock.unlock() }
    FileHandle.standardOutput.write(data + Data([0x0A]))
}

struct Refusal: Error {
    let message: String
    let code: String
    init(_ message: String, _ code: String = "error") {
        self.message = message
        self.code = code
    }
}

// MARK: - What macOS has no public name for

/// Three things the background needs that macOS offers without a public name, looked up as the helper runs. A later
/// macOS may drop one: then a click in the background is refused and the agent told, not sent nowhere.
let SYSTEM = dlopen(nil, RTLD_NOW)
typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
/// Where in its window a mouse event is. An app reads this, not the place on the screen, from an event sent straight
/// to its process (measured on macOS 27.0: without it Calculator's buttons and a browser's page ignore the event,
/// with it both take it, wherever the app is and whatever covers it).
let setWindowLocation: SetWindowLocation? = dlsym(SYSTEM, "CGEventSetWindowLocation").map { unsafeBitCast($0, to: SetWindowLocation.self) }
typealias WindowOfElement = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
/// The window server's number for a window element.
let windowOfElement: WindowOfElement? = dlsym(SYSTEM, "_AXUIElementGetWindow").map { unsafeBitCast($0, to: WindowOfElement.self) }
/// The field of an event that names its window: what an app's NSEvent.windowNumber is read from, and what the window
/// server fills in on the person's own clicks (both measured).
let WINDOW_FIELD = CGEventField(rawValue: 51)!

// MARK: - The person's input

/// Marks the events this helper posts, so the tap can tell them from the person's.
let OURS: Int64 = 0x4361_7679
let humanLock = NSLock()
/// Every input of the person's: what stops an action under way.
var humanCount = 0
/// Their clicks, keys and scrolls, by the app they went to: what makes what the agent last read of an app suspect.
/// Moving the mouse doesn't count, and nor does anything aimed at another app (Cavvy, wherever it runs).
var usedBy: [pid_t: Int] = [:]
/// When they last did, by app: someone who clicked or typed in an app a moment ago is still in it.
var usedAt: [pid_t: Date] = [:]
/// Their clicks and scrolls, by the window they went to (the event names it), and their keys, by app (a key names no
/// window: it goes to the app's main one). What tells their use of the window the agent works in from their use of
/// another window of the same app.
var usedIn: [Int: Int] = [:]
var keysTo: [pid_t: Int] = [:]
var mouseTo: [pid_t: Int] = [:]
/// When they last pressed a shortcut (a key with Command) in an app: a window that opens there just after is theirs.
var commandAt: [pid_t: Date] = [:]
/// When they last clicked in an app (not typed): a window that comes forward there just after is their choice.
var clickedAt: [pid_t: Date] = [:]
/// Actions Cavvy stopped, by the token their commands carry (a session's turn).
var cancelled = Set<String>()
/// Cavvy has gone: whatever is under way stops.
var closing = false

func humans() -> Int {
    humanLock.lock()
    defer { humanLock.unlock() }
    return humanCount
}

/// The person's use of what the agent works in, by app, counted up as it's asked for (it only grows).
var tally: [pid_t: Int] = [:]
/// What the counts were when an app's was last brought up to date: its clicks and scrolls that count (`mouse`), and
/// its keys.
var tallied: [pid_t: (window: Int, mouse: Int, keys: Int)] = [:]

/// The person's clicks, keys and scrolls into what the agent works in, in one app. Once the agent has a window there
/// (the one it last acted in), that's everything but their clicks and scrolls in the app's other ordinary windows
/// and their keys while another window is the app's main one: someone working in another window of the same app
/// isn't in the agent's way, but the agent's window's sheets, menus and panels are part of it. Before the agent has a
/// window, any use of the app.
func usedByPerson(_ pid: pid_t) -> Int {
    let mine = agentWindow(pid)?.number
    humanLock.lock()
    let keys = keysTo[pid] ?? 0
    let all = mouseTo[pid] ?? 0
    let last = tallied[pid]
    humanLock.unlock()
    var mouse = all
    var add = 0
    if let w = mine {
        // Asked of the app only when something came in (an app that has stopped answering holds every reply up
        // otherwise).
        if last == nil || last!.window != w || all != last!.mouse || keys != last!.keys {
            let others = ownWindows(pid).compactMap(windowNumber).filter { $0 != w }
            humanLock.lock()
            let elsewhere = others.reduce(0) { $0 + (usedIn[$1] ?? 0) }
            humanLock.unlock()
            mouse = all - elsewhere
            // A window the agent has just taken up counts from now.
            if let l = last, l.window == w {
                add = mouse - l.mouse
                if keys != l.keys, mainNumber(pid) == w { add += keys - l.keys }
            }
        } else {
            mouse = last!.mouse
        }
    } else if let l = last, l.window == 0 {
        add = (all - l.mouse) + (keys - l.keys)
    }
    humanLock.lock()
    defer { humanLock.unlock() }
    tally[pid, default: 0] += max(0, add)
    tallied[pid] = (mine ?? 0, mouse, keys)
    return tally[pid] ?? 0
}

/// The same for the apps a command may use, with the Open and Save panels shown for them.
func used(_ pids: Set<pid_t>) -> Int {
    // A sandboxed app's Open and Save panels are another process's: typing there is using the app.
    let panels = pids.isEmpty ? [] : workspaceApps().filter { PANEL_SERVICES.contains($0.bundleIdentifier ?? "") }.map(\.processIdentifier).filter { !pids.contains($0) }
    var n = pids.reduce(0) { $0 + usedByPerson($1) }
    humanLock.lock()
    for p in panels { n += usedBy[p] ?? 0 }
    humanLock.unlock()
    return n
}

/// Cavvy, and the terminal it may run in: never offered.
let OWN: Set<pid_t> = Set(ancestors().map { pid_t($0) })

var tap: CFMachPort?

/// Watches the session's input, listening only. Needs Accessibility: until it's granted, `watching` is false.
func watch() -> Bool {
    if tap != nil { return true }
    let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .keyDown, .scrollWheel]
    var mask: CGEventMask = 0
    for t in types { mask |= CGEventMask(1) << CGEventMask(t.rawValue) }
    // Where events have been given the process they go to.
    let made = CGEvent.tapCreate(tap: .cgAnnotatedSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, _ in
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }
        } else if event.getIntegerValueField(.eventSourceUserData) != OURS {
            let target = pid_t(truncatingIfNeeded: event.getIntegerValueField(.eventTargetUnixProcessID))
            humanLock.lock()
            humanCount += 1
            if type != .mouseMoved {
                usedBy[target, default: 0] += 1
                usedAt[target] = Date()
                if type == .keyDown {
                    keysTo[target, default: 0] += 1
                    if event.flags.contains(.maskCommand) { commandAt[target] = Date() }
                } else {
                    mouseTo[target, default: 0] += 1
                    if type != .scrollWheel { clickedAt[target] = Date() }
                    let w = Int(event.getIntegerValueField(WINDOW_FIELD))
                    if w != 0 {
                        if usedIn.count > 2000 { usedIn.removeAll() }
                        usedIn[w, default: 0] += 1
                    }
                }
            }
            humanLock.unlock()
        }
        return Unmanaged.passUnretained(event)
    }, userInfo: nil)
    guard let t = made else { return false }
    tap = t
    // The tap lives on the main run loop; asked for from the ops queue, it's added there.
    let source = CFMachPortCreateRunLoopSource(nil, t, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CFRunLoopWakeUp(CFRunLoopGetMain())
    CGEvent.tapEnable(tap: t, enable: true)
    return true
}

/// Stops an action when Cavvy has stopped its token (before it started, too) or the person has used the Mac since it
/// started.
struct Guard {
    let token: String?
    let human: Int
    /// In front, the action uses the person's own pointer and keyboard: their input stops it. In the background it
    /// doesn't: they're working elsewhere.
    var front = true
    /// In the background: the app acted in, and the person's clicks, keys and scrolls into what the agent works in
    /// there when the action started (usedByPerson). Their using it meanwhile stops the action: their typing and the
    /// agent's would mix.
    private var app: pid_t?
    private var appUsed = 0
    init(_ token: String?) {
        self.token = token
        human = humans()
    }
    /// The same guard for an action in the background, in this app.
    func background(_ pid: pid_t) -> Guard {
        var g = self
        g.front = false
        g.app = pid
        g.appUsed = usedByPerson(pid)
        return g
    }
    func check() throws {
        let usedNow = app.map { usedByPerson($0) } ?? 0
        humanLock.lock()
        let stop = closing || (token.map { cancelled.contains($0) } ?? false)
        let now = humanCount
        humanLock.unlock()
        if stop { throw Refusal("Stopped.", "cancelled") }
        if front && now != human { throw Refusal("Stopped: the user used the Mac.", "human") }
        if !front && usedNow != appUsed { throw Refusal("Stopped: the user is using the app.", "human") }
    }
}

// MARK: - Grants

func trusted(prompt: Bool) -> Bool {
    if !prompt { return AXIsProcessTrusted() }
    return AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
}

/// The programs that show macOS's own dialog for a grant ("… would like to record this computer's screen and audio",
/// with Open System Settings and Deny): universalAccessAuthWarn on macOS 27.0 (measured), for Accessibility and Screen
/// Recording both.
let GRANT_DIALOG_OWNERS: Set<String> = ["universalAccessAuthWarn"]

/// Whether macOS has one of its grant dialogs on the screen, looked for up to `seconds` (it comes up a moment after
/// it's asked for). By its owner alone: a window's title takes Screen Recording to read.
func grantDialogs() -> Set<Int> {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return Set(list.filter { GRANT_DIALOG_OWNERS.contains($0[kCGWindowOwnerName as String] as? String ?? "") }.compactMap { $0[kCGWindowNumber as String] as? Int })
}

/// The dialog macOS put up for the grant last asked for: its window, while it's there.
var grantDialog: Int?

/// Waits for a dialog that wasn't there `before` the grant was asked for (one left from another grant, or another
/// app's, isn't this one).
func grantDialogUp(since before: Set<Int>, within seconds: Double) -> Bool {
    let end = Date().addingTimeInterval(seconds)
    repeat {
        if let new = grantDialogs().subtracting(before).first {
            grantDialog = new
            return true
        }
        usleep(100_000)
    } while Date() < end
    grantDialog = nil
    return false
}

/// Acting takes watching too: an action nobody can take over doesn't go.
func needAccessibility(acting: Bool = false) throws {
    if !AXIsProcessTrusted() { throw Refusal("Accessibility isn't on.", "accessibility") }
    if !watch() && acting { throw Refusal("Not done: Cavvy Desktop Control can't watch for the user's mouse and keyboard, so it won't act.", "watch") }
}

// MARK: - Never offered (the list is received at the top)

func neverOffered(name: String, bundleId: String?) -> Bool {
    guard let never = NEVER else { return true }
    let id = (bundleId ?? "").lowercased()
    if id.isEmpty || id.hasPrefix("dev.cavvy") || never.ids.contains(id) { return true }
    let range = NSRange(name.startIndex..., in: name)
    return never.patterns.contains { $0.firstMatch(in: name, range: range) != nil }
}

/// Not an app, or one never offered, or one Cavvy runs in.
func neverOffered(_ pid: pid_t) -> Bool {
    guard let app = NSRunningApplication(processIdentifier: pid), !OWN.contains(pid) else { return true }
    return neverOffered(name: app.localizedName ?? "", bundleId: app.bundleIdentifier)
}

// MARK: - Accessibility

func attribute(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func text(_ v: CFTypeRef?) -> String? {
    guard let v else { return nil }
    if CFGetTypeID(v) == CFStringGetTypeID() { return (v as! String) }
    if CFGetTypeID(v) == CFNumberGetTypeID() || CFGetTypeID(v) == CFBooleanGetTypeID() { return (v as! NSNumber).stringValue }
    if CFGetTypeID(v) == CFAttributedStringGetTypeID() { return (v as! NSAttributedString).string }
    return nil
}

func point(_ v: CFTypeRef?) -> CGPoint? {
    guard let v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero
    return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
}

func size(_ v: CFTypeRef?) -> CGSize? {
    guard let v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var s = CGSize.zero
    return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
}

func elements(_ v: CFTypeRef?) -> [AXUIElement] {
    guard let v, CFGetTypeID(v) == CFArrayGetTypeID() else { return [] }
    return (v as! [AnyObject]).compactMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
}

func flag(_ v: CFTypeRef?) -> Bool {
    guard let v, CFGetTypeID(v) == CFBooleanGetTypeID() else { return false }
    return (v as! Bool)
}

let NAMES = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXIdentifierAttribute, kAXPlaceholderValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXSelectedAttribute, kAXFocusedAttribute, kAXChildrenAttribute, kAXMinimizedAttribute] as [String]

/// Text longer than this is cut (a document's whole text is a text area's value).
let VALUE_MAX = 4000
/// At most this many elements are read from one app.
let NODES_MAX = 3000

/// An app's windows and menu bar as a tree (src/desktop/outline.ts reads it). Frames are in global points, from the
/// top left of the main display.
func describe(_ pid: pid_t) -> [String: Any] {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 2)
    wakeAccessibility(app, pid)
    let covered = uncover(pid)
    var tree = read(app, pid, covered: covered)
    // A page whose links can't be pressed is a browser's short version of it: the full one is asked for (once, while
    // the agent is in the app), and read.
    handleLock.lock()
    let asked = fullPages[pid] != nil
    handleLock.unlock()
    // (A browser nothing has read yet shows no page at all: asked for whatever the first read met.)
    if !asked, tree.control != nil || chromeKind(pid), wakeWeb(app, pid, tree.control) { tree = read(app, pid, covered: covered) }
    touchFullPages(pid)
    return tree.root
}

/// One read of an app (describe). `control`: a link or a button in a web page that has no press action, if the read
/// met one.
func read(_ app: AXUIElement, _ pid: pid_t, covered: Bool = false) -> (root: [String: Any], control: AXUIElement?) {
    var control: AXUIElement?
    var checked = 0
    var count = 0
    // How many elements may be read so far: each window has its share (below).
    var limit = NODES_MAX
    var full = false
    // An app that answers slowly, or has stopped answering, is read for this long at most: every session waits on it.
    var deadline = Date().addingTimeInterval(8)
    var cut = false
    // Each element read is kept under its number ("n"), for an action to name it (elementOf).
    var kept: [AXUIElement] = []
    func node(_ e: AXUIElement, _ depth: Int, menus: Bool, web: Bool = false) -> [String: Any]? {
        if count >= limit {
            full = true
            return nil
        }
        if depth > 50 { return nil }
        if Date() > deadline {
            cut = true
            return nil
        }
        count += 1
        let number = kept.count
        kept.append(e)
        var values: CFArray?
        let got = AXUIElementCopyMultipleAttributeValues(e, NAMES as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values)
        // Not answering: nothing more is asked of it.
        if got == .cannotComplete { deadline = Date() }
        guard got == .success, let v = values as? [AnyObject] else { return nil }
        func at(_ i: Int) -> CFTypeRef? {
            guard i < v.count else { return nil }
            let x = v[i] as CFTypeRef
            // A missing attribute comes back as an AXValue holding an error.
            if CFGetTypeID(x) == AXValueGetTypeID() && AXValueGetType(x as! AXValue) == .axError { return nil }
            return x
        }
        var n: [String: Any] = ["n": number]
        let role = text(at(0)) ?? ""
        n["role"] = role
        if let s = text(at(1)) { n["subrole"] = s }
        if let s = text(at(2)), !s.isEmpty { n["title"] = s }
        if let s = text(at(3)), !s.isEmpty { n["label"] = s }
        if let s = text(at(4)), !s.isEmpty { n["value"] = s.count > VALUE_MAX ? String(s.prefix(VALUE_MAX)) + "…" : s }
        if let s = text(at(5)), !s.isEmpty { n["identifier"] = s }
        if let s = text(at(6)), !s.isEmpty { n["placeholder"] = s }
        if let p = point(at(7)), let s = size(at(8)) { n["frame"] = [p.x, p.y, s.width, s.height].map { Double($0) } }
        if let enabled = at(9), CFGetTypeID(enabled) == CFBooleanGetTypeID(), !(enabled as! Bool) { n["disabled"] = true }
        if flag(at(10)) { n["selected"] = true }
        if flag(at(11)) { n["focused"] = true }
        if flag(at(13)) { n["minimized"] = true }
        var kids = elements(at(12))
        // A closed menu's items are in the tree too: only an open one's are shown.
        if role == "AXMenuBarItem" && !flag(at(10)) { kids = [] }
        if role == "AXMenuBar" && !menus { kids = [] }
        if role == "AXScrollBar" || role == "AXValueIndicator" || role == "AXGrowArea" { kids = [] }
        // The first few controls of a web page are asked what they can do (see describe).
        if web, control == nil, checked < 3, WEB_CONTROLS.contains(role) {
            checked += 1
            if !actionsOf(e).contains(kAXPressAction as String) { control = e }
        }
        let children = kids.compactMap { node($0, depth + 1, menus: menus, web: web || role == "AXWebArea") }
        if !children.isEmpty { n["children"] = children }
        return n
    }
    var root: [String: Any] = ["role": "AXApplication"]
    if let name = NSRunningApplication(processIdentifier: pid)?.localizedName { root["title"] = name }
    var kids: [[String: Any]] = []
    if let bar = attribute(app, kAXMenuBarAttribute), CFGetTypeID(bar) == AXUIElementGetTypeID(), let n = node(bar as! AXUIElement, 1, menus: true) { kids.append(n) }
    var wins = elements(attribute(app, kAXWindowsAttribute)).filter { !cavvyPage(text(attribute($0, kAXTitleAttribute))) }
    // The window the agent works in is read first: what the read has room for goes to it before the app's others.
    let mine = agentWindow(pid)
    if let mine, let i = wins.firstIndex(where: { CFEqual($0, mine.element) }), i > 0 { wins.insert(wins.remove(at: i), at: 0) }
    // The first window (the agent's, else the app's front one) may take most of what a read holds, but every window
    // after it keeps a share: a long page in one doesn't leave the others out of the outline altogether.
    let SHARE = 150
    for (i, w) in wins.enumerated() {
        let after = wins.count - 1 - i
        // The first leaves a share for each of the others (a quarter of the read at most); each one after takes an
        // even part of what's left.
        limit = i == 0 ? NODES_MAX - min(NODES_MAX / 4, after * SHARE) : count + max(1, (NODES_MAX - count) / (after + 1))
        if count >= NODES_MAX { full = true; break }
        guard var n = node(w, 1, menus: false) else { continue }
        if let mine, CFEqual(w, mine.element), wins.count > 1 {
            n["mine"] = true
            if covered { n["covered"] = true }
        }
        kids.append(n)
    }
    root["children"] = kids
    root["truncated"] = full || cut
    root["gen"] = keep(kept, pid)
    return (root, control)
}

// MARK: - Elements, by number

let handleLock = NSLock()
var handleSeq = 0
/// The elements of an app's last reads, by the read's number ("gen"): a ref is used against the read it came from.
/// Enough of them that another session reading the same app meanwhile doesn't push that read out.
var handles: [pid_t: [(gen: Int, elements: [AXUIElement])]] = [:]

func keep(_ elements: [AXUIElement], _ pid: pid_t) -> Int {
    handleLock.lock()
    defer { handleLock.unlock() }
    handleSeq += 1
    var list = handles[pid] ?? []
    list.append((handleSeq, elements))
    if list.count > 16 { list.removeFirst(list.count - 16) }
    handles[pid] = list
    // Apps that have gone.
    if handles.count > 12 { for p in handles.keys where p != pid && NSRunningApplication(processIdentifier: p) == nil { handles[p] = nil } }
    return handleSeq
}

/// The element a command names by "gen" and "node" (from the read the agent's ref came from), if it names one.
func elementOf(_ cmd: [String: Any], _ pid: pid_t) throws -> AXUIElement? {
    guard let gen = int(cmd["gen"]), let n = int(cmd["node"]) else { return nil }
    handleLock.lock()
    let found = handles[pid]?.first(where: { $0.gen == gen })?.elements
    handleLock.unlock()
    guard let list = found, n >= 0, n < list.count else { throw Refusal("Not done: the app was read again since. Take a new snapshot.", "stale") }
    return list[n]
}

/// What's pressed in a web page.
let WEB_CONTROLS: Set<String> = ["AXLink", "AXButton", "AXRadioButton", "AXCheckBox", "AXPopUpButton"]
/// The browsers asked for the full version of their pages, and when each was last read or acted in.
var fullPages: [pid_t: Date] = [:]

/// Chrome and its kin give a short version of a page to whoever reads it: no values (a radio button doesn't say
/// whether it's on) and no press action on its links and controls, so nothing in the page can be used from the
/// background. The full one comes when the app is told a screen reader is there (measured in Chrome's engine,
/// 158: pressable about 2 seconds after). True once `control` can be pressed. The app is told it has gone again
/// when the agent has left it alone for a while (restFullPages): the full version costs the browser work on every
/// page, and changes how its windows animate for tools that move them. Never touched while VoiceOver is on: it's
/// VoiceOver's.
func wakeWeb(_ app: AXUIElement, _ pid: pid_t, _ control: AXUIElement?) -> Bool {
    if NSWorkspace.shared.isVoiceOverEnabled { return false }
    // Already told so by something else (another tool that reads the screen): theirs to leave on, and nothing to wait for.
    if flag(attribute(app, "AXEnhancedUserInterface")) { return false }
    AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    handleLock.lock()
    fullPages[pid] = Date()
    handleLock.unlock()
    // No control met (the page wasn't there to read at all): the time it was measured to take.
    guard let control else {
        usleep(2_500_000)
        return true
    }
    for _ in 0..<30 {
        if actionsOf(control).contains(kAXPressAction as String) {
            // The rest of the page follows its first controls by a moment.
            usleep(500_000)
            return true
        }
        usleep(100_000)
    }
    return false
}

/// Seen in use: an app the agent is still in keeps its full pages.
func touchFullPages(_ pid: pid_t) {
    handleLock.lock()
    if fullPages[pid] != nil { fullPages[pid] = Date() }
    handleLock.unlock()
}

/// Tells the browsers the agent has left alone for `idle` seconds (all of them, as the helper goes) that the screen
/// reader has gone.
func restFullPages(idle: Double) {
    handleLock.lock()
    let due = fullPages.filter { Date().timeIntervalSince($0.value) >= idle }.map(\.key)
    for p in due { fullPages[p] = nil }
    handleLock.unlock()
    if NSWorkspace.shared.isVoiceOverEnabled { return }
    for p in due where NSRunningApplication(processIdentifier: p) != nil {
        let app = AXUIElementCreateApplication(p)
        AXUIElementSetMessagingTimeout(app, 1)
        AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanFalse)
    }
}

/// Chromium and Electron apps build their accessibility tree only once something asks for it this way; asked once for
/// each process.
var woken = Set<pid_t>()
func wakeAccessibility(_ app: AXUIElement, _ pid: pid_t) {
    handleLock.lock()
    let first = woken.insert(pid).inserted
    handleLock.unlock()
    if first { AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) }
}

/// The app with keyboard focus, as accessibility has it (keys go there), else as the workspace has it.
func focusedPid() -> pid_t? {
    let sys = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sys, 1)
    if let v = attribute(sys, kAXFocusedApplicationAttribute), CFGetTypeID(v) == AXUIElementGetTypeID() {
        var pid: pid_t = 0
        if AXUIElementGetPid(v as! AXUIElement, &pid) == .success { return pid }
    }
    return NSWorkspace.shared.frontmostApplication?.processIdentifier
}

/// On-screen windows of these apps (none of the menu bar's or the Dock's), front to back.
func windows(_ pids: Set<pid_t>) -> [[String: Any]] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return list.compactMap { w in
        guard let pid = w[kCGWindowOwnerPID as String] as? Int32, pids.contains(pid), let b = w[kCGWindowBounds as String] as? [String: Any] else { return nil }
        let layer = w[kCGWindowLayer as String] as? Int ?? 0
        let alpha = w[kCGWindowAlpha as String] as? Double ?? 1
        guard layer >= 0, layer < 1000, alpha > 0.05 else { return nil }
        let frame = [b["X"], b["Y"], b["Width"], b["Height"]].map { ($0 as? Double) ?? 0 }
        guard frame[2] > 1, frame[3] > 1 else { return nil }
        return ["pid": Int(pid), "frame": frame, "layer": layer, "n": w[kCGWindowNumber as String] as? Int ?? 0]
    }
}

/// Cavvy's own page in a browser (`cavvy gui`): its title is "Cavvy", or ends " · Cavvy". It's where the person
/// watches and stops the agent: never read, clicked or typed into, whichever browser shows it.
func cavvyPage(_ title: String?) -> Bool {
    // "(2) Cavvy": sessions waiting for the person.
    guard let t = title?.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: #"^\(\d+\)\s*"#, with: "", options: .regularExpression) else { return false }
    return t == "Cavvy" || t.hasSuffix(" · Cavvy") || t.hasPrefix("Cavvy - ") || t.contains(" · Cavvy - ")
}

/// The window an element is in, by its title.
func windowTitle(of e: AXUIElement) -> String? {
    guard let w = attribute(e, kAXWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() else { return nil }
    return text(attribute(w as! AXUIElement, kAXTitleAttribute))
}

/// The open and save panels of a sandboxed app (TextEdit's) are another process's windows, inside that app's tree.
let PANEL_SERVICES: Set<String> = ["com.apple.appkit.xpc.openAndSavePanelService"]

/// Whether a click at a point would reach an approved app: what the accessibility hit-test finds there is an approved
/// app's, inside one of its windows (or one of its own menus), and isn't the Apple menu.
func clickable(_ x: Double, _ y: Double, _ pids: Set<pid_t>) throws {
    let p = CGPoint(x: x, y: y)
    guard NSScreen.screens.contains(where: { globalFrame($0).contains(p) }) else { throw Refusal("Not done: that place is off the screen.", "outside") }
    let sys = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sys, 1)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(sys, Float(x), Float(y), &hit) == .success, let e = hit else { throw Refusal("Not done: what's at that place can't be read.", "outside") }
    var pid: pid_t = 0
    AXUIElementGetPid(e, &pid)
    guard pids.contains(pid) else { throw Refusal("Not done: that place isn't on an app you may use.", "outside") }
    if cavvyPage(windowTitle(of: e)) { throw Refusal("Not done: that's Cavvy's own page.", "outside") }
    // The Apple menu (shut down, log out, System Settings) is in every app's menu bar.
    var el: AXUIElement? = e
    var inMenu = false
    for _ in 0..<12 {
        guard let cur = el else { break }
        let role = text(attribute(cur, kAXRoleAttribute)) ?? ""
        if role == "AXMenuBarItem" || role == "AXMenu" || role == "AXMenuItem" { inMenu = true }
        if role == "AXMenuBarItem", let bar = attribute(cur, kAXParentAttribute), CFGetTypeID(bar) == AXUIElementGetTypeID() {
            if let first = elements(attribute(bar as! AXUIElement, kAXChildrenAttribute)).first, CFEqual(first, cur) { throw Refusal("Not done: the Apple menu isn't an app's.", "outside") }
        }
        guard let parent = attribute(cur, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        el = (parent as! AXUIElement)
    }
    if inMenu { return }
    var owners = pids
    for app in workspaceApps() where PANEL_SERVICES.contains(app.bundleIdentifier ?? "") { owners.insert(app.processIdentifier) }
    let inside = windows(owners).contains { w in
        let f = w["frame"] as! [Double]
        return CGRect(x: f[0], y: f[1], width: f[2], height: f[3]).contains(p)
    }
    if !inside { throw Refusal("Not done: that place isn't on a window of an app you may use.", "outside") }
}

/// The focused app's menu bar items, the Apple menu first.
func menuBarItems(_ app: AXUIElement) -> [AXUIElement] {
    guard let bar = attribute(app, kAXMenuBarAttribute), CFGetTypeID(bar) == AXUIElementGetTypeID() else { return [] }
    return elements(attribute(bar as! AXUIElement, kAXChildrenAttribute))
}

/// Whether keys may go now: an app you may use has focus, the Apple menu isn't open (keys would choose in it), and
/// the focused window isn't Cavvy's own page. With `menus`, also whether one of the app's menus is open (read only
/// then: it's an accessibility call for each menu).
@discardableResult
func typeable(_ pids: Set<pid_t>, menus: Bool = false) throws -> Bool {
    guard let pid = focusedPid(), pids.contains(pid) else { throw Refusal("Not done: an app you may use isn't in front, so keys would go elsewhere.", "front") }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    let items = menuBarItems(app)
    if let apple = items.first, flag(attribute(apple, kAXSelectedAttribute)) { throw Refusal("Not done: the Apple menu is open, and it isn't an app's.", "outside") }
    if let w = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID(), cavvyPage(text(attribute(w as! AXUIElement, kAXTitleAttribute))) { throw Refusal("Not done: that's Cavvy's own page.", "outside") }
    return menus && items.contains { flag(attribute($0, kAXSelectedAttribute)) }
}

/// A screen's frame in global points from the top left of the main display, as CGEvents and accessibility have them.
func globalFrame(_ s: NSScreen) -> CGRect {
    let main = NSScreen.screens.first?.frame.height ?? s.frame.height
    return CGRect(x: s.frame.minX, y: main - s.frame.maxY, width: s.frame.width, height: s.frame.height)
}

// MARK: - Input

let source = CGEventSource(stateID: .privateState)

/// What an action in front took from the person, to give back when it's done: the app they were in, and where their
/// pointer was. `left`: where the action's own mouse events last put the pointer.
var borrowed: (app: NSRunningApplication, pointer: CGPoint?, by: pid_t)?
var left: CGPoint?

func post(_ e: CGEvent?) {
    guard let e else { return }
    e.setIntegerValueField(.eventSourceUserData, value: OURS)
    if ![.keyDown, .keyUp, .flagsChanged, .scrollWheel].contains(e.type) { left = e.location }
    e.post(tap: .cghidEventTap)
}

/// After an action in front: the app the person was in comes back to the front, and their pointer goes back where it
/// was. Not when they've gone somewhere else themselves meanwhile, and the pointer only if they haven't moved it.
func giveBack() -> [String: Any] {
    guard let b = borrowed else { return ["back": false] }
    borrowed = nil
    defer { left = nil }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == b.by, !b.app.isTerminated else { return ["back": false] }
    if let to = b.pointer, let at = left, let now = CGEvent(source: nil)?.location, abs(now.x - at.x) < 2, abs(now.y - at.y) < 2 {
        post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: to, mouseButton: .left))
        left = nil
    }
    b.app.activate()
    let end = Date().addingTimeInterval(1)
    while Date() < end, NSWorkspace.shared.frontmostApplication?.processIdentifier == b.by { usleep(30_000) }
    return ["back": NSWorkspace.shared.frontmostApplication?.processIdentifier != b.by]
}

func pause(_ ms: Int, _ g: Guard) throws {
    var left = ms
    while left > 0 {
        let step = min(left, 10)
        usleep(useconds_t(step * 1000))
        left -= step
        try g.check()
    }
}

func mouseTypes(_ button: String) -> (CGEventType, CGEventType, CGEventType, CGMouseButton) {
    switch button {
    case "right": return (.rightMouseDown, .rightMouseUp, .rightMouseDragged, .right)
    case "middle": return (.otherMouseDown, .otherMouseUp, .otherMouseDragged, .center)
    default: return (.leftMouseDown, .leftMouseUp, .leftMouseDragged, .left)
    }
}

func click(_ x: Double, _ y: Double, button: String, count: Int, holdMs: Int, pids: Set<pid_t>, _ g: Guard) throws {
    try g.check()
    try clickable(x, y, pids)
    let p = CGPoint(x: x, y: y)
    let (down, up, _, b) = mouseTypes(button)
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: b))
    try pause(40, g)
    for i in 1...max(1, count) {
        // Right before it's sent: what's there now.
        try clickable(x, y, pids)
        try g.check()
        let d = CGEvent(mouseEventSource: source, mouseType: down, mouseCursorPosition: p, mouseButton: b)
        d?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(d)
        // Down, it comes up: the click is done, so it isn't stopped halfway.
        usleep(useconds_t(max(0, min(holdMs, 1000)) * 1000))
        let u = CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: p, mouseButton: b)
        u?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(u)
        if i < count { usleep(40_000) }
    }
}

func drag(from: CGPoint, to: CGPoint, durationMs: Int, pids: Set<pid_t>, _ g: Guard) throws {
    try g.check()
    try clickable(Double(from.x), Double(from.y), pids)
    try clickable(Double(to.x), Double(to.y), pids)
    let (down, up, dragged, b) = mouseTypes("left")
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: from, mouseButton: b))
    try pause(40, g)
    try clickable(Double(from.x), Double(from.y), pids)
    post(CGEvent(mouseEventSource: source, mouseType: down, mouseCursorPosition: from, mouseButton: b))
    var dropped = false
    // Stopped or refused: back where it started, so nothing is dropped anywhere else.
    defer {
        if !dropped {
            post(CGEvent(mouseEventSource: source, mouseType: dragged, mouseCursorPosition: from, mouseButton: b))
            post(CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: from, mouseButton: b))
        }
    }
    let steps = max(4, durationMs / 16)
    for i in 1..<steps {
        let t = Double(i) / Double(steps)
        post(CGEvent(mouseEventSource: source, mouseType: dragged, mouseCursorPosition: CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t), mouseButton: b))
        try pause(max(1, durationMs / steps), g)
    }
    // Right before the drop: what's there now.
    try clickable(Double(to.x), Double(to.y), pids)
    try g.check()
    post(CGEvent(mouseEventSource: source, mouseType: dragged, mouseCursorPosition: to, mouseButton: b))
    post(CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: to, mouseButton: b))
    dropped = true
}

func scroll(_ x: Double, _ y: Double, dx: Int, dy: Int, pids: Set<pid_t>, _ g: Guard) throws {
    try g.check()
    try clickable(x, y, pids)
    let p = CGPoint(x: x, y: y)
    // A wheel turns what's under the pointer.
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    try pause(40, g)
    var left = (dx, dy)
    while left.0 != 0 || left.1 != 0 {
        try clickable(x, y, pids)
        let sx = max(-3, min(3, left.0))
        let sy = max(-3, min(3, left.1))
        post(CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: Int32(sy), wheel2: Int32(sx), wheel3: 0))
        left = (left.0 - sx, left.1 - sy)
        try pause(30, g)
    }
}

let NAMED_KEYS: [String: CGKeyCode] = [
    "enter": 36, "return": 36, "tab": 48, "space": 49, "backspace": 51, "delete": 117, "escape": 53,
    "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]

/// The key that types each character on the current keyboard layout (and whether it takes Shift): so Meta+Z is the
/// key that types "z" here, wherever a layout puts it. Read on the main thread, as the input source APIs want.
func layoutKeys() -> [String: (CGKeyCode, Bool)] {
    var map: [String: (CGKeyCode, Bool)] = [:]
    guard let src = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(), let ptr = TISGetInputSourceProperty(src, kTISPropertyUnicodeKeyLayoutData) else { return map }
    let data = Unmanaged<CFData>.fromOpaque(ptr).takeUnretainedValue() as Data
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        guard let layout = raw.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
        for shift in [false, true] {
            for code in 0..<128 {
                var dead: UInt32 = 0
                var length = 0
                var chars = [UniChar](repeating: 0, count: 4)
                let mods: UInt32 = shift ? UInt32((shiftKey >> 8) & 0xFF) : 0
                let r = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), mods, UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &length, &chars)
                if r == noErr, length > 0 {
                    let s = String(utf16CodeUnits: chars, count: length)
                    if map[s] == nil { map[s] = (CGKeyCode(code), shift) }
                }
            }
        }
    }
    return map
}

/// What each key types with Command held, on the current layout: a non-Latin layout's Command keys are Latin ones,
/// which is how shortcuts are matched there.
func commandChars() -> [CGKeyCode: String] {
    var map: [CGKeyCode: String] = [:]
    guard let src = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(), let ptr = TISGetInputSourceProperty(src, kTISPropertyUnicodeKeyLayoutData) else { return map }
    let data = Unmanaged<CFData>.fromOpaque(ptr).takeUnretainedValue() as Data
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        guard let layout = raw.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
        for code in 0..<128 {
            var dead: UInt32 = 0
            var length = 0
            var chars = [UniChar](repeating: 0, count: 4)
            let r = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), UInt32((cmdKey >> 8) & 0xFF), UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &length, &chars)
            if r == noErr, length > 0 { map[CGKeyCode(code)] = String(utf16CodeUnits: chars, count: length).lowercased() }
        }
    }
    return map
}

var keysOfLayout: [String: (CGKeyCode, Bool)] = [:]
var commandOfKey: [CGKeyCode: String] = [:]
func refreshLayout() {
    let read = { keysOfLayout = layoutKeys(); commandOfKey = commandChars() }
    if Thread.isMainThread { read() } else { DispatchQueue.main.sync(execute: read) }
}

func flags(_ modifiers: [String]) -> CGEventFlags {
    var f: CGEventFlags = []
    for m in modifiers {
        switch m {
        case "cmd": f.insert(.maskCommand)
        case "shift": f.insert(.maskShift)
        case "alt": f.insert(.maskAlternate)
        case "ctrl": f.insert(.maskControl)
        default: break
        }
    }
    return f
}

/// The key that types this character on the current layout, without Shift.
func plainKey(_ ch: String) -> CGKeyCode? {
    guard let (c, shift) = keysOfLayout[ch], !shift else { return nil }
    return c
}

/// The keys that make a character in a shortcut: where it is on this layout without Shift, where Command makes it
/// (a non-Latin layout's), and where it is on a US keyboard (`us`), which some shortcuts are matched by.
func shortcutKeys(_ ch: String, us: CGKeyCode) -> Set<CGKeyCode> {
    var keys: Set<CGKeyCode> = [us]
    if let c = plainKey(ch) { keys.insert(c) }
    for (c, s) in commandOfKey where s == ch { keys.insert(c) }
    return keys
}

/// Shortcuts no app's own, by the key and modifiers that go out: logging out, locking the screen, force quit,
/// pictures of the whole screen, and moving keyboard focus out of the app (Control-F2 to F8: the menu bar, whence keys
/// could reach the Apple menu, the Dock, the status menus).
func systemShortcut(_ code: CGKeyCode, _ f: CGEventFlags) -> Bool {
    let cmd = f.contains(.maskCommand)
    if cmd && (f.contains(.maskShift) || f.contains(.maskControl)) && shortcutKeys("q", us: 12).contains(code) { return true }
    if cmd && f.contains(.maskAlternate) && code == 53 { return true }
    let shots: [(String, CGKeyCode)] = [("3", 20), ("4", 21), ("5", 23), ("6", 22)]
    if cmd && f.contains(.maskShift) && shots.contains(where: { shortcutKeys($0.0, us: $0.1).contains(code) }) { return true }
    if f.contains(.maskControl) && [120, 99, 118, 96, 97, 98, 100].contains(code) { return true }
    return false
}

/// One of the Apple menu's own shortcuts, by key and modifiers, in the app that has focus.
func appleMenuShortcut(_ code: CGKeyCode, _ f: CGEventFlags, _ pid: pid_t) -> Bool {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    guard let apple = menuBarItems(app).first, let menu = elements(attribute(apple, kAXChildrenAttribute)).first else { return false }
    for item in elements(attribute(menu, kAXChildrenAttribute)) {
        guard let ch = text(attribute(item, kAXMenuItemCmdCharAttribute))?.lowercased(), keysOfLayout[ch]?.0 == code || commandOfKey[code] == ch else { continue }
        // kAXMenuItemModifier: Shift 1, Option 2, Control 4, no Command 8.
        let m = Int(text(attribute(item, kAXMenuItemCmdModifiersAttribute)) ?? "0") ?? 0
        if f.contains(.maskCommand) == (m & 8 == 0) && f.contains(.maskShift) == (m & 1 != 0) && f.contains(.maskAlternate) == (m & 2 != 0) && f.contains(.maskControl) == (m & 4 != 0) { return true }
    }
    return false
}

func press(_ key: String, modifiers: [String], pids: Set<pid_t>, _ g: Guard) throws {
    var code: CGKeyCode
    var extra: CGEventFlags = []
    if let named = NAMED_KEYS[key.lowercased()] {
        code = named
        if key.lowercased().hasPrefix("arrow") { extra = [.maskNumericPad, .maskSecondaryFn] }
    } else {
        refreshLayout()
        guard let (c, shift) = keysOfLayout[key] else { throw Refusal("There's no key for \"\(key)\" on this keyboard layout.") }
        code = c
        // A character typed with Shift ("!", "?") takes it.
        if shift { extra.insert(.maskShift) }
    }
    let f = flags(modifiers).union(extra)
    if systemShortcut(code, f) || (focusedPid().map { appleMenuShortcut(code, f, $0) } ?? false) { throw Refusal("Not done: that shortcut is the system's, not the app's.", "system") }
    // Checked before the key goes: once it's down, it's pressed.
    try g.check()
    // Left and right move between open menus, round to the Apple menu: a menu is clicked instead.
    if try typeable(pids, menus: code == 123 || code == 124), code == 123 || code == 124 { throw Refusal("Not done: with a menu open, moving between menus could reach the Apple menu. Click the menu instead.", "outside") }
    let d = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)
    d?.flags = f
    post(d)
    usleep(20_000)
    let u = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    u?.flags = f
    post(u)
}

/// Types text as characters (whatever the layout), a key at a time, each only while an approved app has focus.
/// Returns how many characters went.
func typeText(_ s: String, gapMs: Int, pids: Set<pid_t>, _ g: Guard) throws -> Int {
    var sent = 0
    // What was typed before a stop is said with it (code "human:12").
    func stop(_ r: Refusal) -> Refusal { sent > 0 ? Refusal(r.message, r.code + ":\(sent)") : r }
    for ch in s {
        do {
            try g.check()
            try typeable(pids)
        } catch let r as Refusal {
            throw stop(r)
        }
        if ch == "\n" || ch == "\r\n" || ch == "\t" {
            let code: CGKeyCode = ch == "\t" ? 48 : 36
            post(CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true))
            post(CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false))
        } else {
            let units = Array(String(ch).utf16)
            for down in [true, false] {
                let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
                e?.flags = []
                e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                post(e)
            }
        }
        sent += 1
        do {
            try pause(gapMs, g)
        } catch let r as Refusal {
            throw stop(r)
        }
    }
    return sent
}

// MARK: - In the background

/// An app's own process, and the open and save panels shown for it (another process's, inside its tree).
func owners(_ pid: pid_t) -> Set<pid_t> {
    var all: Set<pid_t> = [pid]
    for app in workspaceApps() where PANEL_SERVICES.contains(app.bundleIdentifier ?? "") { all.insert(app.processIdentifier) }
    return all
}

func pidOf(_ e: AXUIElement) -> pid_t {
    var pid: pid_t = 0
    AXUIElementGetPid(e, &pid)
    return pid
}

func roleOf(_ e: AXUIElement) -> String { text(attribute(e, kAXRoleAttribute)) ?? "" }

func actionsOf(_ e: AXUIElement) -> Set<String> {
    var names: CFArray?
    return AXUIElementCopyActionNames(e, &names) == .success ? Set(names as? [String] ?? []) : []
}

func frameOf(_ e: AXUIElement) -> CGRect? {
    guard let p = point(attribute(e, kAXPositionAttribute)), let s = size(attribute(e, kAXSizeAttribute)) else { return nil }
    return CGRect(origin: p, size: s)
}

func settable(_ e: AXUIElement, _ name: String) -> Bool {
    var yes: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(e, name as CFString, &yes) == .success && yes.boolValue
}

func parentOf(_ e: AXUIElement) -> AXUIElement? {
    guard let p = attribute(e, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { return nil }
    return (p as! AXUIElement)
}

/// Whether an element is in the Apple menu (the menu bar's first item, the same in every app: shut down, log out).
func inAppleMenu(_ e: AXUIElement) -> Bool {
    var el: AXUIElement? = e
    for _ in 0..<12 {
        guard let cur = el else { return false }
        if roleOf(cur) == "AXMenuBarItem", let bar = parentOf(cur) {
            if let first = elements(attribute(bar, kAXChildrenAttribute)).first, CFEqual(first, cur) { return true }
            return false
        }
        el = parentOf(cur)
    }
    return false
}

/// Whether an element of another process (an open or save panel's service) is shown for this app: it's inside one of
/// the app's own windows, or under an element of the app's. Each sandboxed app has such a service of its own, so the
/// process alone doesn't say whose panel it is.
func shownFor(_ e: AXUIElement, _ pid: pid_t) -> Bool {
    let app = AXUIElementCreateApplication(pid)
    let mine = elements(attribute(app, kAXWindowsAttribute))
    for name in [kAXWindowAttribute, kAXTopLevelUIElementAttribute] {
        if let w = attribute(e, name as String), CFGetTypeID(w) == AXUIElementGetTypeID(), mine.contains(where: { CFEqual($0, w) }) { return true }
    }
    var el = parentOf(e)
    for _ in 0..<60 {
        guard let cur = el else { return false }
        if pidOf(cur) == pid { return true }
        el = parentOf(cur)
    }
    return false
}

/// Whether an element is a command in the Services menu (in the app's own menu, the menu bar's second): those run
/// other apps' commands (a new terminal at a folder, a shell script of the person's), which no app's yes covers.
func inServices(_ e: AXUIElement) -> Bool {
    var el = parentOf(e)
    var submenu = false
    for _ in 0..<12 {
        guard let cur = el else { return false }
        let role = roleOf(cur)
        if role == "AXMenuItem" { submenu = true }
        if role == "AXMenuBarItem" {
            guard submenu, let bar = parentOf(cur) else { return false }
            let items = elements(attribute(bar, kAXChildrenAttribute))
            return items.count > 1 && CFEqual(items[1], cur)
        }
        el = parentOf(cur)
    }
    return false
}

/// How an accessibility action went. An app that doesn't answer in time (the action opened a dialog that waits) may
/// well have done it: it's never tried again another way, which could do it twice.
enum Did { case yes, no, unsure }

func perform(_ e: AXUIElement, _ action: String) -> Did {
    switch AXUIElementPerformAction(e, action as CFString) {
    case .success: return .yes
    case .cannotComplete: return .unsure
    default: return .no
    }
}

/// Whether an app is built on Chrome's engine (a browser of its kind, or an Electron app): its bundle carries the
/// engine's own crash handler. Found once for each process.
var chromeKinds: [pid_t: Bool] = [:]
func chromeKind(_ pid: pid_t) -> Bool {
    handleLock.lock()
    let known = chromeKinds[pid]
    handleLock.unlock()
    if let known { return known }
    var found = false
    if let frameworks = NSRunningApplication(processIdentifier: pid)?.bundleURL?.appendingPathComponent("Contents/Frameworks"),
       let names = try? FileManager.default.contentsOfDirectory(atPath: frameworks.path) {
        for name in names where name.hasSuffix(".framework") && !found {
            let base = frameworks.appendingPathComponent(name)
            let versions = (try? FileManager.default.contentsOfDirectory(atPath: base.appendingPathComponent("Versions").path)) ?? []
            found = (["Helpers"] + versions.map { "Versions/\($0)/Helpers" }).contains { FileManager.default.fileExists(atPath: base.appendingPathComponent($0).appendingPathComponent("chrome_crashpad_handler").path) }
        }
    }
    handleLock.lock()
    if chromeKinds.count > 64 { chromeKinds.removeAll() }
    chromeKinds[pid] = found
    handleLock.unlock()
    return found
}

/// A browser of Chrome's kind shows no page in a window that lies wholly under another of its own windows: a page
/// loaded there has nothing in it to read or press until some of the window shows (measured in Chrome's engine,
/// 158; under another app's window it reads as usual). So the agent's window, in such a browser, is kept from lying
/// wholly under one: behind the person's own app it's made the browser's front window; when the person is in the
/// browser, in the window over it, it's moved so that a strip of it shows past theirs, where the screen has room.
/// True when it's still wholly covered (their window fills the screen): the outline says so.
func uncover(_ pid: pid_t) -> Bool {
    guard chromeKind(pid), let mine = agentWindow(pid) else { return false }
    let all = serverWindows(pid)
    guard let i = all.firstIndex(where: { $0.number == mine.number }) else { return false }
    let me = all[i]
    let own = Set(ownWindows(pid).compactMap(windowNumber))
    guard let over = all[..<i].first(where: { own.contains($0.number) && $0.onScreen && $0.frame.contains(me.frame) }) else { return false }
    if focusedPid() != pid {
        AXUIElementSetAttributeValue(mine.element, kAXMainAttribute as CFString, kCFBooleanTrue)
        usleep(400_000)
        return false
    }
    // Past the right edge of theirs, else the left, else the bottom: wherever the screen goes on.
    let strip: CGFloat = 36
    guard let screen = NSScreen.screens.map(globalFrame).first(where: { $0.intersects(over.frame) }) else { return true }
    var to: CGPoint?
    if over.frame.maxX + strip <= screen.maxX { to = CGPoint(x: over.frame.maxX + strip - me.frame.width, y: me.frame.minY) }
    else if over.frame.minX - strip >= screen.minX { to = CGPoint(x: over.frame.minX - strip, y: me.frame.minY) }
    else if over.frame.maxY + strip <= screen.maxY { to = CGPoint(x: me.frame.minX, y: over.frame.maxY + strip - me.frame.height) }
    guard var p = to, let v = AXValueCreate(.cgPoint, &p) else { return true }
    AXUIElementSetAttributeValue(mine.element, kAXPositionAttribute as CFString, v)
    usleep(400_000)
    guard let now = frameOf(mine.element) else { return true }
    return over.frame.contains(now)
}

/// What an action can leave behind, put right for a moment after it:
/// - The app brings itself forward (a new window in Chrome does; so does Chrome starting). That isn't what the
///   background is for: the app the person was in is given the front back, unless they went to the other app
///   themselves meanwhile.
/// - The app has a new window (a new document, a new browser window): it's the agent's from now on.
/// - The person is in that app themselves, and the agent's window has come in front of theirs (a new one does) and
///   taken their keyboard: the window they were in is put back in front of it, unless they clicked in the app
///   meanwhile (then where they are is their choice).
func tidyAfter(_ pid: pid_t, was: NSRunningApplication?, had: Set<Int>? = nil, main: AXUIElement? = nil, seconds: Double = 1.6) {
    let theirsApp = was?.processIdentifier == pid
    if was == nil || (theirsApp && had == nil) || was?.isTerminated == true { return }
    let since = Date()
    DispatchQueue.global(qos: .userInitiated).async {
        let end = since.addingTimeInterval(seconds)
        var adopted = had == nil
        while Date() < end {
            usleep(60_000)
            // A click or a shortcut of the person's in the app meanwhile: a window that opens or comes forward there
            // is their doing, and stays as they put it.
            humanLock.lock()
            let chose = (clickedAt[pid].map { $0 > since } ?? false) || (commandAt[pid].map { $0 > since } ?? false)
            humanLock.unlock()
            if chose && (theirsApp || !adopted) { return }
            if !adopted, let had, let fresh = ownWindows(pid).first(where: { w in windowNumber(w).map { !had.contains($0) } ?? false }) {
                adopted = true
                aim(pid, fresh)
            }
            if theirsApp {
                guard let main, !roleOf(main).isEmpty, let cur = mainWindow(pid), !CFEqual(cur, main), let mine = agentWindow(pid), CFEqual(cur, mine.element) else { continue }
                AXUIElementSetAttributeValue(main, kAXMainAttribute as CFString, kCFBooleanTrue)
                // The app is already in front, so raising one of its windows changes nothing else.
                AXUIElementPerformAction(main, kAXRaiseAction as CFString)
                continue
            }
            guard let was, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { continue }
            humanLock.lock()
            let theirs = usedAt[pid].map { $0 > since } ?? false
            humanLock.unlock()
            if theirs { return }
            was.activate()
            usleep(150_000)
        }
    }
}

/// The window an element is in (itself, when it's one).
func windowOf(_ e: AXUIElement) -> AXUIElement? {
    if roleOf(e) == "AXWindow" { return e }
    guard let w = attribute(e, kAXWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() else { return nil }
    return (w as! AXUIElement)
}

/// A window as the window server has it.
struct Win {
    let number: Int
    let frame: CGRect
    let onScreen: Bool
}

/// An app's windows as the window server has them (its Open and Save panels' too): those on the screen front to
/// back, then the rest (another Space, or kept off the screen). The list of every window isn't in that order
/// (measured), so the ones on the screen are asked for by themselves.
func serverWindows(_ pid: pid_t) -> [Win] {
    let mine = owners(pid)
    var out: [Win] = []
    var seen = Set<Int>()
    for (option, onScreen) in [(CGWindowListOption.optionOnScreenOnly, true), (CGWindowListOption.optionAll, false)] {
        let list = CGWindowListCopyWindowInfo([option, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for w in list {
            guard let owner = w[kCGWindowOwnerPID as String] as? Int32, mine.contains(owner), let b = w[kCGWindowBounds as String] as? [String: Any], let n = w[kCGWindowNumber as String] as? Int, !seen.contains(n) else { continue }
            let layer = w[kCGWindowLayer as String] as? Int ?? 0
            let r = CGRect(x: b["X"] as? Double ?? 0, y: b["Y"] as? Double ?? 0, width: b["Width"] as? Double ?? 0, height: b["Height"] as? Double ?? 0)
            guard layer >= 0, layer < 1000, r.width > 1, r.height > 1 else { continue }
            seen.insert(n)
            out.append(Win(number: n, frame: r, onScreen: onScreen))
        }
    }
    return out
}

/// The window server's number for a window element: asked of macOS, else found by the window's place and size.
func windowNumber(_ w: AXUIElement) -> Int? {
    var id: CGWindowID = 0
    if let f = windowOfElement, f(w, &id) == .success, id != 0 { return Int(id) }
    guard let frame = frameOf(w) else { return nil }
    let same = serverWindows(pidOf(w)).filter { abs($0.frame.minX - frame.minX) < 2 && abs($0.frame.minY - frame.minY) < 2 && abs($0.frame.width - frame.width) < 2 && abs($0.frame.height - frame.height) < 2 }
    return same.count == 1 ? same[0].number : nil
}

/// Whether a window element is one of an app's ordinary windows (a document, a browser window, its settings): not a
/// sheet, a dialog, a menu, a popover or a bubble (a browser's "Translate this page?" is a window too).
func ordinary(_ w: AXUIElement) -> Bool {
    roleOf(w) == "AXWindow" && text(attribute(w, kAXSubroleAttribute)) == "AXStandardWindow"
}

/// An app's ordinary windows, as elements.
func ownWindows(_ pid: pid_t) -> [AXUIElement] {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    return elements(attribute(app, kAXWindowsAttribute)).filter(ordinary)
}

/// The window an app's keys go to.
func mainWindow(_ pid: pid_t) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    guard let w = attribute(app, kAXFocusedWindowAttribute) ?? attribute(app, kAXMainWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() else { return nil }
    return (w as! AXUIElement)
}

func mainNumber(_ pid: pid_t) -> Int? { mainWindow(pid).flatMap(windowNumber) }

/// The window the agent works in, by app: the one it last acted in, or one its action just opened. Its keys go there
/// when a command names no element, its pictures show that window, it's read first, and the person's use of the app's
/// other windows isn't counted as use of it.
var aimed: [pid_t: AXUIElement] = [:]
var aimedNumber: [pid_t: Int] = [:]

func aim(_ pid: pid_t, _ w: AXUIElement) {
    let n = windowNumber(w)
    handleLock.lock()
    aimed[pid] = w
    aimedNumber[pid] = n
    handleLock.unlock()
}

/// The agent's window in an app, if it has one that's still there.
func agentWindow(_ pid: pid_t) -> (element: AXUIElement, number: Int)? {
    handleLock.lock()
    let w = aimed[pid]
    let n = aimedNumber[pid]
    handleLock.unlock()
    guard let w, let n else { return nil }
    // Closed since: the app has no such window any more.
    if roleOf(w).isEmpty {
        handleLock.lock()
        aimed[pid] = nil
        aimedNumber[pid] = nil
        handleLock.unlock()
        return nil
    }
    return (w, n)
}

func noteWindow(_ pid: pid_t, _ e: AXUIElement?) {
    // A sheet, a dialog or a bubble isn't where the agent works: the window stays the one it was.
    guard let e, let w = windowOf(e), ordinary(w) else { return }
    aim(pid, w)
}

/// Keys sent to an app's process go to its main window, whichever that is: not to the window an element is in
/// (measured with Chrome and TextEdit: a key that names another window still goes to the main one). So before keys
/// go, the window the agent works in is made the app's main one, which doesn't bring the app forward. Not while the
/// person is in the app themselves: in another window their keys and the agent's would both land there, and in the
/// agent's window a moment ago they're typing in it.
func aimKeys(_ pid: pid_t, at e: AXUIElement?) throws {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    let inFront = focusedPid() == pid
    guard let want = e.flatMap(windowOf) ?? agentWindow(pid)?.element else {
        if inFront, recentlyUsed(pid) { throw Refusal("Stopped: the user is using the app.", "human") }
        return
    }
    if let cur = mainWindow(pid), CFEqual(cur, want) {
        if inFront, recentlyUsed(pid) { throw Refusal("Stopped: the user is using the app.", "human") }
        return
    }
    if inFront { throw Refusal("Not done: the user is in another window of this app, and keys would go there. Use what can be clicked or set (buttons, links, fields), or try again when they've left the app.", "busy") }
    AXUIElementSetAttributeValue(want, kAXMainAttribute as CFString, kCFBooleanTrue)
    for i in 0..<12 {
        if let cur = mainWindow(pid), CFEqual(cur, want) { return }
        if i == 5 { AXUIElementSetAttributeValue(app, kAXFocusedWindowAttribute as CFString, want) }
        usleep(30_000)
    }
    throw Refusal("Not done: keys can't reach that window while the app is in the background.", "nofield")
}

/// Whether an element is in a window behind the one the person is in, in the app they're using.
func behindPerson(_ pid: pid_t, _ e: AXUIElement) -> Bool {
    guard focusedPid() == pid, let w = windowOf(e), let cur = mainWindow(pid) else { return false }
    return !CFEqual(w, cur)
}

/// Whether the person clicked or typed in an app in the last few seconds.
func recentlyUsed(_ pid: pid_t) -> Bool {
    humanLock.lock()
    defer { humanLock.unlock() }
    return usedAt[pid].map { Date().timeIntervalSince($0) < 3 } ?? false
}

/// Whether keys may go to an app in the background: not while its Apple menu is open (they'd choose in it), nor a
/// key that moves between open menus, round to it.
func keysAllowed(_ pid: pid_t, between: Bool = false) throws {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    let items = menuBarItems(app)
    if let apple = items.first, flag(attribute(apple, kAXSelectedAttribute)) { throw Refusal("Not done: the Apple menu is open, and it isn't an app's.", "outside") }
    if between && items.contains(where: { flag(attribute($0, kAXSelectedAttribute)) }) { throw Refusal("Not done: with a menu open, moving between menus could reach the Apple menu. Use action=menu instead.", "outside") }
}

/// What an action in the background may use: an element of the app it names (or of a panel shown for it), not in the
/// Apple menu, not in Cavvy's own page.
func usable(_ e: AXUIElement, _ pid: pid_t) throws {
    let own = pidOf(e)
    guard own == pid || (owners(pid).contains(own) && shownFor(e, pid)) else { throw Refusal("Not done: that isn't in the app you may use.", "outside") }
    if inAppleMenu(e) { throw Refusal("Not done: the Apple menu isn't an app's.", "outside") }
    if inServices(e) { throw Refusal("Not done: Services run other apps' commands, not this app's.", "outside") }
    if cavvyPage(windowTitle(of: e)) { throw Refusal("Not done: that's Cavvy's own page.", "outside") }
}

/// What's at a point in an app, as the app itself says (whatever covers it on the screen).
func hit(_ pid: pid_t, _ p: CGPoint) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    var found: AXUIElement?
    return AXUIElementCopyElementAtPosition(app, Float(p.x), Float(p.y), &found) == .success ? found : nil
}

/// The window of an app that holds a point: its frontmost one on the screen, else one on another Space.
func windowAt(_ pid: pid_t, _ p: CGPoint) -> Win? {
    let at = serverWindows(pid).filter { $0.frame.contains(p) }
    return at.first(where: { $0.onScreen }) ?? at.first
}

/// A point must be in one of the app's windows.
func inWindow(_ pid: pid_t, _ p: CGPoint) throws -> Win {
    guard let w = windowAt(pid, p) else { throw Refusal("Not done: that place isn't on a window of the app. Take a new screenshot: its windows may have moved.", "outside") }
    return w
}

/// The window a click, a drag or a scroll goes to. An element's own window, wherever it is among the app's. For a
/// place: the app's frontmost window there, unless that's another of the app's own windows lying over the one the
/// agent works in (the person's, say): then the agent's, which takes the event from behind it.
func windowFor(_ pid: pid_t, element e: AXUIElement?, at p: CGPoint) throws -> Win {
    if let e, let w = windowOf(e), let n = windowNumber(w), let win = serverWindows(pid).first(where: { $0.number == n }) {
        guard win.frame.contains(p) else { throw Refusal("Not done: that's outside what its window shows. Scroll to it first.", "outside") }
        return win
    }
    let top = try inWindow(pid, p)
    if e == nil, let mine = agentWindow(pid), mine.number != top.number, let win = serverWindows(pid).first(where: { $0.number == mine.number }), win.frame.contains(p),
       ownWindows(pid).contains(where: { windowNumber($0) == top.number }) { return win }
    return top
}

/// Mouse events reach an app in the background only with their place in the window on them.
func needBackgroundMouse() throws {
    if setWindowLocation == nil { throw Refusal("Not done: this macOS doesn't take a click for an app in the background.", "nofield") }
}

/// Events for one process only: they reach that app, wherever it is on the screen, and nothing else.
func post(_ e: CGEvent?, to pid: pid_t, in w: Win? = nil) {
    guard let e else { return }
    e.setIntegerValueField(.eventSourceUserData, value: OURS)
    // A mouse event goes to a window, at a place in it: both are said here, since nothing on the screen decides them
    // for an event that doesn't pass through it.
    if let w {
        e.setIntegerValueField(WINDOW_FIELD, value: Int64(w.number))
        e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(w.number))
        e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(w.number))
        setWindowLocation?(e, CGPoint(x: e.location.x - w.frame.minX, y: e.location.y - w.frame.minY))
    }
    e.postToPid(pid)
}

func mouse(_ pid: pid_t, _ p: CGPoint, in w: Win, button: String, count: Int, _ g: Guard) throws {
    try needBackgroundMouse()
    let (down, up, _, b) = mouseTypes(button)
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: b), to: pid, in: w)
    usleep(30_000)
    for i in 1...max(1, min(3, count)) {
        try g.check()
        let d = CGEvent(mouseEventSource: source, mouseType: down, mouseCursorPosition: p, mouseButton: b)
        d?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(d, to: pid, in: w)
        usleep(50_000)
        let u = CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: p, mouseButton: b)
        u?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(u, to: pid, in: w)
        if i < count { usleep(40_000) }
    }
}

let TEXT_ROLES: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXSecureTextField"]
let ROW_ROLES: Set<String> = ["AXRow", "AXOutlineRow"]

/// Presses, focuses or selects an element the way its kind is used; nil when it has none (a mouse click is sent
/// instead). What's clicked may be the text or picture inside a button or a row: its parents are tried, a few up.
/// `sure` is false when the app didn't answer the action in time: it has gone, as far as can be told.
func use(_ e: AXUIElement, button: String, count: Int) -> (how: String, sure: Bool)? {
    func went(_ d: Did, _ how: String) -> (how: String, sure: Bool)? { d == .no ? nil : (how, d == .yes) }
    var el: AXUIElement? = e
    for depth in 0..<4 {
        guard let cur = el else { return nil }
        let role = roleOf(cur)
        let acts = actionsOf(cur)
        if button == "right" {
            if acts.contains(kAXShowMenuAction as String), let r = went(perform(cur, kAXShowMenuAction as String), "menu") { return r }
        } else if count >= 2 {
            if acts.contains("AXOpen"), let r = went(perform(cur, "AXOpen"), "open") { return r }
        } else {
            if TEXT_ROLES.contains(role) {
                // Focus brings the field's window forward in its app: not over the window the person is in. The field
                // is there to type into all the same (text goes in by value).
                if behindPerson(pidOf(cur), cur) { return ("found", true) }
                return AXUIElementSetAttributeValue(cur, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success ? ("focus", true) : nil
            }
            if acts.contains(kAXPressAction as String), let r = went(perform(cur, kAXPressAction as String), "press") { return r }
            if ROW_ROLES.contains(role), settable(cur, kAXSelectedAttribute as String), AXUIElementSetAttributeValue(cur, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success { return ("select", true) }
            if acts.contains(kAXPickAction as String), let r = went(perform(cur, kAXPickAction as String), "press") { return r }
        }
        // Only what's inside something used whole: a window or a page isn't the thing clicked.
        guard depth < 3, let parent = parentOf(cur) else { return nil }
        let up = roleOf(parent)
        guard ["AXButton", "AXLink", "AXRow", "AXOutlineRow", "AXCell", "AXMenuItem", "AXMenuBarItem", "AXRadioButton", "AXCheckBox", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle"].contains(up) else { return nil }
        el = parent
    }
    return nil
}

/// The element of a window at a place, by the frames its elements give: the smallest that holds it, looked for down
/// every branch that does (a pane over the whole window holds every place, and nothing in it). (The app's own
/// answer, AXUIElementCopyElementAtPosition, is about whichever of its windows is in front there.)
func elementAt(_ w: AXUIElement, _ p: CGPoint) -> AXUIElement? {
    let end = Date().addingTimeInterval(1.5)
    var seen = 0
    var best: (e: AXUIElement, area: CGFloat)?
    func search(_ e: AXUIElement, _ depth: Int) {
        if depth > 60 || seen > 1500 || Date() > end { return }
        for k in elements(attribute(e, kAXChildrenAttribute)) {
            seen += 1
            guard let f = frameOf(k), f.contains(p) else { continue }
            let area = f.width * f.height
            if area > 0, best == nil || area <= best!.area { best = (k, area) }
            search(k, depth + 1)
        }
    }
    search(w, 0)
    return best?.e
}

/// What's at a place in the window an action there goes to, checked: it must be the app's to use (not the Apple menu,
/// Services or Cavvy's own page). The app's own answer is taken when that window is its front one there or the
/// answer names no window (a menu's item), else what the window's own elements say. Returns it, and the window as an
/// element when it's one of the app's ordinary ones.
func checked(_ pid: pid_t, _ w: Win, _ p: CGPoint) throws -> (under: AXUIElement?, own: AXUIElement?) {
    let own = ownWindows(pid).first(where: { windowNumber($0) == w.number })
    var under: AXUIElement?
    if windowAt(pid, p)?.number == w.number {
        under = hit(pid, p).flatMap { h in
            if pidOf(h) != pid { return h }
            guard let n = windowOf(h).flatMap(windowNumber) else { return h }
            return n == w.number ? h : nil
        }
    } else if let own {
        under = elementAt(own, p)
    }
    if let under { try usable(under, pid) }
    if let own, cavvyPage(text(attribute(own, kAXTitleAttribute))) { throw Refusal("Not done: that's Cavvy's own page.", "outside") }
    return (under, own)
}

/// Whether mouse events for a window would take the person's keyboard: they're in the app, in another of its ordinary
/// windows, and a click makes the window clicked the app's main one (measured in Chrome's engine: a press or a value
/// through accessibility doesn't).
func wouldSteal(_ pid: pid_t, _ w: Win) -> Bool {
    guard focusedPid() == pid, let cur = mainNumber(pid), cur != w.number else { return false }
    return ownWindows(pid).contains(where: { windowNumber($0) == w.number })
}

/// What's at a place, as the agent is told it clicked it: its kind and what it's called (`button "Save"`). Text is
/// what it says; a field's contents are never given.
func called(_ e: AXUIElement) -> String {
    let role = roleOf(e)
    // The outline's own words for the common kinds.
    let words = ["AXStaticText": "text", "AXRadioButton": "radio", "AXPopUpButton": "popup", "AXTextField": "textfield", "AXTextArea": "textarea", "AXCheckBox": "checkbox"]
    let kind = words[role] ?? (role.hasPrefix("AX") ? String(role.dropFirst(2)).lowercased() : role.lowercased())
    var name = text(attribute(e, kAXTitleAttribute)) ?? ""
    if name.isEmpty { name = text(attribute(e, kAXDescriptionAttribute)) ?? "" }
    if name.isEmpty, role == "AXStaticText" { name = text(attribute(e, kAXValueAttribute)) ?? "" }
    name = name.replacingOccurrences(of: "\n", with: " ")
    if name.count > 60 { name = String(name.prefix(60)) + "…" }
    return name.isEmpty ? kind : "\(kind) \"\(name)\""
}

let BUSY_CLICK = "Not done: the user is in another window of this app, and a click here would bring this window over theirs. Use a ref for something that can be pressed, or try again when they've left the app."

/// A click in the background, at an element (`e`) or a place. An element is used through accessibility where it can
/// be (pressed, focused, selected, opened), else clicked; a place is clicked: mouse events for the app's process,
/// which take neither the pointer nor the front. Returns how it went.
func backgroundClick(_ pid: pid_t, element e: AXUIElement?, at p: CGPoint?, button: String, count: Int, _ g: Guard) throws -> [String: Any] {
    try g.check()
    // Where it is now (an element may have moved since it was read).
    let frame = e.flatMap(frameOf)
    guard let where_ = p ?? frame.map({ CGPoint(x: $0.midX, y: $0.midY) }) else { throw Refusal("Not done: that element has no place on the screen.", "outside") }
    if let e { try usable(e, pid) }
    func went(_ did: (how: String, sure: Bool)) -> [String: Any] { did.sure ? ["how": did.how] : ["how": did.how, "unsure": true] }
    // Accessibility first for an element: it needs no window in view.
    if let e, let did = use(e, button: button, count: count) {
        if let w = try? windowFor(pid, element: e, at: where_) { showPointer(at: where_, above: w.number, onScreen: w.onScreen, click: true) }
        noteWindow(pid, e)
        return went(did)
    }
    let w = try windowFor(pid, element: e, at: where_)
    let (under, own) = try checked(pid, w, where_)
    showPointer(at: where_, above: w.number, onScreen: w.onScreen, click: true)
    try g.check()
    // Where mouse events can't go (this macOS takes none in the background, or they'd take the person's keyboard),
    // what's at the place is used as an element would be.
    let steal = wouldSteal(pid, w)
    if steal || setWindowLocation == nil {
        if let under, let did = use(under, button: button, count: count) {
            if let own { aim(pid, own) }
            return went(did).merging(["on": called(under)]) { a, _ in a }
        }
        if steal { throw Refusal(BUSY_CLICK, "busy") }
    }
    if let own { aim(pid, own) }
    // An app that isn't the active one drops a click in its text (the caret stays put: measured in TextEdit).
    try asIfActive(pid) { try mouse(under.map(pidOf) ?? e.map(pidOf) ?? pid, where_, in: w, button: button, count: count, g) }
    return under.map { ["how": "mouse", "on": called($0)] } ?? ["how": "mouse"]
}

func backgroundDrag(_ pid: pid_t, from: CGPoint, to: CGPoint, durationMs: Int, _ g: Guard) throws {
    try g.check()
    try needBackgroundMouse()
    let w = try windowFor(pid, element: nil, at: from)
    guard w.frame.contains(to) else { throw Refusal("Not done: a drag in the background stays in one window, and where it ends is outside it.", "outside") }
    if wouldSteal(pid, w) { throw Refusal("Not done: the user is in another window of this app, and a drag here would bring this window over theirs. Try again when they've left the app.", "busy") }
    for p in [from, to] { _ = try checked(pid, w, p) }
    showPointer(at: from, above: w.number, onScreen: w.onScreen, click: false)
    let (down, up, dragged, b) = mouseTypes("left")
    func send(_ type: CGEventType, _ p: CGPoint) {
        let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: b)
        if type != .mouseMoved { e?.setIntegerValueField(.mouseEventClickState, value: 1) }
        post(e, to: pid, in: w)
    }
    // An app that isn't the active one drops a drag in its text (nothing is selected: measured in TextEdit).
    try asIfActive(pid) {
        send(.mouseMoved, from)
        usleep(30_000)
        send(down, from)
        var dropped = false
        defer {
            if !dropped {
                send(dragged, from)
                send(up, from)
            }
        }
        let steps = max(4, durationMs / 16)
        for i in 1..<steps {
            let t = Double(i) / Double(steps)
            let at = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            send(dragged, at)
            movePointer(to: at)
            try pause(max(1, durationMs / steps), g)
        }
        try g.check()
        send(dragged, to)
        send(up, to)
        dropped = true
    }
}

/// Wheel events for the app's process, at a place in one of its windows.
func backgroundScroll(_ pid: pid_t, at p: CGPoint, dx: Int, dy: Int, _ g: Guard) throws {
    try g.check()
    try needBackgroundMouse()
    let w = try windowFor(pid, element: nil, at: p)
    _ = try checked(pid, w, p)
    showPointer(at: p, above: w.number, onScreen: w.onScreen, click: false)
    var left = (dx, dy)
    while left.0 != 0 || left.1 != 0 {
        let sx = max(-3, min(3, left.0))
        let sy = max(-3, min(3, left.1))
        let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: Int32(sy), wheel2: Int32(sx), wheel3: 0)
        e?.location = p
        post(e, to: pid, in: w)
        left = (left.0 - sx, left.1 - sy)
        try pause(30, g)
    }
}

/// The app's element that keys go to.
func focusedElement(_ pid: pid_t) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    guard let v = attribute(app, kAXFocusedUIElementAttribute), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}

/// Puts text into a text element through accessibility, at its insertion point (or in place of what it holds):
/// nothing is typed, so the app needn't be in front. False when the element doesn't take it, or didn't.
func insert(_ e: AXUIElement, _ s: String, clear: Bool) -> Bool {
    let role = roleOf(e)
    guard TEXT_ROLES.contains(role) else { return false }
    // A password field doesn't say what it holds: whether it took the text can't be told, so it's typed.
    if role == "AXSecureTextField" || text(attribute(e, kAXSubroleAttribute)) == "AXSecureTextField" { return false }
    func value() -> String { text(attribute(e, kAXValueAttribute)) ?? "" }
    /// Some apps show a new value a moment after they take it (a browser's fields): it's waited for, so that text
    /// taken isn't put in again another way.
    func becomes(_ ok: (String) -> Bool) -> Bool {
        for _ in 0..<8 {
            if ok(value()) { return true }
            usleep(50_000)
        }
        return false
    }
    let before = value()
    // A one-line field holds plain text: its whole value is set, with the text where the insertion point is. (Chrome's
    // address bar takes text put in at the insertion point without counting it as typed: Enter then goes to the page
    // it was on. Measured.) A text area may hold a document with its own styles: there the text is inserted.
    if role != "AXTextArea", settable(e, kAXValueAttribute as String) {
        var next = s
        if !clear {
            var range = CFRange(location: (before as NSString).length, length: 0)
            if let v = attribute(e, kAXSelectedTextRangeAttribute), CFGetTypeID(v) == AXValueGetTypeID() { AXValueGetValue(v as! AXValue, .cfRange, &range) }
            let ns = before as NSString
            let at = max(0, min(ns.length, range.location))
            let len = max(0, min(ns.length - at, range.length))
            next = ns.replacingCharacters(in: NSRange(location: at, length: len), with: s)
            if next == before { return s.isEmpty }
            if AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, next as CFString) == .success, becomes({ $0 == next }) {
                var caret = CFRange(location: at + (s as NSString).length, length: 0)
                if let r = AXValueCreate(.cfRange, &caret) { AXUIElementSetAttributeValue(e, kAXSelectedTextRangeAttribute as CFString, r) }
                return true
            }
        } else if next == before {
            return true
        } else if AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, next as CFString) == .success, becomes({ $0 == next }) {
            return true
        }
        if value() != before { return false }
    }
    if clear && !before.isEmpty {
        guard settable(e, kAXValueAttribute as String), AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, "" as CFString) == .success else { return false }
        if !becomes({ $0.isEmpty }) { return false }
    }
    if s.isEmpty { return true }
    let start = clear ? "" : before
    if settable(e, kAXSelectedTextAttribute as String), AXUIElementSetAttributeValue(e, kAXSelectedTextAttribute as CFString, s as CFString) == .success {
        if becomes({ $0 != start && $0.contains(s) }) { return true }
    }
    // The whole value, when it takes no insertion: what it held, then the text.
    guard value() == start, settable(e, kAXValueAttribute as String), AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, (start + s) as CFString) == .success else { return false }
    return becomes({ $0 == start + s })
}

/// Key events for the app's process: a key by its code, or text as characters.
func keys(_ pid: pid_t, code: CGKeyCode, flags f: CGEventFlags) {
    for down in [true, false] {
        let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
        e?.flags = f
        post(e, to: pid)
        usleep(12_000)
    }
}

func backgroundType(_ pid: pid_t, element e: AXUIElement?, _ s: String, clear: Bool, submit: Bool, gapMs: Int, _ g: Guard) throws -> [String: Any] {
    try g.check()
    if let e { try usable(e, pid) }
    if let e, let f = frameOf(e), let w = try? windowFor(pid, element: e, at: CGPoint(x: f.midX, y: f.midY)) { showPointer(at: CGPoint(x: f.midX, y: f.midY), above: w.number, onScreen: w.onScreen, click: true) }
    // Keys go to what has the app's focus: the element named is given it first. Not in a window behind the one the
    // person is in, in the app they're using: focus would bring it forward and take their keyboard (measured in
    // Chrome's engine). Text is still put in there by value, which needs no focus.
    let behind = e.map { behindPerson(pid, $0) } ?? false
    if let e, !behind { AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue) }
    // An app on Chrome's engine says nothing has its focus while it isn't the active one (measured in VS Code): it's
    // asked again as if it were.
    guard var field = e ?? focusedElement(pid) ?? asIfActive(pid, { focusedElement(pid) }) else { throw Refusal("Not done: nothing in the app takes typing now. Name a field with ref.", "nofield") }
    // With no field named, the text goes where the app's focus is: not when that's in another window than the agent's
    // (the person's own).
    if e == nil, let mine = agentWindow(pid), let w = windowOf(field), ordinary(w), !CFEqual(w, mine.element) { throw Refusal("Not done: the app's focus is in another window than yours. Name a field with ref.", "busy") }
    try usable(field, pid)
    let textual = TEXT_ROLES.contains(roleOf(field))
    // Select-all and delete anywhere else would empty something else (a list of messages).
    if clear && !textual { throw Refusal("Not done: clear empties a text field, and the app's focus isn't in one. Name a field with ref.", "nofield") }
    noteWindow(pid, field)
    var how = "value"
    var sent = s.count
    var taken = insert(field, s, clear: clear)
    if !taken, !s.isEmpty {
        // A page may put another field in a field's place as it takes the focus, with its text carried over
        // (Wikipedia's search box does: measured, the text then went in twice). What has the focus now is looked at
        // before anything is typed.
        for _ in 0..<6 {
            if let now = focusedElement(pid), !CFEqual(now, field), TEXT_ROLES.contains(roleOf(now)), (text(attribute(now, kAXValueAttribute)) ?? "").contains(s) {
                field = now
                taken = true
                break
            }
            usleep(50_000)
        }
    }
    if !taken {
        how = "keys"
        sent = 0
        let target = pidOf(field)
        try keysAllowed(pid)
        try aimKeys(pid, at: field)
        // An app that isn't the active one may drop keys for its page (an Electron app's editor did: measured in
        // VS Code), and has Select All turned off.
        try asIfActive(pid) {
            if clear {
                refreshLayout()
                if let a = keysOfLayout["a"]?.0 { keys(target, code: a, flags: .maskCommand) }
                keys(target, code: 51, flags: [])
            }
            for ch in s {
                do { try g.check() } catch let r as Refusal { throw sent > 0 ? Refusal(r.message, r.code + ":\(sent)") : r }
                if ch == "\n" || ch == "\r\n" || ch == "\t" {
                    keys(target, code: ch == "\t" ? 48 : 36, flags: [])
                } else {
                    let units = Array(String(ch).utf16)
                    for down in [true, false] {
                        let ev = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
                        ev?.flags = []
                        ev?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                        post(ev, to: target)
                    }
                }
                sent += 1
                usleep(useconds_t(max(1, gapMs) * 1000))
            }
        }
    }
    if submit {
        try g.check()
        if actionsOf(field).contains(kAXConfirmAction as String), perform(field, kAXConfirmAction as String) != .no {} else {
            do {
                try keysAllowed(pid)
                // Enter goes to what has the focus in the app's main window: this field, in its own. (Refused first
                // when that would take the window the person is in.)
                try aimKeys(pid, at: field)
            } catch let r as Refusal where sent > 0 {
                // The text is in: only Enter didn't go.
                throw Refusal("The text is in the field, but Enter wasn't pressed. " + r.message, r.code)
            }
            AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            usleep(40_000)
            asIfActive(pid) { keys(pidOf(field), code: 36, flags: []) }
        }
    }
    return ["sent": sent, "how": how]
}

/// An app in the background turns off the commands that need its window in front (Select All, Bold: measured in
/// TextEdit), and may not take a shortcut. Told it's active, by the event AppKit itself sends an app (to its process
/// alone: the app in front, the person's keyboard and the windows' order don't change; measured), it turns them on
/// and takes them. It's told it isn't again straight after, unless the person has brought it forward meanwhile.
func asIfActive<T>(_ pid: pid_t, _ body: () throws -> T) rethrows -> T {
    func tell(_ subtype: Int16) {
        NSEvent.otherEvent(with: .appKitDefined, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil, subtype: subtype, data1: 0, data2: 0)?.cgEvent?.postToPid(pid)
    }
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return try body() }
    tell(1)
    usleep(60_000)
    defer {
        // What the body sent has to be taken first.
        usleep(120_000)
        if NSWorkspace.shared.frontmostApplication?.processIdentifier != pid { tell(2) }
    }
    return try body()
}

/// The app's menu command with this shortcut, if it has one: enabled, and not the Apple menu's.
func menuItem(_ pid: pid_t, code: CGKeyCode, flags f: CGEventFlags) -> AXUIElement? {
    guard f.contains(.maskCommand) || f.contains(.maskControl) else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    var seen = 0
    func search(_ e: AXUIElement, _ depth: Int) -> AXUIElement? {
        if depth > 4 || seen > 1500 { return nil }
        for item in elements(attribute(e, kAXChildrenAttribute)) {
            seen += 1
            if let ch = text(attribute(item, kAXMenuItemCmdCharAttribute))?.lowercased(), !ch.isEmpty, keysOfLayout[ch]?.0 == code || commandOfKey[code] == ch {
                // kAXMenuItemModifier: Shift 1, Option 2, Control 4, no Command 8.
                let m = Int(text(attribute(item, kAXMenuItemCmdModifiersAttribute)) ?? "0") ?? 0
                if f.contains(.maskCommand) == (m & 8 == 0) && f.contains(.maskShift) == (m & 1 != 0) && f.contains(.maskAlternate) == (m & 2 != 0) && f.contains(.maskControl) == (m & 4 != 0), !inServices(item) { return item }
            }
            if let found = search(item, depth + 1) { return found }
        }
        return nil
    }
    // Without the Apple menu.
    for top in menuBarItems(app).dropFirst() { if let found = search(top, 0) { return found } }
    return nil
}

/// A key or a shortcut in the background: a menu command by its item (nothing is typed), anything else as a key
/// event for the app's process.
func backgroundPress(_ pid: pid_t, _ key: String, modifiers: [String], _ g: Guard) throws -> [String: Any] {
    var code: CGKeyCode
    var extra: CGEventFlags = []
    refreshLayout()
    if let named = NAMED_KEYS[key.lowercased()] {
        code = named
        if key.lowercased().hasPrefix("arrow") { extra = [.maskNumericPad, .maskSecondaryFn] }
    } else {
        guard let (c, shift) = keysOfLayout[key] else { throw Refusal("There's no key for \"\(key)\" on this keyboard layout.") }
        code = c
        if shift { extra.insert(.maskShift) }
    }
    let f = flags(modifiers).union(extra)
    if systemShortcut(code, f) || appleMenuShortcut(code, f, pid) { throw Refusal("Not done: that shortcut is the system's, not the app's.", "system") }
    try g.check()
    if let focus = focusedElement(pid) { try usable(focus, pid) }
    // A command the app shows as turned off isn't chosen: in the background an app turns off what needs its window
    // in front (Select All, Bold; measured in TextEdit), and the key itself is sent instead, for what it's worth.
    if let item = menuItem(pid, code: code, flags: flags(modifiers)), !(attribute(item, kAXEnabledAttribute).map { CFGetTypeID($0) == CFBooleanGetTypeID() && !($0 as! Bool) } ?? false) {
        // Once tried, the key isn't sent as well: an app still busy with the command would get it twice.
        let did = perform(item, kAXPressAction as String)
        if did != .no {
            var o: [String: Any] = ["how": "menu", "item": text(attribute(item, kAXTitleAttribute)) ?? ""]
            if did == .unsure { o["unsure"] = true }
            return o
        }
    }
    try keysAllowed(pid, between: code == 123 || code == 124)
    try aimKeys(pid, at: nil)
    keys(focusedElement(pid).map(pidOf) ?? pid, code: code, flags: f)
    return ["how": "key"]
}

/// A menu by its path ("File", "Export"): what's in it, or (`pick`) its last item chosen. Nothing opens on the screen.
func menu(_ pid: pid_t, path: [String], pick: Bool, _ g: Guard) throws -> [String: Any] {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 2)
    func title(_ e: AXUIElement) -> String { (text(attribute(e, kAXTitleAttribute)) ?? "").trimmingCharacters(in: .whitespaces) }
    func same(_ a: String, _ b: String) -> Bool {
        let norm = { (s: String) in s.lowercased().replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "").trimmingCharacters(in: .whitespaces) }
        return norm(a) == norm(b)
    }
    /// A menu item's own items (it holds one AXMenu, which holds them).
    func items(_ e: AXUIElement) -> [AXUIElement] {
        let kids = elements(attribute(e, kAXChildrenAttribute))
        if let sub = kids.first, roleOf(sub) == "AXMenu" { return elements(attribute(sub, kAXChildrenAttribute)) }
        return kids
    }
    func line(_ e: AXUIElement) -> [String: Any]? {
        let t = title(e)
        if t.isEmpty { return nil }
        var o: [String: Any] = ["title": t]
        if let on = attribute(e, kAXEnabledAttribute), CFGetTypeID(on) == CFBooleanGetTypeID(), !(on as! Bool) { o["disabled"] = true }
        if let mark = text(attribute(e, kAXMenuItemMarkCharAttribute)), !mark.isEmpty { o["checked"] = true }
        if let ch = text(attribute(e, kAXMenuItemCmdCharAttribute)), !ch.isEmpty {
            let m = Int(text(attribute(e, kAXMenuItemCmdModifiersAttribute)) ?? "0") ?? 0
            o["shortcut"] = (m & 4 != 0 ? "Control+" : "") + (m & 2 != 0 ? "Alt+" : "") + (m & 1 != 0 ? "Shift+" : "") + (m & 8 == 0 ? "Meta+" : "") + ch.uppercased()
        }
        if !items(e).isEmpty { o["menu"] = true }
        return o
    }
    // The app's menus, without the Apple menu.
    var level = Array(menuBarItems(app).dropFirst())
    var at: AXUIElement?
    for name in path {
        guard let next = level.first(where: { same(title($0), name) }) else {
            throw Refusal("There's no \"\(name)\" in \(at.map(title) ?? "the menu bar"). It has: \(level.map(title).filter { !$0.isEmpty }.joined(separator: ", ")).", "nomenu")
        }
        at = next
        level = items(next)
    }
    guard let item = at else { return ["items": level.compactMap(line)] }
    try usable(item, pid)
    if !pick || !level.isEmpty { return ["items": level.compactMap(line), "title": title(item)] }
    if let on = attribute(item, kAXEnabledAttribute), CFGetTypeID(on) == CFBooleanGetTypeID(), !(on as! Bool) { throw Refusal("Not done: \(title(item)) is turned off in the app right now.", "disabled") }
    // Stopped meanwhile (Esc, or Cavvy gave up waiting): not chosen after all.
    try g.check()
    let name = title(item)
    switch perform(item, kAXPressAction as String) {
    case .yes: return ["picked": name]
    case .unsure: return ["picked": name, "unsure": true]
    case .no: throw Refusal("\(name) couldn't be chosen.")
    }
}

// MARK: - The agent's pointer

/// Where the agent acts, shown on the app's own window: a pointer of its own, drawn in a window that takes no clicks
/// and sits just above the app's (so whatever covers the app covers it too). It goes a few seconds after the last
/// action. The person's pointer is never moved.
final class PointerView: NSView {
    var ring: CGFloat = 0
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        // The tip is at 12,12 (the window is placed so that it's on the point).
        let tip = CGPoint(x: 12, y: 12)
        if ring > 0 {
            let r = 6 + 12 * ring
            NSColor(calibratedRed: 0.30, green: 0.55, blue: 1, alpha: 0.55 * (1 - ring)).setStroke()
            let circle = NSBezierPath(ovalIn: NSRect(x: tip.x - r, y: tip.y - r, width: r * 2, height: r * 2))
            circle.lineWidth = 2
            circle.stroke()
        }
        let arrow = NSBezierPath()
        arrow.move(to: tip)
        arrow.line(to: CGPoint(x: tip.x, y: tip.y + 17))
        arrow.line(to: CGPoint(x: tip.x + 4.6, y: tip.y + 12.8))
        arrow.line(to: CGPoint(x: tip.x + 7.6, y: tip.y + 19.6))
        arrow.line(to: CGPoint(x: tip.x + 10.4, y: tip.y + 18.3))
        arrow.line(to: CGPoint(x: tip.x + 7.5, y: tip.y + 11.7))
        arrow.line(to: CGPoint(x: tip.x + 13, y: tip.y + 11.7))
        arrow.close()
        NSColor(calibratedRed: 0.22, green: 0.47, blue: 0.98, alpha: 1).setFill()
        arrow.fill()
        NSColor.white.setStroke()
        arrow.lineWidth = 1.3
        arrow.lineJoinStyle = .round
        arrow.stroke()
    }
}

let POINTER_SIZE: CGFloat = 44
var pointerWindow: NSWindow?
var pointerView: PointerView?
var pointerHide: DispatchWorkItem?
var pointerPulse: Timer?

/// A point in global coordinates from the top left (accessibility's, CGEvent's) as the window's frame in AppKit's.
func pointerFrame(_ p: CGPoint) -> NSRect {
    let main = NSScreen.screens.first?.frame.height ?? 0
    return NSRect(x: p.x - 12, y: main - p.y - (POINTER_SIZE - 12), width: POINTER_SIZE, height: POINTER_SIZE)
}

/// Shows the pointer at a point, just above the app's window, and waits for it to get there. Not when that window
/// isn't on the screen (another Space, minimized): there's nothing to point at.
func showPointer(at p: CGPoint, above window: Int, onScreen: Bool, click: Bool) {
    if ProcessInfo.processInfo.environment["CAVVY_DESKTOP_NO_POINTER"] == "1" { return }
    var moved = false
    DispatchQueue.main.sync {
        pointerHide?.cancel()
        guard onScreen else {
            pointerWindow?.orderOut(nil)
            return
        }
        let was = pointerWindow?.isVisible == true
        if pointerWindow == nil {
            let w = NSWindow(contentRect: pointerFrame(p), styleMask: [.borderless], backing: .buffered, defer: false)
            w.isOpaque = false
            w.backgroundColor = .clear
            w.hasShadow = false
            w.ignoresMouseEvents = true
            w.level = .normal
            w.isReleasedWhenClosed = false
            w.collectionBehavior = [.ignoresCycle, .stationary, .fullScreenAuxiliary]
            let v = PointerView(frame: NSRect(x: 0, y: 0, width: POINTER_SIZE, height: POINTER_SIZE))
            w.contentView = v
            pointerWindow = w
            pointerView = v
        }
        guard let w = pointerWindow else { return }
        if was {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                w.animator().setFrame(pointerFrame(p), display: true)
            }
            moved = true
        } else {
            w.setFrame(pointerFrame(p), display: true)
        }
        w.order(.above, relativeTo: window)
        if click { pulse() }
        let hide = DispatchWorkItem { pointerWindow?.orderOut(nil) }
        pointerHide = hide
        DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: hide)
    }
    // It's seen to arrive before the action lands.
    usleep(moved ? 170_000 : 60_000)
}

/// A drag's steps: the pointer follows, without the wait.
func movePointer(to p: CGPoint) {
    DispatchQueue.main.async { if pointerWindow?.isVisible == true { pointerWindow?.setFrame(pointerFrame(p), display: true) } }
}

/// A ring from the pointer's tip, once, for a click. On the main thread.
func pulse() {
    pointerPulse?.invalidate()
    var t: CGFloat = 0
    pointerPulse = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { timer in
        t += 1.0 / 24
        pointerView?.ring = min(1, t)
        pointerView?.needsDisplay = true
        if t >= 1 {
            pointerView?.ring = 0
            pointerView?.needsDisplay = true
            timer.invalidate()
        }
    }
}

// MARK: - The guide beside System Settings

/// System Settings covers Cavvy's window, and lists apps with names alike (Cavvy, this helper): while a card waits for
/// a switch, a small panel beside System Settings' window says which one to turn on. Its icon is the helper itself, to
/// drag into the list when it isn't there.
final class DragIcon: NSImageView, NSDraggingSource {
    var url: URL?
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { [.copy, .link, .generic] }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        guard let url, let image else { return }
        let item = NSDraggingItem(pasteboardWriter: url as NSURL)
        item.setDraggingFrame(bounds, contents: image)
        beginDraggingSession(with: [item], event: event, source: self)
    }
}

let GUIDE_SIZE = NSSize(width: 272, height: 86)
var guidePanel: NSPanel?
var guideTimer: Timer?

/// System Settings' main window, in global points from the top left, if it's on the screen.
func settingsWindow() -> CGRect? {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for w in list {
        guard (w[kCGWindowLayer as String] as? Int ?? 0) == 0, let pid = w[kCGWindowOwnerPID as String] as? Int32, let b = w[kCGWindowBounds as String] as? [String: Any],
              NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.systempreferences" else { continue }
        let r = CGRect(x: b["X"] as? Double ?? 0, y: b["Y"] as? Double ?? 0, width: b["Width"] as? Double ?? 0, height: b["Height"] as? Double ?? 0)
        if r.width > 300 && r.height > 300 { return r }
    }
    return nil
}

func buildGuide() -> NSPanel {
    let panel = NSPanel(contentRect: NSRect(origin: .zero, size: GUIDE_SIZE), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .floating
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    let back = NSVisualEffectView(frame: NSRect(origin: .zero, size: GUIDE_SIZE))
    back.material = .hudWindow
    back.blendingMode = .behindWindow
    back.state = .active
    back.wantsLayer = true
    back.layer?.cornerRadius = 12
    back.layer?.masksToBounds = true
    let name = (Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String) ?? "Cavvy Desktop Control"
    let icon = DragIcon(frame: NSRect(x: 14, y: 30, width: 40, height: 40))
    icon.image = NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)
    icon.imageScaling = .scaleProportionallyUpOrDown
    icon.url = Bundle.main.bundleURL
    func label(_ s: String, _ font: NSFont, _ color: NSColor, _ frame: NSRect) -> NSTextField {
        let t = NSTextField(labelWithString: s)
        t.font = font
        t.textColor = color
        t.frame = frame
        t.lineBreakMode = .byTruncatingTail
        return t
    }
    back.addSubview(icon)
    back.addSubview(label("Turn on", .systemFont(ofSize: 11), .secondaryLabelColor, NSRect(x: 64, y: 56, width: 196, height: 15)))
    back.addSubview(label(name, .systemFont(ofSize: 13, weight: .semibold), .labelColor, NSRect(x: 64, y: 37, width: 196, height: 18)))
    back.addSubview(label("Not listed? Drag the icon into the list.", .systemFont(ofSize: 11), .secondaryLabelColor, NSRect(x: 14, y: 9, width: 246, height: 15)))
    panel.contentView = back
    panel.appearance = NSAppearance(named: .darkAqua)
    return panel
}

/// Shows the guide beside System Settings' window while it's on the screen, following it; `on` false takes it away.
func guide(_ on: Bool) {
    DispatchQueue.main.async {
        guideTimer?.invalidate()
        guideTimer = nil
        guard on else {
            guidePanel?.orderOut(nil)
            return
        }
        let panel = guidePanel ?? buildGuide()
        guidePanel = panel
        let place = {
            guard let r = settingsWindow() else {
                panel.orderOut(nil)
                return
            }
            let main = NSScreen.screens.first?.frame.height ?? 0
            let screen = NSScreen.screens.map(globalFrame).first(where: { $0.intersects(r) }) ?? r
            // To its right, else its left, else over its lower right corner.
            var x = r.maxX + 12
            var top = r.minY + 96
            if x + GUIDE_SIZE.width > screen.maxX - 8 { x = r.minX - 12 - GUIDE_SIZE.width }
            if x < screen.minX + 8 {
                x = r.maxX - GUIDE_SIZE.width - 20
                top = r.maxY - GUIDE_SIZE.height - 20
            }
            let origin = NSPoint(x: x, y: main - top - GUIDE_SIZE.height)
            if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
            if !panel.isVisible { panel.orderFrontRegardless() }
        }
        place()
        guideTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { _ in place() }
    }
}

// MARK: - Apps

func appInfo(_ app: NSRunningApplication) -> [String: Any] {
    var o: [String: Any] = ["pid": Int(app.processIdentifier), "name": app.localizedName ?? "", "hidden": app.isHidden]
    if let id = app.bundleIdentifier { o["bundleId"] = id }
    if let url = app.bundleURL { o["path"] = url.path }
    return o
}

/// The running apps. Read on the main thread, where macOS keeps the list current: read from another thread, it stays
/// as it was first read, without the apps started since (measured).
func workspaceApps() -> [NSRunningApplication] {
    Thread.isMainThread ? NSWorkspace.shared.runningApplications : DispatchQueue.main.sync { NSWorkspace.shared.runningApplications }
}

func running() -> [NSRunningApplication] {
    workspaceApps().filter { $0.activationPolicy == .regular }
}

/// The processes that started this one, up to launchd: Cavvy, and the terminal it may run in.
func ancestors() -> [Int] {
    var out: [Int] = []
    var pid = getppid()
    while pid > 1 && out.count < 30 {
        out.append(Int(pid))
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { break }
        pid = info.kp_eproc.e_ppid
    }
    return out
}

let APP_DIRS = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", NSHomeDirectory() + "/Applications", "/System/Library/CoreServices/Applications"]

/// Whether macOS knows the app with this bundle id to be the one at `url`: a copy elsewhere (a folder in a repository)
/// claiming another app's bundle id isn't it, and is never found.
func canonical(_ url: URL?, _ id: String?) -> Bool {
    guard let url, let id, let known = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else { return false }
    return known.resolvingSymlinksInPath().standardizedFileURL.path == url.resolvingSymlinksInPath().standardizedFileURL.path
}

/// An app by its name or bundle id: a running one first, then one installed in the usual folders. Only an app macOS
/// knows by its bundle id, so the name the person is asked about is the app's that's given.
func find(_ name: String) -> [String: Any]? {
    let want = name.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: #"\.app/?$"#, with: "", options: [.regularExpression, .caseInsensitive]).lowercased()
    for app in running() where (app.localizedName?.lowercased() == want || app.bundleIdentifier?.lowercased() == want) && canonical(app.bundleURL, app.bundleIdentifier) {
        var o = appInfo(app)
        o["running"] = true
        return o
    }
    var url: URL?
    if want.contains("."), let u = NSWorkspace.shared.urlForApplication(withBundleIdentifier: want) { url = u }
    if url == nil {
        outer: for dir in APP_DIRS {
            guard let items = try? FileManager.default.contentsOfDirectory(atPath: dir) else { continue }
            for item in items where item.lowercased().hasSuffix(".app") {
                let path = dir + "/" + item
                let shown = FileManager.default.displayName(atPath: path).replacingOccurrences(of: #"\.app$"#, with: "", options: .regularExpression).lowercased()
                if String(item.dropLast(4)).lowercased() == want || shown == want {
                    url = URL(fileURLWithPath: path)
                    break outer
                }
            }
        }
    }
    guard let u = url, let id = Bundle(url: u)?.bundleIdentifier, canonical(u, id) else { return nil }
    let shown = FileManager.default.displayName(atPath: u.path).replacingOccurrences(of: #"\.app$"#, with: "", options: .regularExpression)
    return ["name": shown.isEmpty ? u.deletingPathExtension().lastPathComponent : shown, "bundleId": id, "path": u.path, "running": false]
}

/// Starts an app if it isn't running, where it is: behind what the person is using. `front`: brought to the front
/// too, and waited for until it has focus (5 seconds at most).
func open(_ bundleId: String, front wanted: Bool, borrow: Bool = false) throws -> [String: Any] {
    let installed = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId)
    let named = installed.map { FileManager.default.displayName(atPath: $0.path) } ?? ""
    if neverOffered(name: named, bundleId: bundleId) { throw Refusal("Not done: that app is never offered.", "never") }
    var app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first
    if let a = app, neverOffered(a.processIdentifier) { throw Refusal("Not done: that app is never offered.", "never") }
    let before = NSWorkspace.shared.frontmostApplication
    var started = false
    if let a = app {
        if wanted {
            if borrow, let b = before, b.processIdentifier != a.processIdentifier { borrowed = (b, CGEvent(source: nil)?.location, a.processIdentifier) }
            if a.isHidden { a.unhide() }
            AXUIElementSetAttributeValue(AXUIElementCreateApplication(a.processIdentifier), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            a.activate()
        }
    } else {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else { throw Refusal("That app isn't on this Mac any more.") }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = wanted
        started = true
        let done = DispatchSemaphore(value: 0)
        var failure: Error?
        NSWorkspace.shared.openApplication(at: url, configuration: config) { a, e in
            app = a
            failure = e
            done.signal()
        }
        if done.wait(timeout: .now() + 20) == .timedOut { throw Refusal("The app didn't start in time.") }
        if let e = failure { throw Refusal("The app couldn't start: \(e.localizedDescription)") }
    }
    guard let a = app else { throw Refusal("The app couldn't start.") }
    let end = Date().addingTimeInterval(5)
    var front = false
    var windows = false
    while Date() < end {
        front = focusedPid() == a.processIdentifier
        // Just started: until it has a window to read.
        windows = !elements(attribute(AXUIElementCreateApplication(a.processIdentifier), kAXWindowsAttribute)).isEmpty
        if wanted ? front : (!started || windows) { break }
        usleep(100_000)
    }
    // Some apps bring themselves forward as they start, whatever they're told (Chrome does): back behind what the
    // person was in. Hiding it hands the front back; showing it again doesn't take it.
    if started && !wanted {
        tidyAfter(a.processIdentifier, was: before, seconds: 4)
        let until = Date().addingTimeInterval(1.2)
        while Date() < until && !a.isActive { usleep(100_000) }
        if a.isActive { usleep(350_000) }
        front = focusedPid() == a.processIdentifier
    }
    var o = appInfo(a)
    o["front"] = front
    o["started"] = started
    return o
}

// MARK: - Screenshots

/// A picture of the approved apps' windows on the display that has most of them, cut to them, at one pixel a point.
/// Nothing else on the screen is in it: other windows are left out, not covered, so an app behind others comes out
/// whole (measured on macOS 27.0). An app with no window on the screen (another Space) is pictured by its main
/// window alone. Of an app the agent works in one window of, that window is the one pictured.
func screenshot(_ pids: Set<pid_t>) throws -> [String: Any] {
    if !CGPreflightScreenCaptureAccess() { throw Refusal("Screen Recording isn't on.", "screen") }
    let done = DispatchSemaphore(value: 0)
    var result: Result<[String: Any], Error> = .failure(Refusal("No picture."))
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            // Where the agent works in one window of an app, the app's other windows of its own (the person's, say)
            // are left out: its sheets, menus and panels stay.
            var others = Set<Int>()
            for pid in pids {
                guard let own = agentWindow(pid) else { continue }
                for w in ownWindows(pid) { if let n = windowNumber(w), n != own.number { others.insert(n) } }
            }
            let mine = content.windows.filter { w in
                guard let owner = w.owningApplication else { return false }
                return pids.contains(owner.processID) && !others.contains(Int(w.windowID)) && !cavvyPage(w.title) && w.windowLayer >= 0 && w.windowLayer < 1000 && w.frame.width > 1 && w.frame.height > 1
            }
            let wins = mine.filter { $0.isOnScreen }
            let config = SCStreamConfiguration()
            config.showsCursor = false
            var filter: SCContentFilter
            var origin: CGPoint
            // The biggest window in the picture: where it is now, so a place in the picture can follow it if it moves.
            var anchor: SCWindow?
            if wins.isEmpty {
                // None on the screen: the biggest titled one (untitled ones off the screen are an app's spare panels).
                guard let w = mine.filter({ !($0.title ?? "").isEmpty && $0.frame.height > 60 }).max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else { throw Refusal("The app has no window to picture.", "nowindow") }
                filter = SCContentFilter(desktopIndependentWindow: w)
                config.width = Int(w.frame.width.rounded())
                config.height = Int(w.frame.height.rounded())
                origin = w.frame.origin
                anchor = w
            } else {
                func area(_ d: SCDisplay) -> CGFloat { wins.reduce(0) { a, w in let r = w.frame.intersection(d.frame); return a + (r.isNull ? 0 : r.width * r.height) } }
                guard let display = content.displays.max(by: { area($0) < area($1) }) else { throw Refusal("No display.") }
                let on = wins.filter { $0.frame.intersects(display.frame) }
                let union = on.reduce(CGRect.null) { $0.union($1.frame) }.intersection(display.frame)
                filter = SCContentFilter(display: display, including: on)
                config.sourceRect = union.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
                config.width = Int(union.width.rounded())
                config.height = Int(union.height.rounded())
                origin = union.origin
                anchor = on.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height })
            }
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            let rep = NSBitmapImageRep(cgImage: image)
            guard let png = rep.representation(using: .png, properties: [:]) else { throw Refusal("The picture couldn't be made.") }
            var o: [String: Any] = ["png": png.base64EncodedString(), "x": Double(origin.x), "y": Double(origin.y), "width": image.width, "height": image.height]
            if let a = anchor { o["anchor"] = [Int(a.windowID), Double(a.frame.minX), Double(a.frame.minY)] }
            result = .success(o)
        } catch {
            result = .failure(error)
        }
        done.signal()
    }
    if done.wait(timeout: .now() + 15) == .timedOut { throw Refusal("The picture took too long.") }
    switch result {
    case .success(let o): return o
    case .failure(let e):
        if let r = e as? Refusal { throw r }
        throw Refusal("The picture couldn't be taken: \(e.localizedDescription)")
    }
}

// MARK: - Commands

/// The apps a command may reach, without any that's never offered, whatever it was sent.
func pidsOf(_ cmd: [String: Any]) -> Set<pid_t> {
    Set((cmd["pids"] as? [Any] ?? []).compactMap { ($0 as? NSNumber)?.int32Value }.filter { !neverOffered($0) })
}

/// A number from a command, if it's one a place, a count or a time could be (converting any other would stop the helper).
func num(_ v: Any?) -> Double? {
    guard let d = (v as? NSNumber)?.doubleValue, d.isFinite, abs(d) <= 1_000_000 else { return nil }
    return d
}
func int(_ v: Any?) -> Int? { num(v).map { Int($0) } }

/// With the screen locked, apps show no windows to read or use: their menus answer, their windows don't, and a
/// browser's pages go blank (measured: TextEdit, Calculator, Chrome). Said outright, so an agent doesn't work on at
/// nothing.
func needUnlocked() throws {
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    if session?["CGSSessionScreenIsLocked"] as? Bool == true || (session?["CGSSessionScreenIsLocked"] as? Int ?? 0) != 0 {
        throw Refusal("Not done: the Mac's screen is locked, and apps show nothing to read or use until the user unlocks it.", "locked")
    }
}

func handle(_ cmd: [String: Any]) throws -> [String: Any] {
    let op = cmd["op"] as? String ?? ""
    let pids = pidsOf(cmd)
    if ["open", "look", "click", "drag", "scroll", "press", "type", "menu", "screenshot"].contains(op) { try needUnlocked() }
    // Made as the command is taken up: a cancel that came first stops it.
    let g = Guard(cmd["token"] as? String)
    switch op {
    case "status":
        // `ask`: has macOS ask the person for that grant. Its own dialog is what lists the helper in System Settings and
        // opens the page there: "dialog" says whether it came up (it doesn't for an app it has asked about before).
        let ask = cmd["ask"] as? String
        var asked = false
        let before = ask == nil ? [] : grantDialogs()
        if ask == "accessibility" && !AXIsProcessTrusted() { _ = trusted(prompt: true); asked = true }
        if ask == "screen" && !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess(); asked = true }
        let ax = AXIsProcessTrusted()
        var o: [String: Any] = ["accessibility": ax, "screen": CGPreflightScreenCaptureAccess(), "watching": ax && watch(), "pid": Int(getpid()), "path": Bundle.main.executablePath ?? ""]
        if ask != nil { o["dialog"] = asked && grantDialogUp(since: before, within: 1.5) }
        // While a card waits on that dialog: whether it's still there (answered or dismissed, the card says what's next).
        else if cmd["dialog"] as? Bool == true { o["dialog"] = grantDialog.map { grantDialogs().contains($0) } ?? false }
        return o
    case "guide":
        guide(cmd["show"] as? Bool == true)
        return [:]
    case "apps":
        let front = focusedPid()
        return ["apps": running().map { a -> [String: Any] in var o = appInfo(a); o["front"] = a.processIdentifier == front; return o }, "ancestors": ancestors()]
    case "find":
        guard let found = find(cmd["name"] as? String ?? "") else { return ["found": false, "ancestors": ancestors()] }
        return ["found": true, "app": found, "ancestors": ancestors()]
    case "open":
        try needAccessibility()
        return try open(cmd["bundleId"] as? String ?? "", front: cmd["front"] as? Bool == true, borrow: cmd["borrow"] as? Bool == true)
    case "back":
        return giveBack()
    case "look":
        try needAccessibility()
        let front = focusedPid()
        var o: [String: Any] = ["front": Int(front ?? 0), "windows": windows(pids)]
        if let pid = int(cmd["pid"]) {
            guard pids.contains(pid_t(pid)) else { throw Refusal("Not done: that app isn't one this command may read.", "outside") }
            o["tree"] = describe(pid_t(pid))
        }
        return o
    case "front":
        return ["front": Int(focusedPid() ?? 0)]
    case "offered":
        // Whether an app would be refused, by its name and bundle id: asks macOS nothing.
        return ["offered": !neverOffered(name: cmd["name"] as? String ?? "", bundleId: cmd["bundleId"] as? String)]
    case "click", "drag", "scroll", "press", "type", "menu":
        // A place a command names that isn't a number a screen could have isn't one.
        for k in ["x", "y", "toX", "toY"] where cmd[k] != nil && !(cmd[k] is NSNull) && num(cmd[k]) == nil { throw Refusal("Not done: \(k) isn't a place on the screen.", "outside") }
        // In front: as the person would, with the real pointer and keyboard, watched so they can take over.
        if cmd["front"] as? Bool == true {
            try needAccessibility(acting: true)
            // The agent's own pointer goes first: it isn't what's clicked.
            DispatchQueue.main.sync { pointerHide?.cancel(); pointerWindow?.orderOut(nil) }
            switch op {
            case "click": try click(num(cmd["x"]) ?? 0, num(cmd["y"]) ?? 0, button: cmd["button"] as? String ?? "left", count: (int(cmd["count"]) ?? 1), holdMs: (int(cmd["holdMs"]) ?? 50), pids: pids, g)
            case "drag": try drag(from: CGPoint(x: num(cmd["x"]) ?? 0, y: num(cmd["y"]) ?? 0), to: CGPoint(x: num(cmd["toX"]) ?? 0, y: num(cmd["toY"]) ?? 0), durationMs: (int(cmd["durationMs"]) ?? 300), pids: pids, g)
            case "scroll": try scroll(num(cmd["x"]) ?? 0, num(cmd["y"]) ?? 0, dx: (int(cmd["dx"]) ?? 0), dy: (int(cmd["dy"]) ?? 0), pids: pids, g)
            case "press": try press(cmd["key"] as? String ?? "", modifiers: cmd["modifiers"] as? [String] ?? [], pids: pids, g)
            case "type": return ["sent": try typeText(cmd["text"] as? String ?? "", gapMs: (int(cmd["gapMs"]) ?? 8), pids: pids, g), "how": "front"]
            default: throw Refusal("A menu is used in the background.")
            }
            return ["how": "front"]
        }
        // In the background: the app it names, which must be one the command may use.
        try needAccessibility()
        guard let target = int(cmd["pid"]).map({ pid_t(truncatingIfNeeded: $0) }), pids.contains(target) else { throw Refusal("Not done: that app isn't one this command may use.", "outside") }
        let bg = g.background(target)
        touchFullPages(target)
        // Whatever the action makes the app do, it stays behind what the person is in, and a window it opens is the
        // agent's, not put over the one the person is in.
        // (Only what can open a window is watched for one: a click, a key, a command chosen.)
        let opens = op == "click" || op == "press" || (op == "menu" && cmd["pick"] as? Bool == true) || (op == "type" && cmd["submit"] as? Bool == true)
        tidyAfter(target, was: NSWorkspace.shared.frontmostApplication, had: opens ? Set(ownWindows(target).compactMap(windowNumber)) : nil, main: opens ? mainWindow(target) : nil)
        let at: CGPoint? = num(cmd["x"]).flatMap { x in num(cmd["y"]).map { CGPoint(x: x, y: $0) } }
        switch op {
        case "click":
            return try backgroundClick(target, element: try elementOf(cmd, target), at: at, button: cmd["button"] as? String ?? "left", count: (int(cmd["count"]) ?? 1), bg)
        case "drag":
            guard let from = at else { throw Refusal("A drag needs where it starts.") }
            try backgroundDrag(target, from: from, to: CGPoint(x: num(cmd["toX"]) ?? 0, y: num(cmd["toY"]) ?? 0), durationMs: (int(cmd["durationMs"]) ?? 300), bg)
            return ["how": "mouse"]
        case "scroll":
            guard let p = at else { throw Refusal("A scroll needs a place.") }
            try backgroundScroll(target, at: p, dx: (int(cmd["dx"]) ?? 0), dy: (int(cmd["dy"]) ?? 0), bg)
            return ["how": "wheel"]
        case "press":
            // A shortcut is a command: the app has to think its window is in front to take it. A plain key too,
            // where it's for a page (measured in VS Code's editor).
            return try asIfActive(target) { try backgroundPress(target, cmd["key"] as? String ?? "", modifiers: cmd["modifiers"] as? [String] ?? [], bg) }
        case "type":
            return try backgroundType(target, element: try elementOf(cmd, target), cmd["text"] as? String ?? "", clear: cmd["clear"] as? Bool == true, submit: cmd["submit"] as? Bool == true, gapMs: (int(cmd["gapMs"]) ?? 8), bg)
        default:
            return try asIfActive(target) { try menu(target, path: cmd["path"] as? [String] ?? [], pick: cmd["pick"] as? Bool == true, bg) }
        }
    case "screenshot":
        return try screenshot(pids)
    default:
        throw Refusal("Unknown command \(op)")
    }
}

let ops = DispatchQueue(label: "cavvy.desktop.ops")

refreshLayout()
let ready = AXIsProcessTrusted()
send(["event": "ready", "accessibility": ready, "screen": CGPreflightScreenCaptureAccess(), "watching": ready && watch(), "pid": Int(getpid())])
// Said first: commands are read only once it's out.
Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8), let cmd = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
        if cmd["op"] as? String == "cancel" {
            if let token = cmd["token"] as? String {
                humanLock.lock()
                if cancelled.count > 1000 { cancelled.removeAll() }
                cancelled.insert(token)
                humanLock.unlock()
            }
            continue
        }
        let id = cmd["id"] ?? NSNull()
        ops.async {
            var reply: [String: Any]
            do {
                reply = try handle(cmd)
            } catch let r as Refusal {
                reply = ["error": r.message, "code": r.code]
            } catch {
                reply = ["error": "\(error)"]
            }
            reply["id"] = id
            reply["human"] = humans()
            reply["used"] = used(pidsOf(cmd))
            send(reply)
        }
    }
    // Cavvy has gone: what's under way stops (a held button comes up) before the helper does, and the browsers it
    // read are told so.
    humanLock.lock()
    closing = true
    humanLock.unlock()
    // First: Cavvy waits only a moment for the helper to go.
    restFullPages(idle: 0)
    ops.sync {}
    exit(0)
}
// Browsers the agent has left alone for two minutes go back to their short pages.
Thread.detachNewThread {
    while true {
        sleep(30)
        restFullPages(idle: 120)
    }
}

// An app without a Dock icon or a menu bar, so it can show the pointer's window: its run loop is the main one.
let application = NSApplication.shared
application.setActivationPolicy(.accessory)
application.run()
