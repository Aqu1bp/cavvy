import ActivityKit
import UIKit

/// The one session worth showing outside the app: what waits on you first, else what's working.
@MainActor enum Island {
    static var activity: Activity<CavvyActivity>?
    /// The session last worked with here: the one you'd want to follow when you leave.
    static var last: Session?
    /// The last run's are gone, so a new one can start.
    static var swept = false
    static func sync(ended: Bool = false) {
        let st = Store.shared
        guard swept else { return }
        guard st.island, ActivityAuthorizationInfo().areActivitiesEnabled else { end(); return }
        let needs = st.sessions.filter { $0.status == .needs }, working = st.sessions.filter { $0.status == .working }
        guard let s = (last.flatMap { l in l.running ? l : nil }) ?? needs.first ?? working.first ?? last else { return end() }
        var state = CavvyActivity.ContentState(session: s.id.uuidString, title: s.title, project: "\(s.project) · \(s.machine)", line: s.live?.label ?? "Finished", detail: s.live?.detail ?? "", asks: s.status == .needs, allows: s.request?.allows ?? false, done: !s.running, since: s.turns.last?.started ?? .now, others: max(0, needs.count + working.count - 1))
        if let r = s.request { state.line = r.line; state.detail = "" }
        let c = ActivityContent(state: state, staleDate: nil)
        if let a = activity, a.activityState == .active { Task { await a.update(c) } }
        else if UIApplication.shared.applicationState == .active { activity = try? Activity.request(attributes: .init(), content: c) }
    }
    static func end() { let a = activity; activity = nil; Task { await a?.end(nil, dismissalPolicy: .immediate) } }
    static func sweep() async { for a in Activity<CavvyActivity>.activities { await a.end(nil, dismissalPolicy: .immediate) } }
}
