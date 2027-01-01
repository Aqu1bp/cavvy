import ActivityKit
import AppIntents
import SwiftUI

struct CavvyActivity: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var session: String, title: String, project: String
        var line: String, detail: String
        var asks: Bool
        /// The request that can be answered from here, by its id; empty when it has to be seen in the app.
        var ask: String
        var done: Bool
        /// How it stands once it isn't working: "" (it ended well), "failed", "stopped", or "away" (its machine can't be heard).
        var how: String
        var since: Date
        var others: Int
    }
}

/// Answers a request from the Lock Screen or the Dynamic Island. The app sets `act`; the widget only names the intent.
struct AnswerIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Answer"
    static let isDiscoverable = false
    /// Whoever holds a locked phone can't approve with it.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication
    @Parameter(title: "Session") var session: String
    @Parameter(title: "Request") var ask: String
    @Parameter(title: "Allow") var allow: Bool
    init() {}
    init(session: String, ask: String, allow: Bool) { self.session = session; self.ask = ask; self.allow = allow }
    @MainActor static var act: (String, String, Bool) async -> Void = { _, _, _ in }
    func perform() async throws -> some IntentResult { await Self.act(session, ask, allow); return .result() }
}
