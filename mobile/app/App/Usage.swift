import SwiftUI

/// Where each plan stands, then what was used and what it would have cost.
struct UsageScreen: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var spot: Int?
    var body: some View {
        ScrollView { VStack(alignment: .leading, spacing: 40) {
            Watch(name: "limits") { limits($0) }
            Watch(name: "usage") { usage($0) }
        }.padding(.horizontal, 20).padding(.vertical, 16) }
            .refreshable { async let a = store.run("limits.refresh"); async let b = store.run("usage.refresh"); _ = await (a, b) }
            .background { Floor() }.navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .principal) { Text("Usage").font(.ui(17, .semibold)).foregroundStyle(p.fg) } }
            .safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
    }

    @ViewBuilder private func limits(_ v: J) -> some View {
        let plans = v.plans.list
        VStack(alignment: .leading, spacing: 26) {
            if plans.isEmpty { if v.loaded.bool { Text("No plan limits to show").font(.ui(16)).foregroundStyle(p.fg3) } else { Waiting().frame(maxWidth: .infinity).frame(height: 60) } }
            ForEach(plans, id: \.id.str) { l in
                VStack(alignment: .leading, spacing: 13) {
                    HStack(alignment: .center, spacing: 10) {
                        AgentMark(agent: l.provider.str, size: 20)
                        VStack(alignment: .leading, spacing: 1) { Text(l.title.str).font(.ui(17, .semibold)).foregroundStyle(p.fg); let s = [l.who.string, l.on.string].compactMap { $0 }.joined(separator: " · "); if !s.isEmpty { Text(s).font(.ui(13.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle) } }
                        Spacer(minLength: 4); if let b = l.balance.string { Text(b).font(.ui(14)).foregroundStyle(p.fg3).lineLimit(1).fixedSize() }
                    }
                    if let r = l.reached.string { Text(r).font(.ui(15)).foregroundStyle(p.danger) } else if let r = l.partly.string { Text(r).font(.ui(15)).foregroundStyle(p.warn) }
                    if l.credits.bool { Text("Using credits").font(.ui(15)).foregroundStyle(p.warn) }
                    ForEach(Array(l.windows.list.enumerated()), id: \.offset) { _, w in
                        if let g = w.group.string { Text(g).font(.ui(14, .medium)).foregroundStyle(p.fg3).padding(.top, 2) }
                        VStack(spacing: 7) {
                            HStack(alignment: .firstTextBaseline) { Text(w.label.str).foregroundStyle(p.fg2); Spacer(); Text(w.resets.str).foregroundStyle(p.fg3).font(.ui(13.5)); Text(w.pct.str).foregroundStyle(p.fg).monospacedDigit().frame(minWidth: 42, alignment: .trailing) }.font(.ui(15))
                            Bar(share: (w.share.double ?? 0) / 100, tone: w.tone.str)
                        }
                    }
                }
            }
        }
    }

    private func color(_ s: String) -> Color { switch s { case "claude-code": p.fg; case "codex": p.fg3; case "plans": p.fg4; default: p.lineStrong } }

    @ViewBuilder private func usage(_ v: J) -> some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 18) {
                Menu { ForEach([1, 7, 30, 90], id: \.self) { n in Button { spot = nil; store.act("usage.days", ["days": n]) } label: { if v.days.int == n { Label(range(n), systemImage: "checkmark") } else { Text(range(n)) } } } } label: { pick(range(v.days.int ?? 7)) }
                Menu { ForEach(["cost", "tokens"], id: \.self) { m in Button { store.act("usage.metric", ["metric": m]) } label: { if v.metric.str == m { Label(m == "cost" ? "Cost" : "Tokens", systemImage: "checkmark") } else { Text(m == "cost" ? "Cost" : "Tokens") } } } } label: { pick(v.metric.str == "tokens" ? "Tokens" : "Cost") }
                Spacer(); if v.busy.bool { Waiting(text: "Updating", size: 14) }
            }
            if let e = v.error.string { Text(e).font(.ui(15)).foregroundStyle(p.danger); Button("Try again") { store.act("usage.refresh") }.buttonStyle(Press(kind: .quiet, height: 42, wide: false)) }
            if let e = v.empty.string { Text(e).font(.ui(16)).foregroundStyle(p.fg3) }
            else if v.total.exists {
                VStack(alignment: .leading, spacing: 6) { Text(v.total.str).font(.ui(38, .semibold)).tracking(-1).monospacedDigit().foregroundStyle(p.fg).lineLimit(1).minimumScaleFactor(0.5).contentTransition(.numericText()); Text(v.line.str).font(.ui(15)).lineSpacing(3).foregroundStyle(p.fg3) }
                chart(v.bars.list, v.ticks)
                VStack(spacing: 0) { ForEach(v.sources.list, id: \.id.str) { s in line { Circle().fill(color(s.id.str)).frame(width: 9, height: 9); Text(s.name.str) } value: { s } } }
                group("Models") { ForEach(Array(v.models.list.prefix(12).enumerated()), id: \.offset) { _, m in line { AgentMark(agent: m.source.str == "api" ? "" : m.source.str, size: 15); Text(m.name.str).lineLimit(1).truncationMode(.middle) } value: { m } } }
                if !v.accounts.list.isEmpty { group("Accounts") { ForEach(Array(v.accounts.list.enumerated()), id: \.offset) { _, a in line { AgentMark(agent: a.source.str, size: 15); Text(a.name.str).lineLimit(1).truncationMode(.middle) } value: { a } } } }
                group(v.metric.str == "tokens" ? "Kinds of token" : "Cost breakdown") { ForEach(v.types.list, id: \.name.str) { t in line { Text(t.name.str) } value: { t } } }
                if let s = v.saved.string { Text("Caching saved \(s).").font(.ui(15)).foregroundStyle(p.fg3) }
                ForEach(v.notes.strings, id: \.self) { Text($0).font(.ui(14)).foregroundStyle(p.fg3) }
            }
        }.opacity(v.stale.bool ? 0.5 : 1).animation(.smooth, value: v)
    }
    private func range(_ n: Int) -> String { n == 1 ? "Last 24 hours" : "Last \(n) days" }
    private func pick(_ t: String) -> some View { HStack(spacing: 5) { Text(t); Image(systemName: "chevron.up.chevron.down").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(p.fg3) }.font(.ui(16, .medium)).foregroundStyle(p.fg).frame(height: 40).contentShape(.rect) }
    private func group<C: View>(_ t: String, @ViewBuilder _ c: () -> C) -> some View { VStack(alignment: .leading, spacing: 4) { Text(t).font(.ui(15, .medium)).foregroundStyle(p.fg3); c() } }
    private func line<L: View>(@ViewBuilder _ l: () -> L, value: () -> J) -> some View { let v = value(); return HStack(spacing: 10) { l(); Spacer(minLength: 8); Text(v.value.str).monospacedDigit().foregroundStyle(p.fg); Text(v.pct.str).monospacedDigit().foregroundStyle(p.fg3).frame(width: 52, alignment: .trailing) }.font(.ui(15.5)).foregroundStyle(p.fg2).frame(minHeight: 38) }
    /// A bar for each hour or day, by who used it; a finger along it says which.
    private func chart(_ bars: [J], _ ticks: J) -> some View {
        let top = max(bars.compactMap { $0["v"].double }.max() ?? 0, 0.000001), n = max(1, bars.count)
        return VStack(alignment: .leading, spacing: 8) {
            Group { if let spot, bars.indices.contains(spot) { let b = bars[spot]; HStack { Text(b.at.str).foregroundStyle(p.fg3); Spacer(); Text(b.total.string ?? "Nothing").foregroundStyle(p.fg) } } else { Text(" ") } }.font(.ui(14)).monospacedDigit()
            GeometryReader { g in
                let w = g.size.width / CGFloat(n), gap = min(3, w * 0.25)
                HStack(alignment: .bottom, spacing: 0) { ForEach(Array(bars.enumerated()), id: \.offset) { i, b in
                    VStack(spacing: 1) { ForEach(b.parts.list.reversed(), id: \.id.str) { s in Rectangle().fill(color(s.id.str)).frame(height: max(1, g.size.height * CGFloat((s["v"].double ?? 0) / top) - 1)) } }
                        .frame(width: max(1, w - gap)).clipShape(.rect(topLeadingRadius: min(4, w / 3), topTrailingRadius: min(4, w / 3))).frame(width: w).opacity(spot == nil || spot == i ? 1 : 0.35)
                } }.frame(maxHeight: .infinity, alignment: .bottom)
                    .contentShape(.rect).gesture(DragGesture(minimumDistance: 0).onChanged { d in spot = max(0, min(n - 1, Int(d.location.x / w))) }.onEnded { _ in spot = nil })
            }.frame(height: 150).sensoryFeedback(.selection, trigger: spot)
            Rectangle().fill(p.line).frame(height: 1)
            GeometryReader { g in let w = g.size.width / CGFloat(n), all = ticks.list, every = max(1, Int((Double(all.count) * 58 / Double(max(1, g.size.width))).rounded(.up)))
                ForEach(Array(all.enumerated()), id: \.offset) { i, t in if (all.count - 1 - i) % every == 0 { Text(t.label.str).font(.ui(11.5)).foregroundStyle(p.fg3).fixedSize().position(x: min(g.size.width - 20, max(20, (CGFloat(t.i.int ?? 0) + 0.5) * w)), y: 7) } }
            }.frame(height: 14)
        }.accessibilityElement().accessibilityLabel("Use over time")
    }
}
