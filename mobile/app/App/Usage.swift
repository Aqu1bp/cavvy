import SwiftUI

/// Keep both readings while switching tabs. Cost and Tokens use the same range and the same reading.
struct UsageScreen: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var showingLimits = false
    @State private var byTime = false
    @State private var spot: Int?

    var body: some View {
        Watch(name: "usage") { usage in
            Watch(name: "limits") { plans in
                VStack(spacing: 0) {
                    Picker("Usage", selection: tab(usage)) {
                        Text("Cost").tag("cost")
                        Text("Tokens").tag("tokens")
                        Text("Limits").tag("limits")
                    }.pickerStyle(.segmented).labelsHidden().padding(.horizontal, 16).padding(.vertical, 8)
                    ScrollView {
                        if showingLimits { limits(plans) }
                        else { history(usage) }
                    }
                    .id(showingLimits)
                    .scrollEdgeEffectStyle(.soft, for: .all)
                    .refreshable { await store.run(refresh) }
                }
                .toolbar {
                    ToolbarItem(placement: .principal) { Text("Usage").font(.ui(17, .semibold)).foregroundStyle(p.fg) }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Refresh", systemImage: "arrow.clockwise") { store.act(refresh) }
                    }
                }
            }
        }
        .background { Floor() }.navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
    }

    private var refresh: String { showingLimits ? "limits.refresh" : "usage.refresh" }
    private func tab(_ v: J) -> Binding<String> {
        Binding(get: { showingLimits ? "limits" : v.metric.string ?? "cost" }, set: { next in
            spot = nil
            showingLimits = next == "limits"
            if !showingLimits { store.tell("usage.metric", ["metric": next]) }
        })
    }

    @ViewBuilder private func status(_ v: J) -> some View {
        if let text = v.updating.string {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(text).foregroundStyle(p.fg3)
            }.font(.ui(14))
        }
        if let error = v.error.string {
            HStack(spacing: 10) {
                Text(error).foregroundStyle(p.warn)
                Spacer(minLength: 0)
                if v.retry.bool { Button("Try again") { store.act(refresh) }.buttonStyle(.plain).foregroundStyle(p.accentText).fixedSize() }
            }.font(.ui(14, .medium))
        }
        if let text = v.partial.string { Text(text).font(.ui(14)).foregroundStyle(p.warn) }
        if let text = v.previous.string { Text(text).font(.ui(14)).foregroundStyle(p.fg3) }
    }

    private func limits(_ v: J) -> some View {
        let plans = v.plans.list
        return LazyVStack(alignment: .leading, spacing: 20) {
            status(v)
            if plans.isEmpty && v.loaded.bool && !v.error.exists {
                Text("No plan limits to show").font(.ui(16)).foregroundStyle(p.fg3)
            }
            ForEach(plans, id: \.id.str) { plan in
                VStack(alignment: .leading, spacing: 12) {
                    planHeader(plan)
                    if let r = plan.reached.string { Text(r).foregroundStyle(plan.credits.bool ? p.warn : p.danger) }
                    if let r = plan.partly.string { Text(r).foregroundStyle(p.warn) }
                    if plan.credits.bool { Text("Using credits").foregroundStyle(p.warn) }
                    if let expired = plan.expired.string { Text(expired).foregroundStyle(p.fg3) }
                    ForEach(Array(plan.windows.list.enumerated()), id: \.offset) { _, w in
                        if let g = w.group.string { Text(g).font(.ui(14, .medium)).foregroundStyle(p.fg3).padding(.top, 2) }
                        VStack(spacing: 7) {
                            HStack(alignment: .firstTextBaseline) {
                                Text(w.label.str).foregroundStyle(p.fg2)
                                Spacer(minLength: 4)
                                Text(w.resets.str).foregroundStyle(p.fg3).font(.ui(13.5))
                                Text(w.pct.str).foregroundStyle(p.fg).monospacedDigit().frame(minWidth: 42, alignment: .trailing)
                            }
                            if let share = w.share.double { Bar(share: share / 100, tone: w.tone.str) }
                        }.accessibilityElement(children: .combine)
                    }
                }.font(.ui(15))
            }
        }.padding(.horizontal, 20).padding(.vertical, 16)
    }

    private func planHeader(_ plan: J) -> some View {
        let account = [plan.who.string, plan.on.string].compactMap { $0 }.joined(separator: " · ")
        let detail = [plan.balance.string, plan.asOf.string].compactMap { $0 }.joined(separator: " · ")
        return HStack(alignment: .top, spacing: 10) {
            AgentMark(agent: plan.provider.str, size: 20).padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(plan.title.str).font(.ui(17, .semibold)).foregroundStyle(p.fg).accessibilityAddTraits(.isHeader)
                if !account.isEmpty { Text(account).lineLimit(2).truncationMode(.middle) }
                if !detail.isEmpty { Text(detail).monospacedDigit() }
            }.font(.ui(13.5)).foregroundStyle(p.fg3)
        }
    }

    private func history(_ v: J) -> some View {
        LazyVStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Menu {
                        ForEach([1, 7, 30, 90], id: \.self) { n in
                            Button { spot = nil; store.tell("usage.days", ["days": n]) } label: {
                                if v.days.int == n { Label(range(n), systemImage: "checkmark") }
                                else { Text(range(n)) }
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Text(range(v.days.int ?? 7))
                            Image(systemName: "chevron.up.chevron.down").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(p.fg3)
                        }.font(.ui(16, .medium)).foregroundStyle(p.fg).frame(height: 40).contentShape(.rect)
                    }
                    Spacer()
                    if let age = v.asOf.string { Text(age).font(.ui(13.5)).foregroundStyle(p.fg3) }
                }
                status(v)
                if let e = v.empty.string { Text(e).font(.ui(16)).foregroundStyle(p.fg3) }
                if let total = v.total.string {
                    if v.subtotal.bool { Text("Subtotal").font(.ui(14, .medium)).foregroundStyle(p.fg2) }
                    Text(total).font(.ui(38, .semibold)).tracking(-1).monospacedDigit().foregroundStyle(p.fg)
                        .lineLimit(1).minimumScaleFactor(0.5).contentTransition(.numericText())
                    Text(v.line.str).font(.ui(15)).lineSpacing(3).foregroundStyle(p.fg3)
                }
            }
            if v.total.exists {
                if v.machines.list.count > 1 { group("Machines", v.machines.list) }
                chart(v)
                ForEach(v.sources.list, id: \.id.str) { s in
                    line(s) { Circle().fill(color(s.id.str)).frame(width: 9, height: 9) }
                }
                Picker("Breakdown", selection: $byTime) {
                    Text("Model").tag(false)
                    Text("\(v.period.str) (UTC)").tag(true)
                }.pickerStyle(.segmented).labelsHidden()
                breakdown(byTime ? v.periods.list : v.models.list)
                if !v.accounts.list.isEmpty { group("Accounts", v.accounts.list) }
                group("By token type", v.types.list)
                if let s = v.saved.string { Text("Caching saved \(s).").font(.ui(15)).foregroundStyle(p.fg3) }
                ForEach(v.notes.strings, id: \.self) { Text($0).font(.ui(14)).foregroundStyle(p.fg3) }
            }
        }.padding(.horizontal, 20).padding(.vertical, 8)
    }

    private func range(_ n: Int) -> String { n == 1 ? "Last 24 hours" : "Last \(n) days" }
    private func group(_ title: String, _ rows: [J]) -> some View {
        LazyVStack(alignment: .leading, spacing: 4) {
            Text(title).font(.ui(15, .medium)).foregroundStyle(p.fg3).accessibilityAddTraits(.isHeader)
            breakdown(rows)
        }
    }
    private func breakdown(_ rows: [J]) -> some View {
        LazyVStack(spacing: 4) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, r in
                line(r) { if let provider = r.provider.string { AgentMark(agent: provider, size: 15) } }
            }
        }
    }
    private func line<L: View>(_ v: J, @ViewBuilder mark: () -> L) -> some View {
        HStack(spacing: 10) {
            mark()
            VStack(alignment: .leading, spacing: 2) {
                Text(v.name.str).lineLimit(2).truncationMode(.middle)
                if let detail = v.detail.string { Text(detail).font(.ui(13)).foregroundStyle(p.fg3) }
            }
            Spacer(minLength: 0)
            Text(v.value.str).monospacedDigit().foregroundStyle(p.fg).fixedSize()
            Text(v.pct.str).monospacedDigit().foregroundStyle(p.fg3).frame(width: 52, alignment: .trailing)
        }.font(.ui(15.5)).foregroundStyle(p.fg2).frame(minHeight: v.detail.exists ? 50 : 38).accessibilityElement(children: .combine)
    }

    private func color(_ s: String) -> Color { switch s { case "claude-code": p.fg; case "codex": p.fg3; case "plans": p.fg4; default: p.lineStrong } }
    /// The busiest period gives the chart its scale until a finger picks another.
    private func chart(_ v: J) -> some View {
        let bars = v.bars.list, ticks = v.ticks.list
        let top = max(bars.compactMap { $0["v"].double }.max() ?? 0, 0.000001), n = max(1, bars.count)
        let picked = spot ?? v.busiest.int ?? 0
        return VStack(alignment: .leading, spacing: 8) {
            if bars.indices.contains(picked) {
                let b = bars[picked]
                HStack {
                    Text(spot == nil ? "Peak · \(b.at.str)" : b.at.str).foregroundStyle(p.fg3)
                    Spacer()
                    Text(b.total.str).foregroundStyle(p.fg)
                }.font(.ui(14)).monospacedDigit()
            }
            GeometryReader { g in
                let w = g.size.width / CGFloat(n), gap = min(3, w * 0.25)
                HStack(alignment: .bottom, spacing: 0) {
                    ForEach(Array(bars.enumerated()), id: \.offset) { i, b in
                        VStack(spacing: 1) {
                            ForEach(b.parts.list.reversed(), id: \.id.str) { s in
                                Rectangle().fill(color(s.id.str)).frame(height: max(1, g.size.height * CGFloat((s["v"].double ?? 0) / top) - 1))
                            }
                        }
                        .frame(width: max(1, w - gap))
                        .clipShape(.rect(topLeadingRadius: min(4, w / 3), topTrailingRadius: min(4, w / 3)))
                        .frame(width: w).opacity(spot == nil || spot == i ? 1 : 0.35)
                    }
                }.frame(maxHeight: .infinity, alignment: .bottom)
                    .contentShape(.rect).simultaneousGesture(DragGesture(minimumDistance: 0).onChanged { d in
                        if w > 0 { spot = max(0, min(n - 1, Int(d.location.x / w))) }
                    }.onEnded { _ in spot = nil })
            }.frame(height: 150).sensoryFeedback(.selection, trigger: spot)
            Rectangle().fill(p.line).frame(height: 1)
            GeometryReader { g in
                let w = g.size.width / CGFloat(n)
                let every = max(1, Int((Double(ticks.count) * 58 / Double(max(1, g.size.width))).rounded(.up)))
                ForEach(Array(ticks.enumerated()), id: \.offset) { i, t in
                    if (ticks.count - 1 - i) % every == 0 {
                        Text(t.label.str).font(.ui(11.5)).foregroundStyle(p.fg3).fixedSize()
                            .position(x: min(g.size.width - 20, max(20, (CGFloat(t.i.int ?? 0) + 0.5) * w)), y: 7)
                    }
                }
            }.frame(height: 14)
        }.accessibilityElement(children: .combine)
    }
}
