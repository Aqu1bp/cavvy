import SwiftUI

/// Sub-agents and commands a session runs beside its replies.
struct WorkScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @Environment(\.inSheet) private var inSheet
    /// What runs is on top, as it was when this was opened: nothing changes places as it ends.
    @State private var commandsFirst: Bool?
    var body: some View {
        Watch(name: "work", params: ["id": id]) { v in
            let a = v.agents, c = v.commands
            List {
                if commandsFirst == true { part("Commands", c); part("Sub-agents", a) } else { part("Sub-agents", a); part("Commands", c) }
            }.onChange(of: v.exists, initial: true) { _, on in if on, commandsFirst == nil { commandsFirst = a.running.list.isEmpty && !c.running.list.isEmpty } }.listStyle(.plain).scrollContentBackground(.hidden).environment(\.defaultMinListRowHeight, 0)
                .overlay { if v.exists, [a.running, a.finished, c.running, c.finished].allSatisfy(\.list.isEmpty) { Text("Nothing in the background").font(.ui(16)).foregroundStyle(p.fg3) } }
                .toolbar {
                    ToolbarItem(placement: .principal) { Text("Background work").font(.ui(17, .semibold)).foregroundStyle(p.fg) }
                    if !(a.finished.list + c.finished.list).isEmpty { ToolbarItem(placement: .topBarTrailing) { Button("Clear") { store.act("clearTasks", ["id": id]) }.font(.ui(16)) } }
                }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline).safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
    }
    @ViewBuilder private func part(_ t: String, _ s: J) -> some View {
        let all = s.running.list + s.finished.list
        if !all.isEmpty {
            HStack { Text(t).font(.ui(15, .medium)).foregroundStyle(p.fg3); Spacer(); if s.stops.exists { Button("Stop all") { stop(s.stops) }.buttonStyle(.plain).font(.ui(15)).foregroundStyle(p.fg2) } }.padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 4).plainRow()
            ForEach(all, id: \.key.str) { r in line(r).plainRow() }
        }
    }
    private func line(_ r: J) -> some View {
        let live = ["running", "waiting", "queued"].contains(r.status.str), tone = r.tone.str
        return Button { if let a = r.agent.string { nav.go(.agent(id, a)) } else if let s = r.call.string { if inSheet { nav.go(.step(id, [s])) } else { store.sheet("step", ["session": id, "ids": [s]]) } } } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Group { if r.agent.exists { AgentMark(agent: r.provider.str, size: 15) } else { Image(systemName: "terminal").font(.system(size: 13)).foregroundStyle(p.fg3) } }.frame(width: 20)
                VStack(alignment: .leading, spacing: 3) {
                    Text(r.label.str).font(r.code.bool ? .code(14) : .ui(16)).foregroundStyle(p.fg).lineLimit(2).multilineTextAlignment(.leading).shine(live && r.status.str != "waiting")
                    if let s = r.step.string { Text(s).font(.ui(14)).foregroundStyle(p.fg2).lineLimit(1) }
                    let m = [r.model.string, r.meta.string].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    if !m.isEmpty { Text(m).font(.ui(14)).foregroundStyle(tone == "danger" || tone == "err" || tone == "error" ? p.danger : tone.hasPrefix("warn") ? p.warn : p.fg3).lineLimit(1) }
                }
                Spacer(minLength: 4)
                if r.agent.exists || r.call.exists { Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg4) }
            }.padding(.leading, 20 + CGFloat(r.depth.int ?? 0) * 18).padding(.trailing, 20).padding(.vertical, 10).contentShape(.rect)
        }.buttonStyle(RowPress()).disabled(!r.agent.exists && !r.call.exists)
            .swipeActions(edge: .trailing, allowsFullSwipe: false) { if r.stops.exists { Button("Stop") { stop(r.stops) }.tint(p.danger) } }
            .contextMenu { if r.stops.exists { Button("Stop", systemImage: "stop.fill", role: .destructive) { stop(r.stops) } }; Button("Copy", systemImage: "square.on.square") { UIPasteboard.general.string = r.label.str } }
    }
    /// What the core says stops it: its tasks, or the runs it handed to agents.
    private func stop(_ s: J) {
        if !s.tasks.strings.isEmpty { store.act("stopTasks", ["id": id, "tasks": s.tasks.strings]) }
        for a in s.agents.strings + [s.agent.string].compactMap({ $0 }) { store.act("stopAgent", ["id": id, "agent": a]) }
    }
}

/// A sub-agent's own work: what it was asked, and what it did.
struct AgentScreen: View {
    let id: String, agent: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var whole = false
    var body: some View {
        Watch(name: "agent", params: ["id": id, "agent": agent]) { v in
            ScrollView { VStack(alignment: .leading, spacing: 18) {
                if let q = v.prompt.string { Text(q).font(.ui(16)).lineSpacing(4).foregroundStyle(p.fg).lineLimit(whole ? nil : 6).padding(.horizontal, 16).padding(.vertical, 11).background(p.bubble, in: .rect(cornerRadius: 20, style: .continuous)).onTapGesture { withAnimation(.smooth) { whole.toggle() } } }
                RowList(session: id, agent: agent, rows: v.rows.list)
            }.frame(maxWidth: .infinity, alignment: .leading).padding(20) }.defaultScrollAnchor(v.since.exists ? .bottom : .top, for: .sizeChanges)
                .toolbar {
                    ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(v.name.str).font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1); HStack(spacing: 5) { if let m = v.model.string { Text(m) }; if let s = v.since.double { Clock(since: s) } else if let t = v.time.string { Text(t) } }.font(.ui(12.5)).foregroundStyle(p.fg3) }.frame(maxWidth: 220) }
                    if v.stops.exists { ToolbarItem(placement: .topBarTrailing) { Button("Stop", systemImage: "stop.fill") { store.act("stopAgent", ["id": id, "agent": agent]) } } }
                }
        }.environment(\.session, id).modifier(Links(session: id)).background { Floor() }.navigationBarTitleDisplayMode(.inline).safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
    }
}

/// Questions about a session, answered without adding to it.
struct AsideScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var talk: Talk?
    @FocusState private var askingFirst: Bool
    @FocusState private var typing: Bool
    @State private var tight = false
    private var asking: Bool { store.asideAsked.contains(id) }
    private var text: String { store.asideText[id] ?? "" }
    var body: some View {
        Watch(name: "aside", params: ["id": id]) { v in
            ZStack {
                if let talk, talk.id == v.id.string {
                    Conversation(t: talk, dock: AnyView(VStack(spacing: 10) {
                        ToastView()
                        if talk.live.v.card.exists { RequestCard(session: talk.id, c: talk.live.v.card, compact: typing, picked: talk.box.v.picked.strings).putAway(tight && typing).id(talk.live.v.card.id.str) }
                        Composer(id: talk.id, v: talk.live.v, box: talk.box.v, typing: $typing, sent: { talk.sends += 1 }).putAway(tight && talk.live.v.card.exists && !typing)
                            // Focus the field that will receive the first keystroke, once its draft has arrived.
                            .onChange(of: talk.box.v.exists, initial: true) { _, ready in
                                if ready, !asking { typing = true }
                            }
                    }), pill: nil).environment(\.aside, true)
                } else if !v.exists || v.id.exists || (v.opening.bool && !v.away.exists && !asking) {
                    Late { Waiting(text: "Opening") }
                } else if let error = v.error.string {
                    VStack(spacing: 12) {
                        Text(error).font(.ui(17)).foregroundStyle(p.fg2)
                        Button("Retry") { store.perform(v.retry, in: nav) }
                    }.padding(20)
                } else {
                    VStack { Spacer(); if asking { Waiting(text: "Opening") } else if v.opening.bool { EmptyView() } else { Text("Ask about this session").font(.ui(17)).foregroundStyle(p.fg2) }; Spacer() }.frame(maxWidth: .infinity)
                        .safeAreaBar(edge: .bottom) { VStack(spacing: 10) { ToastView(); first }.padding(.horizontal, 12).padding(.bottom, 6) }
                }
            }
            .onChange(of: v.id.string, initial: true) { _, n in if let n { if talk?.id != n { talk = Talk(n) }; kept(n) } else { talk = nil } }
            .toolbar {
                ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text("Side chat").font(.ui(17, .semibold)).foregroundStyle(p.fg); if let a = v.away.string { Text(a).font(.ui(12.5)).foregroundStyle(p.warn) } } }
                if v.id.exists { ToolbarItem(placement: .topBarTrailing) { Menu {
                    Button("Bring the answer to the session", systemImage: "arrow.turn.up.left") { store.act("aside.bring", ["id": id, "chat": v.id.str]); nav.back() }.disabled(!v.answer.bool)
                    Button("End side chat", systemImage: "xmark", role: .destructive) { store.act("aside.close", ["id": id, "chat": v.id.str]); nav.back() }
                } label: { Image(systemName: "ellipsis") }.accessibilityLabel("Side chat actions") } }
            }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline).roomToType($tight)
    }
    private var first: some View {
        HStack(alignment: .bottom, spacing: 6) {
            TextField("Ask anything", text: .init(get: { text }, set: { store.asideText[id] = $0.isEmpty ? nil : $0 }), axis: .vertical).disabled(asking).font(.ui(17)).foregroundStyle(p.fg).tint(p.accent).lineLimit(1...8).focused($askingFirst).padding(.leading, 18).padding(.vertical, 13).tapsToType { askingFirst = true }
                .onAppear { if !asking { askingFirst = true } }
            Button { store.askAside(id) } label: { Image(systemName: "arrow.up").font(.system(size: 16, weight: .bold)).foregroundStyle(p.inkFg).frame(width: 36, height: 36).background(p.ink, in: .circle) }.buttonStyle(.plain).disabled(empty || asking).opacity(empty ? 0.35 : 1).padding(6).accessibilityLabel("Send")
        }.pane(26)
    }
    /// Written while it opened, or not sent: in its own box now.
    private func kept(_ n: String) { if !asking, !text.isEmpty { store.tell("giveBack", ["id": n, "text": text]); store.asideText[id] = nil } }
    private var empty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}
