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
        c.setNotificationCategories([.init(identifier: "session", actions: [], intentIdentifiers: [])])
    }
    static func ask() async { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) }
    static func badge(_ n: Int) { UNUserNotificationCenter.current().setBadgeCount(n) }

    /// One for each session at a time: a later one takes the place of an earlier.
    static func say(id: String, title: String, body: String, session: String?) async {
        let c = UNMutableNotificationContent()
        let r = session.map { Store.shared.row($0) } ?? J()
        c.title = r.title.string ?? title; c.body = body; c.sound = .default
        if Store.shared.machines.count > 1, let on = r.on.string { c.subtitle = on }
        if let session { c.userInfo = ["session": session]; c.threadIdentifier = session; remember(session) }
        try? await UNUserNotificationCenter.current().add(.init(identifier: session ?? id, content: c, trigger: nil))
    }
    /// Read on the phone or answered elsewhere: it needn't be said any more.
    static func clear(_ session: String) { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [session]) }

    /// Allow or deny, from the Lock Screen: that request, or none.
    static func answer(_ session: String, _ ask: String, _ allow: Bool) async {
        let st = Store.shared
        // Its machine has to be there: a list from before the app was started knows nothing of that.
        func there() -> Bool { let r = st.row(session); return !st.standing && r.exists && !r.off.exists && st.machines.contains { $0["key"].str == r.machine.str && $0.up.bool } }
        for _ in 0..<80 where !there() { try? await Task.sleep(for: .seconds(0.25)) }
        let ok = there() ? await st.run("respond", ["id": session, "it": ask, "response": ["kind": "permission", "choice": allow ? "yes" : "no"]]).bool : false
        if !ok { await say(id: session, title: st.row(session).title.str, body: "Your answer didn't reach it. Open Cavvy to answer.", session: session) }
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
            else if r.fresh.bool || (r.id.str == Store.shared.current && ["done", "failed"].contains(r.status.str) && ["working", "needs"].contains { (was[r.id.str] ?? "").hasPrefix($0) }) { await say(id: r.id.str, title: r.title.str, body: r.status.str == "failed" ? "Stopped with an error" : "Finished", session: r.id.str) }
        }
        said = now
    }

    private final class Desk: NSObject, UNUserNotificationCenterDelegate {
        func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .sound] }
        func userNotificationCenter(_: UNUserNotificationCenter, didReceive r: UNNotificationResponse) async {
            guard let s = r.notification.request.content.userInfo["session"] as? String else { return }
            await MainActor.run { Store.shared.show(s) }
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
            t.expirationHandler = { MainActor.assumeIsolated { work.cancel(); end(false) } }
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
}
