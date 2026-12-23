import SwiftUI

/// Sub-agents and commands a session runs beside its replies.
struct WorkScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    var body: some View {
        Watch(name: "work", params: ["id": id]) { v in
            let a = v.agents, c = v.commands
            List {
                part("Sub-agents", a); part("Commands", c)
            }.listStyle(.plain).scrollContentBackground(.hidden).environment(\.defaultMinListRowHeight, 0)
                .overlay { if v.exists, [a.running, a.finished, c.running, c.finished].allSatisfy(\.list.isEmpty) { Text("Nothing in the background").font(.ui(16)).foregroundStyle(p.fg3) } }
                .toolbar {
                    ToolbarItem(placement: .principal) { Text("Background work").font(.ui(17, .semibold)).foregroundStyle(p.fg) }
                    if !(a.finished.list + c.finished.list).isEmpty { ToolbarItem(placement: .topBarTrailing) { Button("Clear") { store.act("clearTasks", ["id": id]) }.font(.ui(16)) } }
                }
        }.background { p.ground.ignoresSafeArea() }.navigationBarTitleDisplayMode(.inline).safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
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
        return Button { if let a = r.agent.string { nav.go(.agent(id, a)) } } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Group { if live { Dots(color: p.working, size: 3.4) } else if r.agent.exists { AgentMark(agent: r.provider.str, size: 15) } else { Image(systemName: "terminal").font(.system(size: 13)).foregroundStyle(p.fg3) } }.frame(width: 20)
                VStack(alignment: .leading, spacing: 3) {
                    Text(r.label.str).font(r.agent.exists ? .ui(16) : .code(14)).foregroundStyle(p.fg).lineLimit(2).multilineTextAlignment(.leading)
                    if let s = r.step.string { Text(s).font(.ui(14)).foregroundStyle(p.fg2).lineLimit(1) }
                    let m = [r.model.string, r.meta.string].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    if !m.isEmpty { Text(m).font(.ui(14)).foregroundStyle(tone == "danger" || tone == "err" || tone == "error" ? p.danger : tone.hasPrefix("warn") ? p.warn : p.fg3).lineLimit(1) }
                }
                Spacer(minLength: 4)
                if r.agent.exists { Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg4) }
            }.padding(.leading, 20 + CGFloat(r.depth.int ?? 0) * 18).padding(.trailing, 20).padding(.vertical, 10).contentShape(.rect)
        }.buttonStyle(RowPress()).disabled(!r.agent.exists)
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
                RowList(session: id, rows: v.rows.list)
                if v.since.exists, v.rows.list.isEmpty { Dots(color: p.working, size: 4.5) }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(20) }.defaultScrollAnchor(v.since.exists ? .bottom : .top, for: .sizeChanges)
                .toolbar {
                    ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(v.name.str).font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1); HStack(spacing: 5) { if let m = v.model.string { Text(m) }; if let s = v.since.double { Clock(since: s) } else if let t = v.time.string { Text(t) } }.font(.ui(12.5)).foregroundStyle(p.fg3) }.frame(maxWidth: 220) }
                    if v.stops.exists { ToolbarItem(placement: .topBarTrailing) { Button("Stop", systemImage: "stop.fill") { store.act("stopAgent", ["id": id, "agent": agent]) } } }
                }
        }.environment(\.session, id).background { p.ground.ignoresSafeArea() }.navigationBarTitleDisplayMode(.inline).safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
    }
}

/// Questions about a session, answered without adding to it.
struct AsideScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var talk: Talk?
    /// Kept while the app runs: there's no chat yet to have it as its draft.
    @State private var text: String
    @State private var asking = false
    @FocusState private var typing: Bool
    init(id: String) { self.id = id; _text = State(initialValue: Store.shared.asideText[id] ?? "") }
    var body: some View {
        Watch(name: "aside", params: ["id": id]) { v in
            ZStack {
                if let talk, talk.id == v.id.string {
                    Conversation(t: talk, dock: AnyView(VStack(spacing: 10) {
                        ToastView()
                        if talk.live.v.card.exists { RequestCard(session: talk.id, c: talk.live.v.card, compact: typing, picked: talk.box.v.picked.strings) }
                        Composer(id: talk.id, v: talk.live.v, box: talk.box.v, typing: $typing, sent: { talk.sends += 1 })
                    }), pill: nil).environment(\.aside, true)
                } else {
                    VStack { Spacer(); if asking || v.opening.bool { Dots(color: p.fg3, size: 5) } else { Text("Ask about this session").font(.ui(17)).foregroundStyle(p.fg2) }; Spacer() }.frame(maxWidth: .infinity)
                        .safeAreaBar(edge: .bottom) { VStack(spacing: 10) { ToastView(); first }.padding(.horizontal, 12).padding(.bottom, 6) }
                }
            }
            .onChange(of: text) { _, t in store.asideText[id] = t.isEmpty ? nil : t }
            .onChange(of: v.id.string, initial: true) { _, n in if let n { if talk?.id != n { talk = Talk(n) }; asking = false; kept(n) } else { talk = nil } }
            .toolbar {
                ToolbarItem(placement: .principal) { Text("Side chat").font(.ui(17, .semibold)).foregroundStyle(p.fg) }
                if v.id.exists { ToolbarItem(placement: .topBarTrailing) { Menu {
                    Button("Bring the answer to the session", systemImage: "arrow.turn.up.left") { store.act("aside.bring", ["id": id]); nav.back() }.disabled(!v.answer.bool)
                    Button("End side chat", systemImage: "xmark", role: .destructive) { store.act("aside.close", ["id": id]); nav.back() }
                } label: { Image(systemName: "ellipsis") }.accessibilityLabel("Side chat actions") } }
            }
        }.background { p.ground.ignoresSafeArea() }.navigationBarTitleDisplayMode(.inline).onAppear { if talk == nil { typing = true } }
    }
    private var first: some View {
        HStack(alignment: .bottom, spacing: 6) {
            TextField("Ask anything", text: $text, axis: .vertical).font(.ui(17)).foregroundStyle(p.fg).tint(p.accent).lineLimit(1...8).focused($typing).padding(.leading, 18).padding(.vertical, 13)
            Button(action: ask) { Image(systemName: "arrow.up").font(.system(size: 16, weight: .bold)).foregroundStyle(p.inkFg).frame(width: 36, height: 36).background(p.ink, in: .circle) }.buttonStyle(.plain).disabled(empty || asking).opacity(empty ? 0.35 : 1).padding(6).accessibilityLabel("Send")
        }.glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
    }
    /// Written while it opened, or not sent: in its own box now.
    private func kept(_ n: String) { if !text.isEmpty { store.tell("giveBack", ["id": n, "text": text]); text = "" } }
    private var empty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private func ask() {
        let q = text; asking = true; text = ""
        Task { if !(await store.run("aside.ask", ["id": id, "text": q]).bool) { asking = false; let back = [q, store.asideText[id] ?? ""].filter { !$0.isEmpty }.joined(separator: "\n"); text = back; if let talk { kept(talk.id) } else { store.asideText[id] = back } } }
    }
}
