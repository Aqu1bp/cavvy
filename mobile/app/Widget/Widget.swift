import ActivityKit
import SwiftUI
import WidgetKit

private let fg = Color(hex: 0xEDEBE7), fg2 = Color(hex: 0xB5B0A8), fg3 = Color(hex: 0x8D8881), amber = Color(hex: 0xF0B04A), blue = Color(hex: 0x5B8CFF), green = Color(hex: 0x52C48C)

private struct Words: View {
    let s: CavvyActivity.ContentState
    var body: some View {
        VStack(alignment: .leading, spacing: s.ask.isEmpty ? 12 : 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(s.title).font(.ui(16, .semibold)).foregroundStyle(fg).lineLimit(1)
                    Spacer(minLength: 8)
                    if s.done { Image(systemName: "checkmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(green) }
                    else { Text(s.since, style: .timer).font(.ui(13)).monospacedDigit().foregroundStyle(fg3).multilineTextAlignment(.trailing).frame(width: 60, alignment: .trailing) }
                }
                // iOS cuts a card at 160 points: with buttons, what they'd allow is all there's room for.
                if s.ask.isEmpty { HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(s.line).lineLimit(1).font(.ui(14, s.asks ? .medium : .regular)).foregroundStyle(s.asks ? amber : s.done ? fg2 : Color(hex: 0xA6B7FF))
                    Text(s.detail).font(.code(12.5)).foregroundStyle(fg3).lineLimit(1).truncationMode(.middle)
                } }
                // Whole, when it can be allowed from here.
                if !s.ask.isEmpty { Text(s.detail).font(.code(12.5)).foregroundStyle(fg2).fixedSize(horizontal: false, vertical: true) }
            }
            if !s.ask.isEmpty {
                HStack(spacing: 8) {
                    Button(intent: AnswerIntent(session: s.session, ask: s.ask, allow: false)) { Text("Deny").font(.ui(15, .medium)).frame(maxWidth: .infinity).frame(height: 36).foregroundStyle(Color(hex: 0xFF7B69)).background(.white.opacity(0.09), in: .capsule) }
                    Button(intent: AnswerIntent(session: s.session, ask: s.ask, allow: true)) { Text("Allow once").font(.ui(15, .medium)).frame(maxWidth: .infinity).frame(height: 36).foregroundStyle(Color(hex: 0x181716)).background(fg, in: .capsule) }
                }.buttonStyle(.plain)
            } else if s.others > 0 {
                Text("\(s.others) more running").font(.ui(12.5)).foregroundStyle(fg3)
            }
        }
    }
}

@main struct CavvyWidgets: WidgetBundle { var body: some Widget { CavvyLive() } }

struct CavvyLive: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CavvyActivity.self) { c in
            HStack(alignment: .top, spacing: 12) { Mark(size: 22, c: fg, dot: c.state.asks ? amber : blue).padding(.top, 1); Words(s: c.state) }
                .dynamicTypeSize(...DynamicTypeSize.large).padding(.horizontal, 16).padding(.vertical, c.state.ask.isEmpty ? 16 : 12).activityBackgroundTint(Color(hex: 0x181716).opacity(0.9)).activitySystemActionForegroundColor(fg)
        } dynamicIsland: { c in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { HStack(spacing: 7) { Mark(size: 20, c: fg, dot: c.state.asks ? amber : blue) }.padding(.leading, 6).padding(.top, 2) }
                DynamicIslandExpandedRegion(.trailing) { Text(c.state.project.components(separatedBy: " · ").first ?? "").font(.ui(13)).foregroundStyle(fg3).padding(.trailing, 6).padding(.top, 4) }
                DynamicIslandExpandedRegion(.bottom) { Words(s: c.state).padding(.horizontal, 6).padding(.top, 4) }
            } compactLeading: { Mark(size: 19, c: fg, dot: c.state.asks ? amber : blue).padding(.leading, 2) }
            compactTrailing: {
                if c.state.asks { Text("Needs you").font(.ui(13, .medium)).foregroundStyle(amber) }
                else if c.state.done { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(green) }
                else { Text(c.state.since, style: .timer).font(.ui(13, .medium)).monospacedDigit().foregroundStyle(fg2).frame(maxWidth: 44) }
            } minimal: { Mark(size: 18, c: fg, dot: c.state.asks ? amber : blue) }
            .keylineTint(c.state.asks ? amber : blue)
        }
    }
}
