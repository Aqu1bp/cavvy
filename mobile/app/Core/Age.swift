import Foundation

/// Native TimelineView ticks without a round trip to the phone core.
/// test/mobile-age.swift checks its relative labels against src/util/age.ts.
func ago(_ d: Date, _ now: Date = .now) -> String {
    let s = max(0, now.timeIntervalSince(d).rounded()), n = { (by: Double) in Int((s / by).rounded()) }
    if s < 45 { return "now" }
    if s < 3600 { return "\(max(1, n(60)))m" }
    if s < 86400 { return "\(n(3600))h" }
    if s < 86400 * 7 { return "\(n(86400))d" }
    let day = Date.FormatStyle.dateTime.day().month(.abbreviated)
    return d.formatted(Calendar.current.isDate(d, equalTo: now, toGranularity: .year) ? day : day.year())
}
