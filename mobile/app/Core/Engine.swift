// Runs the phone's core (mobile/core, bundled as core.js) in JavaScriptCore, on a thread of its own, and gives it what
// a page has and JavaScriptCore doesn't: timers, sockets, storage (mobile/core/src/shims.ts `Native`).

import Foundation
import JavaScriptCore

final class Engine: NSObject, @unchecked Sendable {
    /// Swift's side of `ask(op, params)`: each answers with something JSON can hold, or throws a LinkError.
    typealias Op = @Sendable ([String: Any]) async throws -> Any
    private var ops: [String: Op] = [:]
    private var context: JSContext!
    private var phone: JSValue!
    private var loop: CFRunLoop!
    private var timers: [Int: CFRunLoopTimer] = [:]
    private var sockets: [Int: URLSessionWebSocketTask] = [:]
    private lazy var session = URLSession(configuration: { let c = URLSessionConfiguration.ephemeral; c.connectionProxyDictionary = [:]; c.timeoutIntervalForRequest = 60; c.httpMaximumConnectionsPerHost = 64; return c }(), delegate: self, delegateQueue: nil)
    private var ids: [ObjectIdentifier: Int] = [:]
    private let lock = NSLock()
    private let folder: URL
    private var writes: [String: String?] = [:]
    private var writeQueued = false
    private static let disk = DispatchQueue(label: "cavvy.store")
    private var calls: [Int: CheckedContinuation<J, Error>] = [:]
    private var nextCall = 1
    /// A view's new value: on the core's thread, already parsed.
    let emitted: @Sendable (String, J, String) -> Void
    let log: @Sendable (String) -> Void

    init(folder: URL, emitted: @escaping @Sendable (String, J, String) -> Void, log: @escaping @Sendable (String) -> Void) {
        self.folder = folder; self.emitted = emitted; self.log = log
    }
    func on(_ name: String, _ op: @escaping Op) { ops[name] = op }

    func start(script: String, name: String, background: Bool) {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let ready = DispatchSemaphore(value: 0)
        let t = Thread { [self] in
            loop = CFRunLoopGetCurrent()
            // Something to wait on, so the loop stays.
            CFRunLoopAddSource(loop, { var c = CFRunLoopSourceContext(); return CFRunLoopSourceCreate(nil, 0, &c) }(), .commonModes)
            // What's asked of it from here waits in the loop until it's up: the first screen doesn't.
            ready.signal()
            boot(script, name, background)
            CFRunLoopRun()
        }
        t.name = "cavvy.core"; t.stackSize = 8 << 20; t.qualityOfService = .userInitiated
        t.start(); ready.wait()
    }

    private func boot(_ script: String, _ name: String, _ background: Bool) {
        context = JSContext()
        context.name = "Cavvy core"
        context.isInspectable = true
        context.exceptionHandler = { [log] _, e in log("exception: \(e?.toString() ?? "?") \(e?.objectForKeyedSubscript("stack")?.toString() ?? "")") }
        let native = JSValue(newObjectIn: context)!
        func fn(_ n: String, _ f: Any) { native.setObject(f, forKeyedSubscript: n as NSString) }
        fn("log", { [log] (s: String) in log(s) } as @convention(block) (String) -> Void)
        fn("timer", { [unowned self] (id: Int, ms: Double) in timer(id, ms) } as @convention(block) (Int, Double) -> Void)
        fn("clearTimer", { [unowned self] (id: Int) in if let t = timers.removeValue(forKey: id) { CFRunLoopTimerInvalidate(t) } } as @convention(block) (Int) -> Void)
        fn("wsOpen", { [unowned self] (id: Int, url: String, p: String) in wsOpen(id, url, J.parse(p).strings) } as @convention(block) (Int, String, String) -> Void)
        fn("wsSend", { [unowned self] (id: Int, text: String) in
            guard let t = sockets[id] else { return }
            t.send(.string(text)) { [weak self] error in if error != nil { self?.failed(t) } }
        } as @convention(block) (Int, String) -> Void)
        fn("wsPing", { [unowned self] (id: Int) in
            guard let t = sockets[id] else { return }
            t.sendPing { [weak self] error in
                if error != nil { self?.failed(t) } else { self?.tell("socket", [id, "pong", ""]) }
            }
        } as @convention(block) (Int) -> Void)
        fn("wsClose", { [unowned self] (id: Int, code: Int) in
            guard let t = sockets[id] else { return }
            // A silent socket can't complete a close handshake. 1006 is local only.
            if code == 1006 { failed(t) }
            else { t.cancel(with: .init(rawValue: code) ?? .normalClosure, reason: nil) }
        } as @convention(block) (Int, Int) -> Void)
        fn("store", { [unowned self] (k: String, v: JSValue) in keep(k, v.isNull ? nil : v.toString()) } as @convention(block) (String, JSValue) -> Void)
        fn("random", { (n: Int) in var b = [UInt8](repeating: 0, count: n); _ = SecRandomCopyBytes(kSecRandomDefault, n, &b); return b.map { String(format: "%02x", $0) }.joined() } as @convention(block) (Int) -> String)
        fn("emit", { [unowned self] (v: String, s: String) in emitted(v, J.parse(s), s) } as @convention(block) (String, String) -> Void)
        fn("done", { [unowned self] (id: Int, ok: Bool, s: String) in finish(id, ok, J.parse(s)) } as @convention(block) (Int, Bool, String) -> Void)
        fn("ask", { [unowned self] (id: Int, op: String, s: String) in asked(id, op, s) } as @convention(block) (Int, String, String) -> Void)
        context.setObject(native, forKeyedSubscript: "native" as NSString)
        context.setObject(["storage": stored(), "name": name, "locale": Locale.preferredLanguages.first ?? "en-US", "background": background] as [String: Any], forKeyedSubscript: "boot" as NSString)
        context.evaluateScript(script, withSourceURL: URL(string: "phone://core.js"))
        phone = context.objectForKeyedSubscript("phone")
        phone.invokeMethod("start", withArguments: [])
    }

    /// On the core's thread, in order.
    private func run(_ f: @escaping () -> Void) {
        CFRunLoopPerformBlock(loop, CFRunLoopMode.commonModes.rawValue, f)
        CFRunLoopWakeUp(loop)
    }
    func tell(_ method: String, _ args: [Any] = []) { run { [self] in phone.invokeMethod(method, withArguments: args) } }

    func call(_ name: String, _ params: [String: Any] = [:]) async throws -> J {
        let text = jsonText(params)
        return try await withCheckedThrowingContinuation { k in
            run { [self] in let id = nextCall; nextCall += 1; calls[id] = k; phone.invokeMethod("call", withArguments: [id, name, text]) }
        }
    }
    private func finish(_ id: Int, _ ok: Bool, _ v: J) {
        guard let k = calls.removeValue(forKey: id) else { return }
        if ok { k.resume(returning: v) } else { k.resume(throwing: LinkError(message: v.message.str, code: v.code.string)) }
    }

    private func asked(_ id: Int, _ op: String, _ text: String) {
        guard let f = ops[op] else { return tell("answer", [id, false, jsonText(["message": "This iPhone can't do that."])]) }
        let params = (J.parse(text).v as? [String: Any]) ?? [:]
        Task { [self] in
            do { tell("answer", [id, true, jsonText(try await f(params))]) } catch {
                let e = error as? LinkError
                tell("answer", [id, false, jsonText(["message": e?.message ?? error.localizedDescription, "code": e?.code as Any? ?? NSNull()])])
            }
        }
    }

    private func timer(_ id: Int, _ ms: Double) {
        let t = CFRunLoopTimerCreateWithHandler(nil, CFAbsoluteTimeGetCurrent() + ms / 1000, 0, 0, 0) { [unowned self] _ in timers[id] = nil; self.phone.invokeMethod("fire", withArguments: [id]) }!
        if let old = timers[id] { CFRunLoopTimerInvalidate(old) }
        timers[id] = t
        CFRunLoopAddTimer(loop, t, .commonModes)
    }

    // MARK: Sockets

    private func wsOpen(_ id: Int, _ url: String, _ protocols: [String]) {
        guard let u = URL(string: url) else { return tell("socket", [id, "close", "1006"]) }
        let t = session.webSocketTask(with: u, protocols: protocols)
        t.maximumMessageSize = 64 << 20
        sockets[id] = t
        lock.lock(); ids[ObjectIdentifier(t)] = id; lock.unlock()
        t.resume()
    }
    private func listen(_ id: Int, _ t: URLSessionWebSocketTask) {
        t.receive { [weak self] r in
            guard let self else { return }
            switch r {
            case .success(.string(let s)): run { [self] in self.phone.invokeMethod("socket", withArguments: [id, "message", s]) }; listen(id, t)
            case .success: listen(id, t)
            case .failure: closed(t, t.closeCode == .invalid ? 1006 : t.closeCode.rawValue)
            }
        }
    }
    private func failed(_ t: URLSessionWebSocketTask) {
        closed(t, 1006)
        t.cancel()
    }
    private func closed(_ t: URLSessionTask, _ code: Int) {
        lock.lock(); let id = ids.removeValue(forKey: ObjectIdentifier(t)); lock.unlock()
        guard let id else { return }
        run { [self] in sockets[id] = nil; phone.invokeMethod("socket", withArguments: [id, "close", String(code)]) }
    }

    // MARK: Storage: a file for each key

    private func file(_ k: String) -> URL { folder.appending(path: Data(k.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_")) }
    private func stored() -> [String: String] {
        var out: [String: String] = [:]
        for f in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] {
            if let d = Data(base64Encoded: f.lastPathComponent.replacingOccurrences(of: "_", with: "/")), let v = try? String(contentsOf: f, encoding: .utf8) { out[String(decoding: d, as: UTF8.self)] = v }
        }
        return out
    }
    /// Written a moment on, the last value of each: a draft being typed is one write, not one for each letter.
    private func keep(_ k: String, _ v: String?) {
        writes[k] = .some(v)
        if writeQueued { return }
        writeQueued = true
        CFRunLoopAddTimer(loop, CFRunLoopTimerCreateWithHandler(nil, CFAbsoluteTimeGetCurrent() + 0.3, 0, 0, 0) { [unowned self] _ in flush() }, .commonModes)
    }
    private func flush() {
        let w = writes; writes = [:]; writeQueued = false
        Self.disk.async { [self] in for (k, v) in w { if let v { try? Data(v.utf8).write(to: file(k), options: [.atomic, Self.protection]) } else { try? FileManager.default.removeItem(at: file(k)) } } }
    }
    /// What's kept is written now: the app is leaving the screen.
    func settle() { run { [self] in flush() } }
    #if os(iOS)
    private static let protection = Data.WritingOptions.completeFileProtectionUntilFirstUserAuthentication
    #else
    private static let protection: Data.WritingOptions = []
    #endif
}

extension Engine: URLSessionWebSocketDelegate {
    func urlSession(_: URLSession, webSocketTask t: URLSessionWebSocketTask, didOpenWithProtocol _: String?) {
        lock.lock(); let id = ids[ObjectIdentifier(t)]; lock.unlock()
        guard let id else { return }
        // The first answer can arrive with the upgrade. Queue "open" on the core
        // thread before accepting that answer, so the request is there to receive it.
        tell("socket", [id, "open", ""])
        listen(id, t)
    }
    func urlSession(_: URLSession, webSocketTask t: URLSessionWebSocketTask, didCloseWith c: URLSessionWebSocketTask.CloseCode, reason _: Data?) { closed(t, c.rawValue) }
    func urlSession(_: URLSession, task t: URLSessionTask, didCompleteWithError _: Error?) { closed(t, 1006) }
}
