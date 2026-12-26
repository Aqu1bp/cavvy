import BackgroundTasks
import UIKit
import UserNotifications

/// What the app says while it's off the screen. It hears of things itself: while iOS lets it run on after you leave,
/// and when iOS wakes it to look (Background).
@MainActor enum Alerts {
    private static let desk = Desk()
    static func start() {
        let c = UNUserNotificationCenter.current()
        c.delegate = desk
        // Whoever holds a locked phone can't answer with it.
        c.setNotificationCategories([.init(identifier: "ask", actions: [.init(identifier: "yes", title: "Allow once", options: .authenticationRequired), .init(identifier: "no", title: "Deny", options: [.authenticationRequired, .destructive])], intentIdentifiers: [])])
    }
    static func ask() async { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]); check() }
    static func badge(_ n: Int) { UNUserNotificationCenter.current().setBadgeCount(n) }

    /// iOS shows what's said here.
    private(set) static var allowed = false
    static func check() { Task { let s = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus; allowed = [.authorized, .provisional, .ephemeral].contains(s) } }

    /// Which was said last of a session: what's looked up for one before it is late.
    private static var turn: [String: Int] = [:]
    /// One for each session at a time: a later one takes the place of an earlier. `answered`: of an answer given, by its own id.
    static func say(id: String, title: String, body: String, session: String?, answered: Bool = false) async {
        let c = UNMutableNotificationContent()
        let r = session.map { Store.shared.row($0) } ?? J()
        c.title = r.title.string ?? title; c.body = body; c.sound = .default
        let on = Store.shared.machines.count > 1 ? r.on.string : nil
        c.subtitle = on ?? ""
        if let session {
            c.userInfo = ["session": session]; c.threadIdentifier = session
            if !answered { remember(session); turn[session, default: 0] += 1 }
            if r.status.str == "needs", !answered { return await asks(session, c) }
        }
        try? await UNUserNotificationCenter.current().add(.init(identifier: answered ? id : session ?? id, content: c, trigger: nil))
    }
    /// What it asks for, in place of only that it does; and the answer, where all of it can be read here. On a slow
    /// connection that takes a while to learn: said without it first, and again with it, quietly.
    private static func asks(_ session: String, _ c: UNMutableNotificationContent) async {
        let mine = turn[session]
        let say = { try? await UNUserNotificationCenter.current().add(.init(identifier: session, content: c, trigger: nil)) }
        let look = Task { await Store.shared.run("asked", ["id": session]) }
        let early = Task { try await Task.sleep(for: .seconds(1.5)); guard turn[session] == mine else { return false }; await say(); return true }
        let a = await look.value
        early.cancel()
        let said = (try? await early.value) ?? false
        guard turn[session] == mine else { return }
        // Answered while that was looked up.
        guard Store.shared.row(session).status.str == "needs" else { if said { clear(session) }; return }
        guard let d = a.detail.string else { if !said { await say() }; return }
        c.body = d
        c.subtitle = [Store.shared.row(session).ask.string, c.subtitle.isEmpty ? nil : c.subtitle].compactMap { $0 }.joined(separator: " · ")
        if let it = a.it.string { c.categoryIdentifier = "ask"; c.userInfo["ask"] = it }
        if said { c.sound = nil; c.interruptionLevel = .passive }
        await say()
    }
    /// Read on the phone or answered elsewhere: it needn't be said any more.
    static func clear(_ session: String) { turn[session, default: 0] += 1; UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [session, session + ".answer"]) }

    /// What's known of a session is how it is now, not from before its connection went.
    static func hears(_ session: String) -> Bool {
        let st = Store.shared, r = st.row(session)
        if !r.exists && st.machines.contains(where: \.partial.bool) { return false }
        return !st.standing && st.sessions.v.loaded.bool && !r.off.exists && (!r.exists || st.machines.contains { $0["key"].str == r.machine.str && $0.up.bool })
    }
    /// Allow or deny, from the Lock Screen: that request, or none.
    static func answer(_ session: String, _ ask: String, _ allow: Bool) async {
        let st = Store.shared
        // Its machine has to be there: a list from before the app was started knows nothing of that.
        func there() -> Bool { st.row(session).exists && hears(session) }
        // The app may have stood still since it was asked, its connections gone without its knowing: they're made again, and
        // it's said again if it was lost on the way. iOS gives about half a minute.
        // What came of it, and whether it may have got there with word of that lost.
        var how = "no", sent = false
        let until = Date.now + 22
        while !["yes", "gone"].contains(how), .now < until {
            await Store.link.reopen(); await Store.link.networkChanged()
            await st.run("reach", ["key": st.row(session).machine.str])
            for _ in 0..<8 where !there() { try? await Task.sleep(for: .seconds(0.25)) }
            guard there() else { continue }
            how = st.row(session).status.str == "needs" ? await st.run("answer", ["id": session, "it": ask, "allow": allow, "until": (until.timeIntervalSince1970 + 3) * 1000]).str : "gone"
            if how == "unsure" { sent = true }
            if how != "yes", how != "gone" { try? await Task.sleep(for: .seconds(0.5)) }
        }
        let title = st.row(session).title.str
        if how == "gone", !sent { await say(id: session + ".answer", title: title, body: "No longer waiting for your answer", session: session, answered: true) }
        else if how != "yes", how != "gone" { await say(id: session + ".answer", title: title, body: sent ? "Your answer may not have reached it. Open Cavvy to check." : "Your answer didn't reach it. Open Cavvy to answer.", session: session, answered: true) }
        try? await Task.sleep(for: .seconds(1.5))
    }

    // MARK: What was said, so waking to look says only what's new

    private static let key = "said"
    private static func mark(_ r: J) -> String { "\(r.status.str)\(Int(r.at.double ?? 0))" }
    /// One that can't be reached is as it was last heard to be.
    private static func marks() -> [String: String] { let was = said; return Dictionary(Store.shared.rows.map { r in (r.id.str, r.status.str == "away" ? was[r.id.str] ?? mark(r) : mark(r)) }, uniquingKeysWith: { a, _ in a }) }
    private static func remember(_ session: String) { let r = Store.shared.row(session); if r.status.str != "away" { var s = said; s[session] = mark(r); said = s } }
    private static var said: [String: String] {
        get { UserDefaults.standard.dictionary(forKey: key) as? [String: String] ?? [:] }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }
    /// All of it has been seen: the app is on screen.
    static func seen() { said = marks() }
    /// What needs you or has finished since.
    static func news() async {
        let was = said, now = marks(), quiet = Store.shared.sessions.v.quiet.bool
        for r in Store.shared.rows where !quiet && r.status.str != "away" && was[r.id.str] != now[r.id.str] {
            if r.status.str == "needs" { await say(id: r.id.str, title: r.title.str, body: r.ask.str, session: r.id.str) }
            // The one left on screen is never new to the core, though it ended with nobody looking.
            else if r.fresh.bool || (r.id.str == Store.shared.current && ["done", "failed", "stopped"].contains(r.status.str) && ["working", "needs"].contains { (was[r.id.str] ?? "").hasPrefix($0) }) { await say(id: r.id.str, title: r.title.str, body: ["failed": "Stopped with an error", "stopped": "Stopped"][r.status.str] ?? "Finished", session: r.id.str) }
        }
        said = now
    }

    private final class Desk: NSObject, UNUserNotificationCenterDelegate {
        func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) { done([.banner, .sound]) }
        // Not the async one: that ends off the main thread, where UIKit then stops the app.
        func userNotificationCenter(_: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
            let about = r.notification.request.content.userInfo, did = r.actionIdentifier
            let s = about["session"] as? String, ask = about["ask"] as? String
            nonisolated(unsafe) let done = done
            Task { @MainActor in
                if let s, let ask, ["yes", "no"].contains(did) { await Alerts.answer(s, ask, did == "yes") } else if let s { Store.shared.show(s) }
                done()
            }
        }
    }
}

/// iOS wakes the app now and then, when it thinks best: it looks at what the machines have to say.
@MainActor enum Background {
    private static let id = "dev.cavvy.look"
    static func start() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: id, using: .main) { t in MainActor.assumeIsolated {
            ask()
            // Said to be over once: the time running out and the work ending can come together.
            var over = false
            let end = { (ok: Bool) in if !over { over = true; t.setTaskCompleted(success: ok) } }
            let work = Task { await look(); end(!Task.isCancelled) }
            // Called on a thread of iOS's own.
            t.expirationHandler = { Task { @MainActor in work.cancel(); end(false) } }
        } }
    }
    static func ask() { let r = BGAppRefreshTaskRequest(identifier: id); r.earliestBeginDate = .now + 15 * 60; try? BGTaskScheduler.shared.submit(r) }
    /// A moment for every machine to answer, then what's new.
    static func look() async {
        let st = Store.shared
        await Store.link.reopen(); await Store.link.networkChanged()
        await st.run("look")
        for _ in 0..<10 where st.standing { try? await Task.sleep(for: .seconds(0.3)) }
        if Task.isCancelled { return }
        await Alerts.news()
        Island.sync()
    }

    // MARK: A little longer after you leave

    private static var stay = UIBackgroundTaskIdentifier.invalid
    /// iOS gives an app about half a minute: what ends in it is said at once.
    static func linger() {
        guard stay == .invalid else { return }
        stay = UIApplication.shared.beginBackgroundTask { MainActor.assumeIsolated { back() } }
    }
    static func back() { if stay != .invalid { UIApplication.shared.endBackgroundTask(stay); stay = .invalid } }

    // MARK: For as long as a session works

    private static let works = (Bundle.main.bundleIdentifier ?? "") + ".work.on"
    private static var held: BGContinuedProcessingTask?
    private static var known = false, asked = false
    /// What goes on, as far as is known: its machine out of reach, a session is as it was, whatever the list says.
    private static var on: [String] = []
    /// Kept running, with a line of iOS's own that says so: the app's needn't.
    static var kept: Bool { held != nil }
    private static var going: [J] { Store.shared.rows.filter { ["working", "needs"].contains($0.status.str) } + Store.shared.sessions.v.snoozed.list.filter { $0.status.str == "working" } }
    /// A session works: once you leave, half a minute is too short to hear that it needs you. iOS lets the app run on with
    /// it, and shows a banner with a way to stop it, once the app is left. Asked for while the app is open: a phone being
    /// locked starts nothing asked for on its way out.
    static func keep() {
        guard held == nil, !asked, Alerts.allowed, Store.shared.sessions.v.stays.bool, going.contains(where: { $0.status.str == "working" && Alerts.hears($0.id.str) }) else { return }
        if !known {
            known = true
            BGTaskScheduler.shared.register(forTaskWithIdentifier: works, using: .main) { t in MainActor.assumeIsolated { if let t = t as? BGContinuedProcessingTask { hold(t) } else { t.setTaskCompleted(success: true) } } }
        }
        let (title, line) = words()
        let r = BGContinuedProcessingTaskRequest(identifier: works, title: title, subtitle: line)
        r.strategy = .fail
        asked = (try? BGTaskScheduler.shared.submit(r)) != nil
        on = []; follow()
    }
    /// The list has changed: what works now may be out of reach the next moment.
    static func heard() { if held != nil || asked { follow() } else if UIApplication.shared.applicationState != .background { keep() } }
    private static func follow() { let now = going.map(\.id.str); on = now + on.filter { !now.contains($0) && !Alerts.hears($0) } }
    private static func words() -> (String, String) {
        let v = Store.shared.outside.v, n = going.count
        return (n > 1 ? "\(n) sessions" : v.title.string ?? going.first?.title.string ?? "Cavvy", v.off.string ?? v.line.string ?? "Working")
    }
    private static func hold(_ t: BGContinuedProcessingTask) {
        held = t; asked = false
        let id = ObjectIdentifier(t)
        t.expirationHandler = { Task { @MainActor in if let h = held, ObjectIdentifier(h) == id { release() } } }
        // How far it is can't be known, only that it goes on. Said to be unknown, iOS ends it within a minute of the phone
        // being locked: so it's a bar that gets ever slower and never full.
        t.progress.totalUnitCount = 1_000_000_000
        Island.sync()
        Task {
            var said = ("", ""), waits = 0, lost = 0, idle = 0, last = ""
            // What ended is said before the app sleeps, and one may go straight on with something else. Half an hour of only waiting for you is enough: the notification is there, and still works. As is half an hour of hearing nothing.
            while held === t, waits < 900, lost < 900, Store.shared.sessions.v.stays.bool {
                follow()
                let now = going
                idle = on.isEmpty ? idle + 1 : 0
                if idle == 3 { break }
                let busy = UIApplication.shared.applicationState == .active || now.contains { $0.status.str == "working" }
                waits = busy ? 0 : now.isEmpty ? waits : waits + 1
                lost = now.isEmpty ? lost + 1 : 0
                t.progress.completedUnitCount += max(1, (t.progress.totalUnitCount - t.progress.completedUnitCount) / 300)
                last = on.first ?? last
                let r = Store.shared.row(last)
                // iOS leaves this up for a while after: what it says then is how that ended.
                let w = !now.isEmpty ? words() : (r.title.string ?? said.0, r.off.string ?? (!on.isEmpty ? "Reconnecting" : ["failed": "Stopped with an error", "stopped": "Stopped"][r.status.str] ?? "Finished"))
                if w != said { said = w; t.updateTitle(w.0, subtitle: w.1) }
                try? await Task.sleep(for: .seconds(2))
            }
            if held === t { release() }
        }
    }
    /// The app is open: what iOS was asked for and never began is asked for again.
    static func opened() { if held == nil { release() }; keep() }
    private static func release() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: works); asked = false
        guard let t = held else { return }
        held = nil; t.setTaskCompleted(success: true); Island.sync()
    }
}
