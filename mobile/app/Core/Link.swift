// The phone's end of the connection to each of the user's machines (src/link/link.ts is the other): iroh, by key.
//
// The window's code speaks WebSocket to a machine's Cavvy. Here each machine has a port on this phone's loopback, and
// what connects to it goes over a stream of the machine's connection to the Cavvy there.

import Foundation
import IrohLib
import Network

struct LinkError: Error { let message: String; var code: String? = nil }

actor Link {
    private static let linkAlpn = Data("cavvy/link/1".utf8), pairAlpn = Data("cavvy/pair/1".utf8)
    /// This phone's key: who it is to the machines. Given by the app (the Keychain), so it outlives a reinstall of nothing else.
    private let key: @Sendable () throws -> Data
    private var binding: Task<Endpoint, Error>?
    private var up: [String: Task<Connection, Error>] = [:]
    private var doors: [String: Door] = [:]
    /// Those being made: one asked for twice is made once, and one closed meanwhile doesn't stay.
    private var making: [String: Task<Door, Error>] = [:]
    /// Which machine's connection changed: whether it's there, and how it goes ("direct", "relay").
    private var watchers: [String: WatchHandle] = [:]
    let paths: @Sendable (String, String?) -> Void

    init(key: @escaping @Sendable () throws -> Data, paths: @escaping @Sendable (String, String?) -> Void = { _, _ in }) { self.key = key; self.paths = paths }

    private func endpoint() async throws -> Endpoint {
        if let b = binding { return try await b.value }
        let key = key
        let t = Task { try await Endpoint.bind(options: EndpointOptions(preset: presetN0(), secretKey: try key(), alpns: [Self.linkAlpn])) }
        binding = t
        do { return try await t.value } catch { binding = nil; throw error }
    }
    func id() async throws -> String { try await endpoint().id().description }

    /// Wi-Fi to cellular, or back from sleep: iroh looks at its paths again.
    func networkChanged() async {
        // A connection made while the paths were changing has just answered.
        let before = up.filter { !making($0.value) }
        if let e = try? await binding?.value { await e.networkChange() }
        for (id, t) in before where up[id] == t { silent(id, changed: true) }
    }

    // MARK: Whether there's a line at all

    /// Told as it changes: the machines whose connection has gone quiet, and whether nothing out there answers.
    private var lineSaid: (@Sendable (_ quiet: [String], _ none: Bool) -> Void)?
    private var pulsing: Task<Void, Never>?
    /// iOS says there's no network.
    private var offline = false
    /// What each connection had been sent and had heard when it was last looked at, and since when it's owed an answer.
    private var beats: [String: (on: ObjectIdentifier, rx: Int64, tx: Int64, owed: ContinuousClock.Instant?)] = [:]
    /// An answer takes longer than this on no connection worth waiting on. (Whatever comes counts, so a slow one that's bringing something isn't silent.)
    private static let owes = Duration.seconds(5)
    /// While there's no line the relay itself is asked every so often, which costs next to nothing.
    private static let looks = Duration.seconds(1.5)
    /// Since when it has answered each time, in this outage.
    private var reached: ContinuousClock.Instant?
    private var out = 0, asked = 0, told = 0
    private func look(_ relay: String) async {
        asked += 1
        let n = out, k = asked, there = await reaches(relay, within: 4)
        // One asked later may have said already how it is by now.
        guard k > told else { return }
        told = k
        if n == out { reached = there ? reached ?? .now : nil }
    }
    /// Another outage, or none: what was asked in the one before says nothing now.
    private func lookAnew() { out += 1; reached = nil }

    /// iroh waits longer after each try its relay didn't answer, up to half a minute, and nothing it offers ends that wait: not
    /// `networkChange` either. A new endpoint tries at once. What the old one had is over: nothing had come of it for seconds.
    private func anew(_ e: Endpoint) async {
        guard let b = binding, let now = try? await b.value, now === e, binding == b, pairing == 0 else { return }
        binding = nil
        let had = up
        up = [:]; beats = [:]
        for t in trying.values { t.cancel() }
        for t in had.values { Task { try? await t.value.close(errorCode: 0, reason: Data("anew".utf8)) } }
        Task { try? await e.close() }
        _ = try? await endpoint()
    }
    /// Whether a machine is heard all the same: one on this network, with no relay between.
    private func hearsOne() async -> Bool {
        // A code is taken once: its answer is waited for.
        if pairing > 0 { return true }
        for (id, t) in up where !making(t) { if let c = try? await t.value, c.closeReason() == nil, !silentNow.contains(id) { return true } }
        return false
    }
    private var silentNow: [String] = []
    private var pairing = 0

    /// While the app is on screen: a line that's gone is noticed in seconds, not the half minute until its connection is given up, and one that's back at once.
    func pulse(_ on: Bool, said: @escaping @Sendable (_ quiet: [String], _ none: Bool) -> Void) {
        lineSaid = said
        pulsing?.cancel(); pulsing = nil; beats = [:]; lookAnew()
        guard on else { return }
        pulsing = Task { [weak self] in
            var was: (quiet: [String], none: Bool) = ([], false), down: ContinuousClock.Instant? = .now, since: ContinuousClock.Instant?
            var looked = ContinuousClock.now, relay: String?, fresh = false
            said([], false)
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(was.none ? 0.5 : 1), tolerance: .seconds(0.2))
                guard let self, let e = await self.bound(), !Task.isCancelled else { continue }
                let now = ContinuousClock.now, relays = e.homeRelayStatus()
                relay = relays.first?.url ?? relay
                if relays.contains(where: \.isConnected) { down = nil } else if down == nil { down = now }
                // A moment without its relay is one it's changing.
                let none = await self.offline || down.map { now - $0 > .seconds(4) } ?? false
                let quiet = await self.quiet(without: down.map { now - $0 > .seconds(2) } ?? false ? relay : nil)
                guard !Task.isCancelled else { return }
                let gone = none || !quiet.isEmpty
                if quiet != was.quiet || none != was.none {
                    // One that stays silent (it went to sleep meanwhile) doesn't keep the others waiting.
                    let back = !none && (was.none || was.quiet.contains { !quiet.contains($0) })
                    was = (quiet, none)
                    // What a new endpoint tries, it began with the line there.
                    if back, !fresh { await self.renew() }
                    said(quiet, none)
                }
                guard gone else { since = nil; fresh = false; await self.lookAnew(); continue }
                let from = since ?? now
                since = from
                guard await !self.offline else { continue }
                if now - looked > (relay == nil ? .seconds(9) : Self.looks) {
                    looked = now
                    // None was ever found: it looks for one again.
                    if let relay { Task { await self.look(relay) } } else { await e.networkChange() }
                }
                guard let there = await self.reached, await !self.hearsOne() else { continue }
                // After a short while without one iroh doesn't wait long, and the connection may yet be good: it's left the time a slow line takes.
                let waits = down != nil && now - from > .seconds(6) && !relays.contains { $0.lastError == nil }
                // A new one is left longer than iroh gives a try (10 seconds), or a very slow line never gets through.
                guard fresh ? now - from > .seconds(15) : waits || now - there > .seconds(5) else { continue }
                await self.lookAnew()
                await self.anew(e)
                // Counted from here: this one is given its time as well.
                since = .now; fresh = true
            }
        }
    }
    private func bound() async -> Endpoint? { try? await binding?.value }
    /// The machines whose connection isn't answered. `without`: that relay is gone, so one that goes over it has nothing to go over.
    private func quiet(without relay: String?) async -> [String] {
        var out: [String] = []
        for (id, t) in up {
            guard !making(t), let c = try? await t.value, c.closeReason() == nil else { beats[id] = nil; continue }
            let s = c.stats(), b = beats[id]
            if let b, b.on == ObjectIdentifier(c), b.rx == s.udpRxBytes {
                if b.owed == nil, s.udpTxBytes != b.tx { beats[id]!.owed = .now }
            } else { beats[id] = (ObjectIdentifier(c), s.udpRxBytes, s.udpTxBytes, nil) }
            if let o = beats[id]?.owed, .now - o > Self.owes { out.append(id) } else if let relay, c.paths().contains(where: { $0.isSelected && $0.isRelay && $0.remoteAddr.contains(relay) }) { out.append(id) }
        }
        silentNow = out.sorted()
        return silentNow
    }
    /// Those still being connected to, by machine.
    private var trying: [String: Task<Connection, Error>] = [:]
    private var began: [String: ContinuousClock.Instant] = [:]
    private var switched: ContinuousClock.Instant?
    private func making(_ t: Task<Connection, Error>) -> Bool { trying.values.contains(t) }
    /// There's a line again: what was being tried over the one that went waits for its next turn, up to 8 seconds. Tried anew.
    private func renew() { for t in trying.values { t.cancel() } }
    /// iOS says what the phone is connected to: nothing, or something else than before.
    func network(_ there: Bool) async {
        offline = !there
        guard there else { return }
        // A direct handoff need never pass through "offline". Don't keep a
        // dial in the old path's backoff, or restart it on every path callback.
        let now = ContinuousClock.now
        if switched.map({ now - $0 > .seconds(3) }) ?? true {
            for (id, t) in trying where began[id].map({ now - $0 > .milliseconds(600) }) == true {
                switched = now
                t.cancel()
            }
        }
        await networkChanged()
    }

    /// What was opened to it isn't answered: is it there at all?
    private func silent(_ id: String, changed: Bool = false) {
        guard let t = up[id], asking[id]?.on != t else { return }
        asking[id] = (t, Task { await check(id, t, changed) })
    }
    private var asking: [String: (on: Task<Connection, Error>, done: Task<Void, Never>)] = [:]
    /// Asleep, a phone's clock stands still: a connection its machine gave up long ago looks as if it were there, for
    /// as long again as it takes to give one up. It's asked, and one that doesn't answer is made anew. (A machine says no to
    /// this one, which is an answer.)
    private func check(_ id: String, _ t: Task<Connection, Error>, _ changed: Bool) async {
        defer { if asking[id]?.on == t { asking[id] = nil } }
        guard let c = try? await t.value, c.closeReason() == nil, up[id] == t else { return }
        let heard = c.stats().udpRxBytes, start = ContinuousClock.now
        // After a handoff or sleep an old path can hold up a new dial until
        // it closes. Give it six round trips, and the usual four seconds for
        // a slow path or an ordinary stalled request. rtt() is in milliseconds.
        let wait = changed ? min(4, max(0.7, 6 * Double(c.rtt() ?? 500) / 1000)) : 4
        if (try? await within(wait) { try await Self.ask(c, ["open": "there"]) }) != nil { return }
        // An upload can be in QUIC's send buffer even though it has left
        // loopback. A brief handoff mustn't cut it off. Check *after* the
        // probe too, in case the upload started as the app came back.
        if wait < 4, up[id] == t, c.stats().udpRxBytes == heard,
           doors.contains(where: { $0.key.hasPrefix(id) && $0.value.upload.busy(at: start) }) {
            try? await Task.sleep(until: start + .seconds(4), clock: .continuous)
        }
        // A busy link can take longer to answer the extra stream. Keep what's still coming in.
        guard up[id] == t, c.closeReason() == nil, c.stats().udpRxBytes == heard else { return }
        up[id] = nil
        try? c.close(errorCode: 0, reason: Data("silent".utf8))
    }

    private func address(_ id: String, _ relay: String?) throws -> EndpointAddr {
        guard let e = try? EndpointId.fromString(s: id) else { throw LinkError(message: "That isn't a Cavvy code.") }
        return EndpointAddr(id: e, relayUrl: relay, addresses: [])
    }

    /// A pairing code's machine lets this phone in: what it is.
    func pair(_ text: String, name: String) async throws -> [String: Any] {
        guard let c = URLComponents(string: text), c.scheme == "cavvy", c.host == "pair", let id = c.queryItems?.first(where: { $0.name == "m" })?.value, let code = c.queryItems?.first(where: { $0.name == "c" })?.value else { throw LinkError(message: "That isn't a Cavvy code.") }
        let at = try address(id, c.queryItems?.first { $0.name == "r" }?.value)
        // This phone's own trouble is said as that, not as the machine's.
        let ep = try await endpoint()
        pairing += 1
        defer { pairing -= 1 }
        let conn: Connection
        do { conn = try await within(25) { try await ep.connect(addr: at, alpn: Self.pairAlpn) } } catch { throw LinkError(message: "Couldn't reach that machine. Keep the code on its screen and try again.", code: "away") }
        defer { try? conn.close(errorCode: 0, reason: Data("read".utf8)) }
        let r = try await within(20) { try await Self.ask(conn, ["code": code, "name": name]) }
        if r["why"] as? String == "full" { throw LinkError(message: "Too many phones are paired there. Remove one first.") }
        if r["why"] as? String == "failed" { throw LinkError(message: "That machine couldn't save this iPhone. Show a new code and try again.") }
        guard r["ok"] as? Bool == true, let m = r["machine"] as? [String: Any] else { throw LinkError(message: "This code has expired. Show a new one on your Mac.", code: "expired") }
        return m
    }

    /// `again`: how often it's tried anew for there being a line again, by whoever waits for it. One that comes and goes ends as any other try does.
    /// `since`: how often it had been disconnected from when this was asked for.
    private func connection(_ id: String, _ relay: String?, since: Int? = nil, again: Int = 2) async throws -> Connection {
        let was = since ?? left[id, default: 0]
        var again = again
        guard left[id, default: 0] == was else { throw LinkError(message: "closed") }
        while let t = up[id] {
            if let c = try? await t.value, up[id] == t, c.closeReason() == nil { return c }
            guard left[id, default: 0] == was else { throw LinkError(message: "closed") }
            if up[id] == t { up[id] = nil }
            if t.isCancelled { again -= 1 }
            guard again >= 0 else { throw LinkError(message: "it may be asleep or offline.", code: "away") }
        }
        // One for everyone who asks: the sign-in made for a connection is good on that one alone.
        let at = try address(id, relay)
        let t = Task { let ep = try await endpoint(); try Task.checkCancellation(); return try await within(12) { try await ep.connect(addr: at, alpn: Self.linkAlpn) } }
        up[id] = t; trying[id] = t; began[id] = .now
        defer { if trying[id] == t { trying[id] = nil; began[id] = nil } }
        do {
            let c = try await t.value
            guard left[id, default: 0] == was else { try? c.close(errorCode: 0, reason: Data("bye".utf8)); throw LinkError(message: "closed") }
            // Another has taken its place while this was on its way here.
            guard up[id] == t else {
                guard again > 0 else { throw LinkError(message: "it may be asleep or offline.", code: "away") }
                return try await connection(id, relay, since: was, again: again - 1)
            }
            made[id] = (t, c)
            watchers[id] = c.watchPaths(callback: PathWatch { [paths] in paths(id, $0) })
            Task {
                _ = await c.closed()
                if made[id]?.by == t { paths(id, nil) }
            }
            return c
        } catch {
            if up[id] == t { up[id] = nil }
            guard left[id, default: 0] == was else { throw LinkError(message: "closed") }
            if t.isCancelled, again > 0 { return try await connection(id, relay, since: was, again: again - 1) }
            throw LinkError(message: "it may be asleep or offline.", code: "away")
        }
    }

    /// Which try each connection came of.
    private var made: [String: (by: Task<Connection, Error>, on: Connection)] = [:]

    /// How often each was disconnected from: what was still being tried for it then isn't tried again.
    private var left: [String: Int] = [:]

    private func gone(_ id: String, _ c: Connection) -> LinkError {
        // Unless another has taken its place.
        if let m = made[id], m.on === c, up[id] == m.by { up[id] = nil }
        let why = c.closeReason() ?? ""
        // What else goes over it is waiting for nothing too.
        try? c.close(errorCode: 0, reason: Data("silent".utf8))
        return why.contains("removed") || why.contains("unknown") ? LinkError(message: "This iPhone was removed there. Scan its code to connect again.", code: "removed") : LinkError(message: "it may be asleep or offline.", code: "away")
    }

    /// A sign-in at machine `id`'s Cavvy, and the port here that reaches it. `brings`: it takes one made here, which
    /// goes with what it's for (`port`): nothing is asked first, a round trip that on a phone's worst connection is half a second.
    func connect(_ id: String, relay: String?, brings: Bool = false) async throws -> [String: Any] {
        let was = left[id, default: 0]
        // Hung up on since: it says why, to whoever comes back.
        if brings, let t = up[id], let c = try? await t.value, let why = c.closeReason(), why.contains("removed") || why.contains("unknown") { throw gone(id, c) }
        if brings, !asks.contains(id) {
            let token = try signIn(id, try await connection(id, relay, since: was))
            return ["port": try await port(id, relay, to: ["open": "cavvy"], since: was), "token": token]
        }
        let c = try await connection(id, relay, since: was)
        let r: [String: Any]
        do { r = try await within(12) { try await Self.ask(c, ["open": "hello"]) } } catch { throw gone(id, c) }
        guard let token = r["token"] as? String else { throw LinkError(message: r["why"] as? String ?? "It didn't answer.") }
        return ["port": try await port(id, relay, to: ["open": "cavvy"], since: was), "token": token, "brings": r["brings"] as? Bool ?? false, "machine": r["machine"] ?? [:]]
    }
    /// What a machine says of itself, asked behind what's waited for: one that's slow to say it isn't hung up on.
    func card(_ id: String, relay: String?) async throws -> [String: Any] {
        let c = try await connection(id, relay)
        do { return try await within(60) { try await Self.ask(c, ["open": "hello"]) } } catch {
            let why = c.closeReason() ?? ""
            throw why.contains("removed") || why.contains("unknown") ? gone(id, c) : LinkError(message: "it may be asleep or offline.", code: "away")
        }
    }
    /// The sign-in made here for each machine, good for as long as the connection it was made for.
    private var own: [String: (token: String, on: Connection)] = [:]
    private func signIn(_ id: String, _ c: Connection) throws -> String {
        if let o = own[id], o.on === c { return o.token }
        let t = try secret()
        own[id] = (t, c)
        return t
    }
    /// Those that turned out not to take one (an older Cavvy than the one that said it does): they're asked for theirs.
    private var asks: Set<String> = []
    private func refused(_ id: String) { asks.insert(id) }
    private func secret() throws -> String {
        var b = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, b.count, &b) == errSecSuccess else { throw LinkError(message: "This iPhone couldn't make a sign-in.") }
        return b.map { String(format: "%02x", $0) }.joined()
    }
    /// The first line of a stream to a machine's Cavvy, with the sign-in made here when there is one.
    private func head(_ id: String, _ head: [String: Any], over c: Connection) -> (line: Data, brought: Bool) {
        var h = head
        if h["open"] as? String == "cavvy", !asks.contains(id), let o = own[id], o.on === c { h["token"] = o.token }
        return (Data((jsonText(h) + "\n").utf8), h["token"] != nil)
    }

    /// The user's other machines, as `id` introduces this phone to them.
    func machines(_ id: String) async throws -> [String: Any] {
        let c = try await connection(id, nil)
        return try await within(30) { try await Self.ask(c, ["open": "machines"]) }
    }

    /// A port here that reaches `port` on machine `id`'s loopback (a dev server's page, shown on the phone).
    /// `local`: that very port here, for a page that calls back on it.
    func forward(_ id: String, relay: String?, port n: Int, local: Int = 0) async throws -> Int { try await port(id, relay, to: ["open": "port", "port": n], local: local) }
    func unforward(_ id: String, port n: Int) {
        let key = id + jsonText(["open": "port", "port": n]) + "@"
        shut(key)
    }
    private func shut(_ prefix: String) {
        for (k, d) in doors where k.hasPrefix(prefix) { d.close(); doors[k] = nil }
        for k in making.keys where k.hasPrefix(prefix) { making[k] = nil }
    }

    func disconnect(_ id: String) {
        shut(id)
        watchers[id] = nil; made[id] = nil
        ways = ways.filter { $0.value.0 != id }
        left[id, default: 0] += 1
        began[id] = nil
        asking.removeValue(forKey: id)?.done.cancel()
        own[id] = nil
        trying.removeValue(forKey: id)?.cancel()
        if let t = up.removeValue(forKey: id) { Task { try? await t.value.close(errorCode: 0, reason: Data("bye".utf8)) } }
    }

    /// iOS may close a suspended app's listening ports. Check one only when it's about to be
    /// used again. An existing socket needs no listener, and a chat needn't wait on other ports.
    private var toCheck = Set<String>()
    func reopen() { toCheck = Set(doors.keys) }

    /// The two streams' incoming bytes, and progress on the underlying link.
    /// Sending to loopback can finish long before a large upload leaves the phone.
    func received(_ port: Int, ifQuiet: Int64? = nil) async -> [String: Int] {
        // Both the WebSocket and its connection can time out on the same beat.
        // Only at that deadline, with no reply on the entire connection, let
        // its check finish first. A retry signed in just before the connection
        // is retired would arrive on its replacement with the wrong sign-in.
        if let ifQuiet, let (id, _) = ways[port], let check = asking[id],
           up[id] == check.on, let m = made[id], m.by == check.on, m.on.stats().udpRxBytes == ifQuiet {
            await check.done.value
        }
        var counts = doors.values.first { $0.port == port }?.received ?? [:]
        if let (id, _) = ways[port], let m = made[id], up[id] == m.by {
            let s = m.on.stats()
            counts["sent"] = Int(s.udpTxBytes)
            counts["heard"] = Int(s.udpRxBytes)
        }
        return counts
    }

    /// Beside `port`, which reaches a machine's Cavvy: another that does, for pictures. Its streams give way there to the
    /// rest, so what's said and asked doesn't wait behind a picture; what a finger does goes first from here.
    func pictures(beside port: Int) async -> Int {
        guard let (id, relay) = ways[port], let n = try? await self.port(id, relay, to: ["open": "cavvy", "pictures": true]) else { return port }
        return n
    }
    private var ways: [Int: (String, String?)] = [:]

    /// `since`: as `connection`'s. A door made for one that was disconnected from since would connect to it again.
    private func port(_ id: String, _ relay: String?, to head: [String: Any], local: Int = 0, since: Int? = nil) async throws -> Int {
        let was = since ?? left[id, default: 0]
        guard left[id, default: 0] == was else { throw LinkError(message: "closed") }
        let key = id + jsonText(head) + (local > 0 ? "@\(local)" : "")
        if let d = doors[key], d.open {
            if !toCheck.contains(key) { return d.port }
            let alive = await d.answers()
            guard left[id, default: 0] == was else { throw LinkError(message: "closed") }
            // Another caller may have replaced it while we waited.
            guard doors[key] === d else { return try await port(id, relay, to: head, local: local, since: was) }
            toCheck.remove(key)
            if alive && d.open { return d.port }
            d.close(); ways[d.port] = nil; doors[key] = nil
        }
        if let t = making[key] {
            let d = try await t.value
            guard d.open, making[key] == t || doors[key] === d else { throw LinkError(message: "closed") }
            return d.port
        }
        let text = jsonText(head), first = head["pictures"] != nil, webSocket = head["open"] as? String == "cavvy"
        let t = Task {
            try await Door(on: local, webSocket: webSocket) { [weak self] chat in
                guard let self else { throw LinkError(message: "closed") }
                let c = try await self.connection(id, relay, since: was), s = try await c.openBi()
                if first { try await s.send().setPriority(p: 1) }
                var request = J.parse(text).v as? [String: Any] ?? [:]
                if chat { request["chat"] = true }
                let (line, brought) = await self.head(id, request, over: c)
                try await s.send().writeAll(buf: line)
                return (s, { [weak self] ok in
                    guard brought, ok["in"] as? Bool != true else { return true }
                    await self?.refused(id)
                    return false
                }, { [weak self] in await self?.silent(id) })
            }
        }
        making[key] = t
        let d: Door
        do { d = try await t.value } catch { if making[key] == t { making[key] = nil }; throw error }
        let wanted = making[key] == t
        if wanted { making[key] = nil }
        guard wanted, d.open else { d.close(); throw LinkError(message: "closed") }
        toCheck.remove(key)
        doors[key] = d
        if head["open"] as? String == "cavvy", !first { ways[d.port] = (id, relay) }
        return d.port
    }

    /// Only the offer uses this existing authenticated connection. Never put a
    /// sample or a transcript on it, even if it currently has a direct path.
    func speechOffer(_ id: String, peer: String) async throws -> (String, [String]) {
        let away = LinkError(message: "The paired Mac is offline.")
        guard let task = up[id], let connection = try? await task.value, connection.closeReason() == nil else { throw away }
        let answer = try await within(10) { try await Self.ask(connection, ["open": "speech", "peer": peer]) }
        guard task == up[id], connection.closeReason() == nil else { throw away }
        guard answer["ok"] as? Bool == true, let key = answer["id"] as? String,
              let addresses = answer["addresses"] as? [String] else {
            switch answer["why"] as? String {
            case "network": throw LinkError(message: "Connect both devices to the same local network.")
            case "busy": throw LinkError(message: "That Mac is transcribing another recording.")
            default: throw LinkError(message: "Allow paired devices in Dictation settings on the Mac.")
            }
        }
        return (key, addresses)
    }

    /// One question and its answer, on a stream of its own.
    private static func ask(_ c: Connection, _ q: [String: Any]) async throws -> [String: Any] {
        let s = try await c.openBi()
        try await s.send().writeAll(buf: Data((jsonText(q) + "\n").utf8))
        try await s.send().finish()
        let d = try await s.recv().readToEnd(sizeLimit: 1_000_000)
        return (try JSONSerialization.jsonObject(with: d) as? [String: Any]) ?? [:]
    }
}

private final class PathWatch: PathChangeCallback, @unchecked Sendable {
    let say: @Sendable (String) -> Void
    init(_ say: @escaping @Sendable (String) -> Void) { self.say = say }
    func onChange(paths: [PathSnapshot]) async { if let p = paths.first(where: \.isSelected) { say(p.isRelay ? "relay" : "direct") } }
}

/// `f`'s answer, or that there was none after `s` seconds. Not a task group: that waits for `f` to stop, and iroh's calls
/// don't when they're cancelled, so one to a machine that's gone would be waited for all the same. Cancelled, it ends at once.
func within<T: Sendable>(_ s: Double, _ f: @escaping @Sendable () async throws -> T) async throws -> T {
    let work = Task { try await f() }, first = First<T>()
    let clock = Task { try await Task.sleep(for: .seconds(s)); first.say(.failure(LinkError(message: "No answer in time.", code: "away"))); work.cancel() }
    Task { first.say(await work.result); clock.cancel() }
    return try await withTaskCancellationHandler { try await first.value() } onCancel: { first.say(.failure(CancellationError())); work.cancel(); clock.cancel() }
}
/// The first of what's said, for the one who waits for it.
private final class First<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var said: Result<T, Error>?, waits: CheckedContinuation<T, Error>?
    func say(_ r: Result<T, Error>) {
        let k: CheckedContinuation<T, Error>? = lock.withLock { guard said == nil else { return nil }; said = r; defer { waits = nil }; return waits }
        k?.resume(with: r)
    }
    func value() async throws -> T {
        try await withCheckedThrowingContinuation { k in
            let r: Result<T, Error>? = lock.withLock { if said == nil { waits = k }; return said }
            if let r { k.resume(with: r) }
        }
    }
}

/// Whether the relay at `url` answers: to a handshake where it has one, else to a question. (Connecting alone proves nothing: what's between may say yes for it.)
private func reaches(_ url: String, within s: Double) async -> Bool {
    guard let u = URLComponents(string: url), let host = u.host, let port = NWEndpoint.Port(rawValue: UInt16(clamping: u.port ?? (u.scheme == "http" ? 80 : 443))) else { return false }
    let plain = u.scheme == "http", c = NWConnection(host: NWEndpoint.Host(host), port: port, using: plain ? .tcp : .tls)
    defer { c.cancel() }
    return (try? await within(s) {
        let first = First<Bool>()
        c.stateUpdateHandler = { s in
            switch s {
            case .ready:
                guard plain else { return first.say(.success(true)) }
                c.send(content: Data("GET /ping HTTP/1.1\r\nHost: \(host)\r\n\r\n".utf8), completion: .idempotent)
                c.receive(minimumIncompleteLength: 1, maximumLength: 64) { d, _, _, _ in first.say(.success(d?.isEmpty == false)) }
            case .failed, .cancelled: first.say(.success(false))
            default: break
            }
        }
        c.start(queue: .global(qos: .utility))
        return try await first.value()
    }) ?? false
}

/// A port on this phone's loopback. Each connection to it is a stream, opened by `stream` and answered with a line first.
final class Door: @unchecked Sendable {
    private let listener: NWListener
    private(set) var port = 0
    private(set) var open = true
    private static let queue = DispatchQueue(label: "cavvy.door")
    private let traffic: Traffic?
    fileprivate let upload = Upload()
    var received: [String: Int] { ["list": traffic?.list.received ?? 0, "window": traffic?.window.received ?? 0] }

    /// A stream, whether its answer says it's what was asked for, and what to do when none comes.
    typealias Opened = (stream: BiStream, takes: @Sendable ([String: Any]) async -> Bool, silent: @Sendable () async -> Void)
    /// How long the other end has to answer a stream's first line, on the slowest connection worth having.
    private static let answers = 10.0
    init(on local: Int = 0, webSocket: Bool, _ stream: @escaping @Sendable (Bool) async throws -> Opened) async throws {
        let p = NWParameters.tcp
        p.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: UInt16(clamping: local)) ?? .any)
        p.allowLocalEndpointReuse = local > 0
        (p.defaultProtocolStack.transportProtocol as? NWProtocolTCP.Options)?.noDelay = true
        listener = try NWListener(using: p)
        traffic = webSocket ? Traffic() : nil
        listener.newConnectionHandler = { [traffic, upload] c in Door.carry(c, traffic, upload, stream) }
        let l = listener
        try await withCheckedThrowingContinuation { (k: CheckedContinuation<Void, Error>) in
            let once = Once()
            l.stateUpdateHandler = { [weak self] s in
                switch s {
                case .ready: once.run { k.resume() }
                case .failed(let e): self?.open = false; once.run { k.resume(throwing: e) }
                case .cancelled: self?.open = false; once.run { k.resume(throwing: LinkError(message: "closed")) }
                default: break
                }
            }
            l.start(queue: Self.queue)
        }
        port = Int(listener.port?.rawValue ?? 0)
    }
    func close() { open = false; listener.cancel() }
    func answers() async -> Bool {
        guard open else { return false }
        let c = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: UInt16(port))!, using: .tcp)
        defer { c.cancel() }
        return (try? await within(1) {
            let first = First<Bool>()
            c.stateUpdateHandler = { s in switch s { case .ready: first.say(.success(true)); case .waiting, .failed, .cancelled: first.say(.success(false)); default: break } }
            c.start(queue: Self.queue)
            return try await first.value()
        }) ?? false
    }

    private static func carry(_ c: NWConnection, _ counters: Traffic?, _ upload: Upload, _ stream: @escaping @Sendable (Bool) async throws -> Opened) {
        c.start(queue: queue)
        Task {
            do {
                // A listener check connects and sends nothing. Only a real WebSocket upgrade
                // needs a remote stream. A forwarded port may speak first, so don't wait on it.
                let first = counters != nil ? try await c.take(atLeast: Traffic.prefix) : nil
                if counters != nil && first == nil { c.cancel(); return }
                let traffic = first.flatMap { counters?.counter(for: $0) }
                let chat = traffic != nil && traffic === counters?.window
                let (s, takes, silent) = try await stream(chat), recv = s.recv(), send = s.send()
                let answered = Flag()
                Task { try? await Task.sleep(for: .seconds(answers)); if !answered.on { await silent() } }
                // Either way ending badly ends both at once: the other would wait for bytes that never come.
                let ended: @Sendable () async -> Void = { answered.on = true; c.cancel(); try? await send.reset(errorCode: 1); try? await recv.stop(errorCode: 1) }
                try await withThrowingTaskGroup(of: Void.self) { g in
                    g.addTask {
                        do {
                            // Its answer to what it's for, then the port's own bytes.
                            var head = Data()
                            while !head.contains(10) { let d = try await recv.read(sizeLimit: 65536); if d.isEmpty { throw LinkError(message: "closed") }; head.append(d) }
                            answered.on = true
                            let at = head.firstIndex(of: 10)!
                            guard let ok = try JSONSerialization.jsonObject(with: head[..<at]) as? [String: Any], ok["ok"] as? Bool == true, await takes(ok) else { throw LinkError(message: "refused") }
                            let rest = Data(head[(at + 1)...])
                            if !rest.isEmpty { traffic?.add(rest.count); try await c.put(rest) }
                            while true {
                                let d = try await recv.read(sizeLimit: 262_144)
                                if d.isEmpty { break }
                                traffic?.add(d.count)
                                try await c.put(d)
                            }
                            c.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent)
                        } catch { await ended(); throw error }
                    }
                    // What's said here goes at once, behind that first line: it waits for its answer there, not here.
                    g.addTask {
                        do {
                            if let first { upload.wrote(first.count); try await send.writeAll(buf: first) }
                            while let d = try await c.take() { upload.wrote(d.count); try await send.writeAll(buf: d) }
                            try await send.finish()
                        } catch { await ended(); throw error }
                    }
                    try await g.waitForAll()
                }
                c.cancel()
            } catch { c.cancel() }
        }
    }
}

/// A large write just before or during a path change. Small requests and
/// keepalives on a silent connection don't hold up its replacement.
private final class Upload: @unchecked Sendable {
    private let lock = NSLock()
    private var last: ContinuousClock.Instant?
    func wrote(_ n: Int) { if n >= 4096 { lock.withLock { last = .now } } }
    func busy(at start: ContinuousClock.Instant) -> Bool { lock.withLock { last.map { start - $0 < .seconds(4) } ?? false } }
}

// The loopback HTTP upgrade tells the two users of this port apart. A busy list, browser or
// picture stream mustn't keep a dead chat alive. Never change or hold back the request.
private struct Traffic: Sendable {
    static let prefix = "GET /ws?first=".utf8.count
    let list = Counter(), window = Counter()
    func counter(for request: Data) -> Counter? {
        if request.starts(with: "GET /ws?first=".utf8) { return list }
        if request.starts(with: "GET /ws ".utf8) { return window }
        return nil
    }
}
private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    func add(_ n: Int) { lock.withLock { count += n } }
    var received: Int { lock.withLock { count } }
}
private final class Flag: @unchecked Sendable { private var v = false; private let lock = NSLock(); var on: Bool { get { lock.withLock { v } } set { lock.withLock { v = newValue } } } }
private final class Once: @unchecked Sendable { private var done = false; private let lock = NSLock(); func run(_ f: () -> Void) { lock.lock(); let go = !done; done = true; lock.unlock(); if go { f() } } }

private extension NWConnection {
    func put(_ d: Data) async throws {
        try await withCheckedThrowingContinuation { (k: CheckedContinuation<Void, Error>) in send(content: d, completion: .contentProcessed { e in if let e { k.resume(throwing: e) } else { k.resume() } }) }
    }
    /// What came, or nil once the other end is done.
    func take(atLeast minimum: Int = 1) async throws -> Data? {
        try await withCheckedThrowingContinuation { k in
            receive(minimumIncompleteLength: minimum, maximumLength: 262_144) { d, _, end, e in
                if let d, !d.isEmpty { k.resume(returning: d) } else if let e { k.resume(throwing: e) } else if end { k.resume(returning: nil) } else { k.resume(returning: Data()) }
            }
        }
    }
}
