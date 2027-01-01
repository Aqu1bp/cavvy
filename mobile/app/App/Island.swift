import ActivityKit
import UIKit

/// The one session worth showing outside the app, as the core picks it (its `outside` view).
@MainActor enum Island {
    private static var activity: Activity<CavvyActivity>?
    /// The last run's are gone, so a new one can start.
    private static var swept = false
    private static var ending: Task<Void, Never>?
    static func sync() {
        let st = Store.shared
        guard let v = st.outside?.v else { return }
        if !swept { swept = true; activity = Activity<CavvyActivity>.activities.first; for a in Activity<CavvyActivity>.activities.dropFirst() { Task { await a.end(nil, dismissalPolicy: .immediate) } } }
        guard st.island, !Background.kept, ActivityAuthorizationInfo().areActivitiesEnabled else { return end() }
        let away = v.status.str == "away", live = ["needs", "working"].contains(v.status.str)
        // Nothing is said of the list until it has come.
        guard v.id.exists else { if st.sessions.v.loaded.bool { end() }; return }
        guard live || activity != nil else { return }
        let asks = v.status.str == "needs"
        let state = CavvyActivity.ContentState(session: v.id.str, title: v.title.str, project: [v.project.string, v.on.string].compactMap { $0 }.joined(separator: " · "), line: v.off.string ?? v.line.str, detail: v.detail.str, asks: asks, ask: v.it.str, done: !live, how: away ? "away" : ["failed", "stopped"].contains(v.status.str) ? v.status.str : "", since: v.since.date ?? .now, others: v.others.int ?? 0)
        // What the phone last heard isn't news for long once it can't hear more.
        let c = ActivityContent(state: state, staleDate: live ? .now + 600 : nil)
        ending?.cancel()
        // The last one's end, left to be read, would lie over what goes on now.
        if live { for a in Activity<CavvyActivity>.activities where a.id != activity?.id { Task { await a.end(nil, dismissalPolicy: .immediate) } } }
        if let a = activity, a.activityState == .active || a.activityState == .stale { Task { await a.update(c) }; if !live, !away { ending = Task { try? await Task.sleep(for: .seconds(8)); if !Task.isCancelled { activity = nil; await a.end(c, dismissalPolicy: .after(.now + 900)) } } } }
        else if live, UIApplication.shared.applicationState == .active { activity = try? Activity.request(attributes: .init(), content: c) }
    }
    private static func end() { let a = activity; activity = nil; Task { await a?.end(nil, dismissalPolicy: .immediate) } }
}
