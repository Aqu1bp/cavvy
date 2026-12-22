import ActivityKit
import AppIntents
import SwiftUI

struct CavvyActivity: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var session: String, title: String, project: String
        var line: String, detail: String
        var asks: Bool, allows: Bool, done: Bool
        var since: Date
        var others: Int
    }
}

/// Answers a request from the Lock Screen or the Dynamic Island. The app sets `act`; the widget only names the intent.
struct AnswerIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Answer"
    static let isDiscoverable = false
    @Parameter(title: "Session") var session: String
    @Parameter(title: "Allow") var allow: Bool
    init() {}
    init(session: String, allow: Bool) { self.session = session; self.allow = allow }
    @MainActor static var act: (String, Bool) async -> Void = { _, _ in }
    func perform() async throws -> some IntentResult { await Self.act(session, allow); return .result() }
}
