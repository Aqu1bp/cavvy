import ActivityKit
import SwiftUI
import WidgetKit

private let fg = Color(hex: 0xEDEBE7), fg2 = Color(hex: 0xB5B0A8), fg3 = Color(hex: 0x8D8881), amber = Color(hex: 0xF0B04A), blue = Color(hex: 0x5B8CFF), green = Color(hex: 0x52C48C), red = Color(hex: 0xFF7B69)

/// How one that isn't working stands: ended, failed, stopped, or its machine can't be heard.
private struct End: View {
    let how: String; var size: CGFloat = 13
    var body: some View { Image(systemName: how == "away" ? "wifi.slash" : how == "failed" ? "xmark" : how == "stopped" ? "stop.fill" : "checkmark").font(.system(size: size, weight: .semibold)).foregroundStyle(how == "away" || how == "stopped" ? fg3 : how == "failed" ? red : green) }
}

private struct Words: View {
    let s: CavvyActivity.ContentState
    /// The phone hasn't heard for a while: what it knew may be over, so nothing is said to be going on, or answered.
    var stale = false
    private var asks: Bool { !s.ask.isEmpty && !stale }
    var body: some View {
        VStack(alignment: .leading, spacing: asks ? 10 : 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(s.title).font(.ui(16, .semibold)).foregroundStyle(fg).lineLimit(1)
                    Spacer(minLength: 8)
                    if s.done { End(how: s.how) }
                    else if !stale { Text(s.since, style: .timer).font(.ui(13)).monospacedDigit().foregroundStyle(fg3).multilineTextAlignment(.trailing).frame(width: 60, alignment: .trailing) }
                }
                // iOS cuts a card at 160 points: with buttons, what they'd allow is all there's room for.
                if stale, !s.done { Text("Open Cavvy for the latest").font(.ui(14)).foregroundStyle(fg3) }
                else if !asks { HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(s.line).lineLimit(1).font(.ui(14, s.asks ? .medium : .regular)).foregroundStyle(s.asks ? amber : s.done ? fg2 : Color(hex: 0xA6B7FF))
                    Text(s.detail).font(.code(12.5)).foregroundStyle(fg3).lineLimit(1).truncationMode(.middle)
                } }
                // Whole, when it can be allowed from here.
                if asks { Text(s.detail).font(.code(12.5)).foregroundStyle(fg2).fixedSize(horizontal: false, vertical: true) }
            }
            if asks {
                HStack(spacing: 8) {
                    Button(intent: AnswerIntent(session: s.session, ask: s.ask, allow: false)) { Text("Deny").font(.ui(15, .medium)).frame(maxWidth: .infinity).frame(height: 36).foregroundStyle(red).background(.white.opacity(0.09), in: .capsule) }
                    Button(intent: AnswerIntent(session: s.session, ask: s.ask, allow: true)) { Text("Allow once").font(.ui(15, .medium)).frame(maxWidth: .infinity).frame(height: 36).foregroundStyle(Color(hex: 0x181716)).background(fg, in: .capsule) }
                }.buttonStyle(.plain)
            } else if s.others > 0, !stale {
                Text("\(s.others) more running").font(.ui(12.5)).foregroundStyle(fg3)
            }
        }
    }
}

@main struct CavvyWidgets: WidgetBundle { var body: some Widget { CavvyLive() } }

struct CavvyLive: Widget {
    private func tint(_ c: ActivityViewContext<CavvyActivity>) -> Color { c.isStale || c.state.how == "away" ? fg3 : c.state.asks ? amber : blue }
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CavvyActivity.self) { c in
            HStack(alignment: .top, spacing: 12) { Mark(size: 22, c: fg, dot: tint(c)).padding(.top, 1); Words(s: c.state, stale: c.isStale) }
                .dynamicTypeSize(...DynamicTypeSize.large).padding(.horizontal, 16).padding(.vertical, c.state.ask.isEmpty || c.isStale ? 16 : 12).activityBackgroundTint(Color(hex: 0x181716).opacity(0.9)).activitySystemActionForegroundColor(fg)
        } dynamicIsland: { c in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { HStack(spacing: 7) { Mark(size: 20, c: fg, dot: tint(c)) }.padding(.leading, 6).padding(.top, 2) }
                DynamicIslandExpandedRegion(.trailing) { Text(c.state.project.components(separatedBy: " · ").first ?? "").font(.ui(13)).foregroundStyle(fg3).padding(.trailing, 6).padding(.top, 4) }
                DynamicIslandExpandedRegion(.bottom) { Words(s: c.state, stale: c.isStale).padding(.horizontal, 6).padding(.top, 4) }
            } compactLeading: { Mark(size: 19, c: fg, dot: tint(c)).padding(.leading, 2) }
            compactTrailing: {
                if c.isStale, !c.state.done { Image(systemName: "ellipsis").font(.system(size: 13, weight: .semibold)).foregroundStyle(fg3) }
                else if c.state.asks { Text("Needs you").font(.ui(13, .medium)).foregroundStyle(amber) }
                else if c.state.done { End(how: c.state.how, size: 12) }
                else { Text(c.state.since, style: .timer).font(.ui(13, .medium)).monospacedDigit().foregroundStyle(fg2).frame(maxWidth: 44) }
            } minimal: { Mark(size: 18, c: fg, dot: tint(c)) }
            .keylineTint(tint(c))
        }
    }
}
