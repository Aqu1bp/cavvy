import SwiftUI

/// A turn: what was asked, then its rows (mobile/core/src/rows.ts), each drawn again only when it changed.
struct TurnView: View {
    var session: String; var v: J; var last: Bool
    @Environment(\.p) private var p
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if v.prompt.exists { PromptView(session: session, turn: v.id.str, v: v.prompt).equatable().modifier(FoundRow(id: v.id.str + ":prompt")).padding(.bottom, 16) }
            RowList(session: session, turn: v.id.str, rows: v.rows.list, last: last)
        }
    }
}

struct RowList: View {
    var session: String; var turn = ""; var agent = ""; var rows: [J]; var last = true
    /// A list of steps, with room for a finger on each.
    var still = false
    var body: some View {
        // Folded into "Worked for", its steps stand where they'd stand without it.
        let less = rows.contains { $0.k.str == "worked" } ? 1 : 0
        let shown = rows.filter { last || $0.k.str != "foot" }
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(shown.enumerated()), id: \.element.id.str) { i, r in
                let d = max(0, (r.d.int ?? 0) - less), before = i > 0 ? shown[i - 1] : J(), was = i > 0 ? max(0, (before.d.int ?? 0) - less) : 0
                RowView(session: session, turn: turn, whose: agent, r: r).equatable().modifier(FoundRow(id: r.id.str))
                    // What the live line said is a row now, in its place: it goes at once.
                    .transition(r.k.str == "live" ? .asymmetric(insertion: .opacity, removal: .identity) : .opacity)
                    .padding(.top, i == 0 ? 0 : d > 0 ? 0 : was > 0 ? 14 : still && r.k.str == "step" && before.k.str == "step" ? 20 : gap(before, r))
                    .padding(.vertical, d > 0 ? 6.5 : 0).padding(.leading, CGFloat(d) * 14)
                    .overlay(alignment: .leading) { ForEach(0..<d, id: \.self) { n in Lead().padding(.leading, CGFloat(n) * 14) } }
            }
        }.animation(.smooth(duration: 0.28), value: shown.map(\.id.str))
    }
    private func gap(_ a: J, _ b: J) -> CGFloat {
        let small: Set = ["run", "step", "worked", "info", "rule", "switch", "end", "agent"]
        return small.contains(a.k.str) && small.contains(b.k.str) ? 9 : b.k.str == "foot" ? 10 : 16
    }
}
private struct Lead: View { @Environment(\.p) private var p; var body: some View { Rectangle().fill(p.line).frame(width: 1.5) } }

private let bubble = RoundedCorners()
private struct RoundedCorners { var shape: UnevenRoundedRectangle { .rect(topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20, style: .continuous) } }

/// A message that waits for a connection, where it will stand once it's sent.
struct Unsent: View {
    var session: String; var v: J
    @Environment(\.p) private var p
    var body: some View {
        HStack { Spacer(minLength: 52)
            VStack(alignment: .trailing, spacing: 0) {
                Text(v.text.str).font(.ui(16.5)).lineSpacing(4).lineLimit(12).foregroundStyle(p.fg2).padding(.horizontal, 16).padding(.vertical, 11).background(p.bubble.opacity(0.6), in: bubble.shape)
                HStack(spacing: 0) {
                    // Its machine may have it already: it can't be taken back until that's known.
                    Text(v.maybe.bool ? "Checking when connected" : "Sends when connected").foregroundStyle(p.fg3).frame(height: 44)
                    if !v.maybe.bool { Button("Cancel") { Store.shared.act("unsend", ["id": session]) }.buttonStyle(.plain).foregroundStyle(p.fg2).fontWeight(.medium).padding(.leading, 12).frame(height: 44).contentShape(.rect) }
                }.font(.ui(13))
            }
        }
    }
}

struct PromptView: View, Equatable {
    var session: String; var turn: String; var v: J
    @Environment(\.p) private var p
    @Environment(\.found) private var found
    @State private var whole = false
    nonisolated static func == (a: PromptView, b: PromptView) -> Bool { a.v == b.v && a.turn == b.turn }
    /// What was written, what it tags (and a command's name) in the accent.
    private var said: AttributedString {
        let t = v.text.str
        var a = AttributedString(t)
        for g in v.tags.list { if let i = g[0].int, let j = g[1].int, j <= t.utf16.count, let r = Range(NSRange(location: i, length: j - i), in: a) { a[r].foregroundColor = p.accentText } }
        return a
    }
    var body: some View {
        if v.peer.exists { PeerView(r: v.peer) } else {
            HStack { Spacer(minLength: 52)
                VStack(alignment: .trailing, spacing: 8) {
                    if v.images.exists { PromptImages(session: session, v: v.images) }
                    ForEach(Array(v.files.list.enumerated()), id: \.offset) { _, f in HStack(spacing: 8) { Image(systemName: "doc").font(.system(size: 13)); Text(f.name.str).lineLimit(1).truncationMode(.middle); Text(f.size.str).foregroundStyle(p.fg3) }.font(.ui(14)).foregroundStyle(p.fg2).padding(.horizontal, 13).frame(height: 36).background(p.fill, in: .capsule) }
                    ForEach(Array(v.comments.list.enumerated()), id: \.offset) { _, c in VStack(alignment: .leading, spacing: 3) { Text(c.at.str).font(.code(12.5)).foregroundStyle(p.accentText); Text(c.text.str).font(.ui(15)).foregroundStyle(p.fg) }.padding(.horizontal, 14).padding(.vertical, 9).background(p.fill, in: .rect(cornerRadius: 14, style: .continuous)) }
                    if !v.text.str.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(said.marking(found, p)).font(v.shell.bool ? .code(14.5) : .ui(16.5)).lineSpacing(4).lineLimit(v.long.bool && !whole ? 12 : nil).foregroundStyle(p.fg)
                            if v.long.bool { Button(whole ? "Show less" : "Show more") { whole.toggle() }.buttonStyle(.plain).font(.ui(14, .medium)).foregroundStyle(p.fg3) }
                        }.padding(.horizontal, 16).padding(.vertical, 11).background(p.bubble, in: bubble.shape).contentShape(.contextMenuPreview, bubble.shape)
                            .contextMenu {
                                Button("Copy", systemImage: "square.on.square") { UIPasteboard.general.string = v["copy"].string ?? v.text.str }
                                if let n = v.rewind.int { Button("Rewind to before this", systemImage: "arrow.uturn.backward") { Store.shared.act("rewindTo", ["index": n]) } }
                            }
                    }
                    if v.steered.bool { Text("Steering message").font(.ui(13)).foregroundStyle(p.steer) }
                    if let s = v.scheduled.string { Text(s).font(.ui(13)).foregroundStyle(p.fg3) } else if v.scheduled.bool { Text("Scheduled").font(.ui(13)).foregroundStyle(p.fg3) }
                }
            }
        }
    }
}

private struct PromptImages: View {
    var session: String; var v: J
    @State private var thumbs: [UIImage?] = []
    @State private var lost = false
    @Environment(\.p) private var p
    private var ask: [String: Any] { ["session": session, "pos": v.pos.v ?? 0, "key": v["key"].v ?? ""] }
    var body: some View {
        // More than fit are a row that scrolls.
        ViewThatFits(in: .horizontal) { pictures; ScrollView(.horizontal) { pictures }.scrollIndicators(.hidden).defaultScrollAnchor(.trailing) }
            .whenNear {
                guard thumbs.isEmpty else { return }
                do { thumbs = try await Shown.bring("promptThumbs", ask, session: session, key: key("thumbs"), disk: kept("thumbs"), waits: { _ in }).map(\.im); lost = false } catch { lost = !Task.isCancelled }
            }
    }
    private func key(_ what: String) -> String { "\(session)\n\(jsonText(["pos": v.pos.v ?? 0, "key": v["key"].v ?? ""]))\n\(what)" }
    /// They're named by what they are.
    private func kept(_ what: String) -> String? { v["key"].string.map { "prompt\n\($0)\n\(what)" } }
    private func open(_ i: Int) {
        let n = session, a = ask, k = key("whole"), d = kept("whole")
        let whole: Viewer.Whole = { waits in try await Shown.bring("promptImages", a, session: n, key: k, disk: d, waits: waits).map(\.im) }
        Viewer.show((0..<max(v.n.int ?? 1, 1)).map { thumbs.indices.contains($0) ? thumbs[$0] : nil }, at: i, whole: whole)
    }
    private var pictures: some View {
        HStack(spacing: 8) { ForEach(0..<(v.n.int ?? 0), id: \.self) { i in
            ZStack { p.fill; if thumbs.indices.contains(i), let im = thumbs[i] { Image(uiImage: im).resizable().scaledToFill() } else if lost || !thumbs.isEmpty { Lost() } }
                .frame(width: v.n.int == 1 ? 170 : 96, height: v.n.int == 1 ? 170 : 96).clipShape(.rect(cornerRadius: 18, style: .continuous))
                .onTapGesture { open(i) }
                .accessibilityLabel("Image \(i + 1)").accessibilityAddTraits(.isButton)
        } }
    }
}
/// Pictures a tool looked at or took.
struct ToolThumbs: View {
    var session: String; var v: J; var size: CGFloat = 74
    @State private var got: [String: UIImage] = [:]
    @State private var lost: Set<String> = []
    private func open(_ k: String) {
        let n = session
        let whole: Viewer.Whole = { waits in try await Shown.bring("toolImage", ["session": n, "key": k], session: n, key: "\(n)\n\(k)\nwhole", disk: "tool\n\(k)\nwhole", waits: waits).map(\.im) }
        Viewer.show([got[k]], whole: whole)
    }
    @Environment(\.p) private var p
    var body: some View {
        ScrollView(.horizontal) { HStack(spacing: 8) { ForEach(v.keys.strings, id: \.self) { k in
            ZStack { p.fill; if let i = got[k] { Image(uiImage: i).resizable().scaledToFill() } else if lost.contains(k) { Lost() } }.frame(width: size * 1.35, height: size).clipShape(.rect(cornerRadius: 10, style: .continuous))
                .onTapGesture { open(k) }
                .whenNear {
                    guard got[k] == nil else { return }
                    do { got[k] = try await Shown.bring("toolThumb", ["session": session, "key": k], session: session, key: "\(session)\n\(k)", disk: "tool\n\(k)", waits: { _ in }).first?.im; lost.remove(k) } catch { if !Task.isCancelled { lost.insert(k) } }
                }
                .accessibilityLabel(v.name.str).accessibilityAddTraits(.isButton)
        } } }.scrollIndicators(.hidden).scrollClipDisabled()
    }
}

struct RowView: View, Equatable {
    var session: String; var turn: String; var whose = ""; var r: J
    @Environment(\.p) private var p
    @Environment(\.aside) private var aside
    @Environment(\.nav) private var nav
    nonisolated static func == (a: RowView, b: RowView) -> Bool { a.r == b.r && a.session == b.session }
    private var store: Store { .shared }
    @Environment(\.reading) private var reading
    @Environment(\.inSheet) private var inSheet
    private func toggle() { reading(); withAnimation(.smooth(duration: 0.28)) { store.act("toggle", ["session": session, "key": r.id.str, "on": !r.open.bool]) } }
    /// Opened over the conversation, which stays where it is; in a panel already, further into it.
    private func open(_ ids: [String]? = nil) { let ids = ids ?? [r.id.str] + r.also.strings; if inSheet { nav.go(.step(session, ids)) } else { store.sheet("step", ["session": session, "ids": ids]) } }
    /// The work a line stands for: its steps, or the one there is. One already unfolded here folds.
    private func work() {
        if r.open.bool || r.here.bool { return toggle() }
        if !r.step.strings.isEmpty { return open(r.step.strings) }
        var at: [String: Any] = whose.isEmpty ? ["turn": turn] : ["agent": whose]
        if r.k.str == "run" { at["run"] = r.id.str }
        if inSheet { nav.go(.worked(session, jsonText(at))) } else { store.sheet("worked", ["session": session, "at": at]) }
    }

    var body: some View {
        switch r.k.str {
        // Its place may move, but its words never fade from what they were to what they are: two copies, one over the other.
        case "text": Prose(md: r.md).equatable().environment(\.said, whose + r.id.str).transaction { $0.animation = nil }.geometryGroup().contextMenu { said }
        case "run": run
        case "worked": fold(r.label.str)
        case "step": step
        case "part": PartView(session: session, r: r)
        case "agent": agent
        case "live": if let s = r.step.string { Button { open([s]) } label: { LiveRow(r: r).contentShape(.rect) }.buttonStyle(.plain).accessibilityHint("Shows it") } else { LiveRow(r: r) }
        case "changes": ChangesCard(session: session, r: r)
        case "foot": foot
        case "end": Text(r.text.str).font(.ui(14.5)).foregroundStyle(r.how.str == "error" ? p.danger : p.fg3)
        case "rule": rule
        case "info": info
        case "switch":
            VStack(spacing: 3) { HStack(spacing: 8) { AgentMark(agent: r.provider.str, size: 14); Text(r.text.str).foregroundStyle(p.fg2); Text(r.word.str).foregroundStyle(p.fg3) }; if let s = r.sub.string { Text(s).foregroundStyle(p.fg3) } }.font(.ui(14)).frame(maxWidth: .infinity)
        case "peer": PeerView(r: r)
        case "shell":
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) { Text("$ \(r.command.str)").font(.code(14)).foregroundStyle(p.fg).shine(r.running.bool); if r.bad.bool { Text("Exit \(r.exit.str)").font(.ui(13.5)).foregroundStyle(p.danger) } }
                if !r.text.str.isEmpty { CodeWell(lang: "Output", code: r.text.str, plain: true) }
            }
        case "warn", "error": NoticeCard(session: session, r: r, toggle: toggle)
        case "answer": answer
        case "plan": PlanRow(session: session, r: r)
        case "suggest": SuggestCard(session: session, r: r)
        default: EmptyView()
        }
    }

    @ViewBuilder private var said: some View {
        if !turn.isEmpty { Button("Copy reply", systemImage: "square.on.square") { store.act("copyReply", ["session": session, "turn": turn]) } }
        Button("Select text", systemImage: "text.cursor") { store.sheet("select", ["text": plain(r.md)]) }
        if !aside {
            if !turn.isEmpty { Button("Fork from here", icon: "git.fork") { store.fork(session, turn) } }
            Button("Ask in a side chat", systemImage: "bubble.left.and.bubble.right") { nav.go(.aside(session)) }
        }
    }

    private func chevron(_ on: Bool, _ size: CGFloat = 10.5) -> some View { Image(systemName: "chevron.right").font(.system(size: size, weight: .semibold)).rotationEffect(.degrees(on ? 90 : 0)).foregroundStyle(p.fg4).accessibilityHidden(true) }
    private func fold(_ t: String) -> some View {
        Button(action: work) { HStack(spacing: 7) { Text(t).font(.ui(15)).foregroundStyle(p.fg3).contentTransition(.numericText()); chevron(r.open.bool) }.frame(minHeight: 28).contentShape(.rect) }.buttonStyle(.plain).accessibilityHint(r.open.bool ? "Folds the work" : "Shows the work")
    }

    private var run: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(action: work) {
                summary.frame(maxWidth: .infinity, minHeight: 28, alignment: .leading).contentShape(.rect)
            }.buttonStyle(.plain)
            if r.images.exists { ToolThumbs(session: session, v: r.images) }
        }
    }

    /// One line of words, its counts and its mark after the last of them wherever that falls.
    private var summary: some View {
        var t = Text(r.title.str).font(.ui(15)).foregroundStyle(p.fg3)
        func add(_ x: Text) { t = Text("\(t)  \(x)") }
        if let n = r.failed.int { add(Text("\(n)\u{a0}failed").font(.ui(14)).foregroundStyle(p.danger)) }
        if let n = r.denied.int { add(Text("\(n)\u{a0}declined").font(.ui(14)).foregroundStyle(p.warn)) }
        if let n = r.add.int { add(Text("+\(n)").font(.code(12.5, .medium)).foregroundStyle(p.addFg)) }
        if let n = r.del.int { add(Text("−\(n)").font(.code(12.5, .medium)).foregroundStyle(p.delFg)) }
        if let n = r.diag.err.int { add(Text("\(n)\u{a0}error\(n == 1 ? "" : "s")").font(.ui(13)).foregroundStyle(p.danger)) } else if let n = r.diag.warn.int { add(Text("\(n)\u{a0}warning\(n == 1 ? "" : "s")").font(.ui(13)).foregroundStyle(p.warn)) } else if let n = r.diag.fixed.int { add(Text("\(n)\u{a0}fixed").font(.ui(13)).foregroundStyle(p.ok)) }
        add(Text(Image(systemName: r.open.bool ? "chevron.down" : "chevron.right")).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(p.fg4).accessibilityLabel(Text(verbatim: "")))
        return t.lineSpacing(3).multilineTextAlignment(.leading).contentTransition(.opacity).shine(r.live.bool)
    }

    private var step: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { if r.folds.bool { toggle() } else if r.opens.bool { open() } } label: {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Text(r.verb.str).font(r.code.bool ? .code(13.5) : .ui(14.5)).foregroundStyle(r.icon.str == "thought" ? p.fg3 : inSheet ? p.fg : p.fg2).lineLimit(1).truncationMode(.tail).shine(r.live.bool).layoutPriority(r.arg.exists ? 1 : 0)
                    if let a = r.arg.string { Text(a).font(["file", "code", "path"].contains(r.kind.str) || r.kind.str.isEmpty ? .code(13) : .ui(14)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(["file", "code", "path"].contains(r.kind.str) || r.kind.str.isEmpty ? .middle : .tail) }
                    if let n = r.times.int { Text("×\(n)").font(.ui(13)).foregroundStyle(p.fg3) }
                    if inSheet { Spacer(minLength: 0) }
                    if r.add.exists { Counts(add: r.add.int ?? 0, del: r.del.int ?? 0, size: 12.5).fixedSize() }
                    if let m = r.meta.string { Text(m).font(.ui(13)).foregroundStyle(r.tone.str == "err" ? p.danger : r.tone.str == "warn" ? p.warn : p.fg3).lineLimit(1).truncationMode(.tail) }
                    if r.diag.exists { DiagMark(d: r.diag) }
                    if let s = r.since.double { Clock(since: s).font(.ui(13)).foregroundStyle(p.fg3).fixedSize() } else if let t = r.time.string { Text(t).font(.ui(13)).foregroundStyle(p.fg4).fixedSize() }
                    if r.opens.bool { chevron(r.open.bool, 9) }
                    if !inSheet { Spacer(minLength: 0) }
                }.contentShape(.rect)
            }.buttonStyle(.plain)
            if let t = r.tail.string { Text(t).font(.code(12)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.tail) }
            if r.images.exists { ToolThumbs(session: session, v: r.images, size: 58) }
        }.contextMenu { if let t = r.task.string { Button("Stop", systemImage: "stop.fill", role: .destructive) { store.act("stopTasks", ["id": session, "tasks": [t]]) } } }
    }

    /// What you answered, opening to what was asked.
    private var answer: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(action: toggle) {
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    Image(systemName: "checkmark.bubble").font(.system(size: 14)).foregroundStyle(p.fg3).accessibilityHidden(true)
                    Text("\(Text(r.before.str).foregroundStyle(p.fg3)) \(Text(r.said.str).font(.ui(15.5, .medium)).foregroundStyle(p.fg))").font(.ui(15.5)).lineSpacing(3).multilineTextAlignment(.leading)
                    chevron(r.open.bool)
                }.frame(minHeight: 28).contentShape(.rect)
            }.buttonStyle(.plain).accessibilityHint(r.open.bool ? "Hides the question" : "Shows the question")
            if let q = r.q.string { Text(q).font(.ui(15)).lineSpacing(3).foregroundStyle(p.fg2).padding(.leading, 26).transition(.opacity) }
            if r.images.exists { ToolThumbs(session: session, v: r.images).padding(.leading, 26) }
        }
    }

    private var agent: some View {
        Button { nav.go(.agent(session, r.id.str)) } label: {
            HStack(spacing: 11) {
                AgentMark(agent: r.provider.str, size: 17)
                VStack(alignment: .leading, spacing: 2) {
                    Text(r.name.str).font(.ui(15, .medium)).foregroundStyle(p.fg).lineLimit(1).shine(r.since.exists && r.state.str != "waiting")
                    let sub = r.sub.str; if !sub.isEmpty { Rolling(value: sub) { Text(sub).font(.ui(13.5)).foregroundStyle(r.state.str == "failed" ? p.danger : r.state.str == "waiting" ? p.warn : p.fg3).lineLimit(1) } }
                }
                Spacer(minLength: 6)
                if let s = r.since.double { Clock(since: s).font(.ui(13)).foregroundStyle(p.fg3) } else { Text(r.time.str).font(.ui(13)).foregroundStyle(p.fg4) }
                chevron(false, 10)
            }.padding(.horizontal, 14).padding(.vertical, 10).background(p.card, in: .rect(cornerRadius: 14, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(p.cardStroke) }.contentShape(.rect)
        }.buttonStyle(.plain)
    }

    private var foot: some View {
        HStack(spacing: 2) {
            if r.copy.bool { CopyMark { store.act("copyReply", ["session": session, "turn": turn]) } }
            if r.fork.bool { Button { store.fork(session, turn) } label: { Image(icon: "git.fork").font(.system(size: 14)).foregroundStyle(p.fg3).frame(width: 40, height: 36) }.accessibilityLabel("Fork from here") }
            if let t = r.time.string { Text(t).font(.ui(13)).foregroundStyle(p.fg4).padding(.leading, 6) }
        }.buttonStyle(.plain).padding(.leading, -12)
    }

    private var rule: some View {
        HStack(spacing: 12) { Rectangle().fill(p.line).frame(height: 1); Button { if r.opens.bool { open() } } label: { HStack(spacing: 6) { Text(r.label.str).font(.ui(13.5)).foregroundStyle(p.fg3).multilineTextAlignment(.center); if r.opens.bool { chevron(false, 9) } } }.buttonStyle(.plain).allowsHitTesting(r.opens.bool).accessibilityRemoveTraits(r.opens.bool ? [] : .isButton).layoutPriority(1); Rectangle().fill(p.line).frame(height: 1) }
    }

    private var info: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { if r.opens.bool { toggle() } } label: { HStack(alignment: .firstTextBaseline, spacing: 7) { if r.wake.bool { Image(systemName: "bell").font(.system(size: 12)).foregroundStyle(p.fg3) } else if r.mark.exists { Image(systemName: "target").font(.system(size: 12)).foregroundStyle(p.fg3) }; Text(r.text.str).font(.ui(14.5)).foregroundStyle(p.fg3).multilineTextAlignment(.leading); if r.opens.bool { chevron(r.open.bool, 9) } } }.buttonStyle(.plain).allowsHitTesting(r.opens.bool).accessibilityRemoveTraits(r.opens.bool ? [] : .isButton)
            ForEach(Array(r.details.strings.enumerated()), id: \.offset) { _, d in Text(d).font(.ui(14)).foregroundStyle(p.fg3) }
        }
    }
}

struct CopyMark: View {
    var copy: () -> Void
    @State private var did = false
    @Environment(\.p) private var p
    var body: some View { Button { copy(); did = true; Task { try? await Task.sleep(for: .seconds(1.4)); did = false } } label: { Image(systemName: did ? "checkmark" : "square.on.square").font(.system(size: 14)).foregroundStyle(p.fg3).contentTransition(.symbolEffect(.replace)).frame(width: 40, height: 36) }.accessibilityLabel("Copy reply") }
}

/// The words of what the core read as Markdown.
func plain(_ md: J) -> String {
    md.list.map { b in
        switch b.k.str {
        case "p", "h": b.r.list.map(\.t.str).joined()
        case "code": b.text.str
        case "list": b.items.list.enumerated().map { i, it in (b.n.exists ? "\(b.n.int! + i). " : "- ") + plain(it.md) }.joined(separator: "\n")
        case "quote": plain(b.md)
        case "table": ([b.head] + b.rows.list).map { $0.list.map { $0.list.map(\.t.str).joined() }.joined(separator: "\t") }.joined(separator: "\n")
        default: ""
        }
    }.joined(separator: "\n\n")
}

private struct DiagMark: View {
    var d: J; @Environment(\.p) private var p
    var body: some View { HStack(spacing: 5) { if let n = d.err.int { Text("\(n) error\(n == 1 ? "" : "s")").foregroundStyle(p.danger) } else if let n = d.warn.int { Text("\(n) warning\(n == 1 ? "" : "s")").foregroundStyle(p.warn) } else if let n = d.fixed.int { Text("\(n) fixed").foregroundStyle(p.ok) } }.font(.ui(13)).fixedSize() }
}

struct LiveRow: View {
    var r: J
    @Environment(\.p) private var p
    var body: some View {
        HStack(spacing: 10) {
            Rolling(value: r["key"].str + r.label.str) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(r.label.str).font(.ui(15.5)).foregroundStyle(r.kind.str == "wait" ? p.warn : p.fg).lineLimit(1).layoutPriority(1).shine(r.kind.str != "wait")
                    if let d = r.detail.string { Text(d).font(r.mono.bool ? .code(13.5) : .ui(14.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(r.mono.bool ? .middle : .tail) }
                    if let m = r.meta.string, !timed { Text(m).font(.ui(14)).foregroundStyle(p.fg3).lineLimit(1) }
                }
            }
            Spacer(minLength: 0)
            if let s = r.since.double { HStack(spacing: 4) { Clock(since: s); if timed { Text(r.meta.str) } }.font(.ui(14)).monospacedDigit().foregroundStyle(p.fg3).fixedSize() }
        }.frame(height: 24).clipped()
    }
    /// A wait says how long it is, after how long it's been: "3s of 25s".
    private var timed: Bool { r.since.exists && r.meta.str.hasPrefix("of ") }
}

/// What an opened step shows.
struct PartView: View {
    var session: String; var r: J
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    var body: some View {
        switch r.p.str {
        case "out":
            VStack(alignment: .leading, spacing: 6) {
                if let n = r.none.string { Text(n).font(.ui(14)).foregroundStyle(p.fg3) } else { Printed(label: r.label.str, text: r.text.str, tones: r.tones.exists ? r.tones.list.map { $0.int ?? 0 } : nil, bad: r.err.bool) }
                if r.more.bool { Button("Show all of it") { Store.shared.act("whole", ["session": session, "id": r.tool.str]) }.buttonStyle(.plain).font(.ui(14, .medium)).foregroundStyle(p.accentText) }
            }
        case "code": Printed(label: r.label.str == "Command" ? "" : r.label.str, text: r.text.str, lang: r.lang.string)
        case "diff": Card(radius: 12) { DiffLines(lines: r.diff.lines.list, path: r.diff.path.str, size: 12.5) }.onTapGesture { if let f = r.file.path.string { nav.go(.file(session, f, r.file.line.int)) } }
        case "md": VStack(alignment: .leading, spacing: 8) { if let l = r.label.string { Text(l).font(.ui(13)).foregroundStyle(p.fg3) }; Prose(md: r.md, size: 15).equatable().environment(\.said, r.id.str) }
        case "say": VStack(alignment: .leading, spacing: 4) { if let l = r.label.string { Text(l).font(.ui(13)).foregroundStyle(p.fg3) }; Text(r.text.str).font(.ui(15)).lineSpacing(4).foregroundStyle(p.fg2).textSelection(.enabled) }
        case "note": Text(r.text.str).font(.ui(14)).foregroundStyle(p.fg3)
        case "todos": Todos(list: r.todos.list)
        case "diag": VStack(alignment: .leading, spacing: 7) { ForEach(Array(r.items.list.enumerated()), id: \.offset) { _, i in Button { nav.go(.file(session, i.path.str, i.line.int)) } label: { VStack(alignment: .leading, spacing: 2) { HStack(spacing: 7) { Image(systemName: i.sev.str == "error" ? "xmark.circle.fill" : "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(i.sev.str == "error" ? p.danger : p.warn); Text(i.at.str).font(.code(12.5)).foregroundStyle(p.accentText) }; Text(i.text.str).font(.ui(14)).foregroundStyle(p.fg2).multilineTextAlignment(.leading) } }.buttonStyle(.plain) }; if let n = r.more.int { Text("\(n) more").font(.ui(14)).foregroundStyle(p.fg3) } }
        case "images": ToolThumbs(session: session, v: r, size: 96)
        default: EmptyView()
        }
    }
}

struct Todos: View {
    var list: [J]
    @Environment(\.p) private var p
    var body: some View {
        VStack(alignment: .leading, spacing: 9) { ForEach(Array(list.enumerated()), id: \.offset) { _, t in
            let s = t.s.str
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: s == "completed" ? "checkmark.circle.fill" : s == "in_progress" ? "circle.dotted.circle" : "circle").font(.system(size: 14)).foregroundStyle(s == "completed" ? p.ok : s == "in_progress" ? p.working : p.fg4)
                Text(t.text.str).font(.ui(15)).foregroundStyle(s == "completed" ? p.fg3 : p.fg).fixedSize(horizontal: false, vertical: true)
            }
        } }
    }
}

struct PeerView: View {
    var r: J
    @State private var whole = false
    @Environment(\.p) private var p
    var body: some View {
        Card { VStack(alignment: .leading, spacing: 10) {
            Button { Store.shared.perform(r["do"], in: Store.shared.nav) } label: { HStack(spacing: 7) { Image(systemName: "arrow.turn.down.right").font(.system(size: 12)); Text("From \(r.title.str)").lineLimit(1); if let o = r.on.string { Text(o).foregroundStyle(p.fg4) } }.font(.ui(14)).foregroundStyle(p.fg3) }.buttonStyle(.plain)
            Prose(md: r.md, size: 15.5).equatable().environment(\.said, r.id.str).frame(maxHeight: r.long.bool && !whole ? 200 : nil, alignment: .top).clipped()
            if r.long.bool { Button(whole ? "Show less" : "Show more") { withAnimation { whole.toggle() } }.buttonStyle(.plain).font(.ui(14, .medium)).foregroundStyle(p.fg2) }
        }.padding(15) }
    }
}

/// Something that went wrong, or that the CLI warns of.
struct NoticeCard: View {
    var session: String; var r: J; var toggle: () -> Void
    @Environment(\.p) private var p
    private var store: Store { .shared }
    var body: some View {
        let bad = r.k.str == "error"
        Card(edge: bad ? p.danger.opacity(0.35) : p.warnLine, radius: 16) { VStack(alignment: .leading, spacing: 10) {
            Button { if r.opens.bool { toggle() } } label: { HStack(alignment: .firstTextBaseline, spacing: 9) { Image(systemName: bad ? "exclamationmark.circle" : "exclamationmark.triangle").font(.system(size: 14, weight: .medium)).foregroundStyle(bad ? p.danger : p.warn); Text(r.title.str).font(.ui(15.5, .medium)).foregroundStyle(p.fg).multilineTextAlignment(.leading); Spacer(minLength: 0); if r.opens.bool { Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(p.fg4).rotationEffect(.degrees(r.open.bool ? 90 : 0)) } } }.buttonStyle(.plain)
            if let t = r.text.string { Text(t).font(r.mono.bool ? .code(13) : .ui(15)).foregroundStyle(p.fg2).textSelection(.enabled) }
            ForEach(Array(r.details.strings.enumerated()), id: \.offset) { _, d in Text(d).font(.ui(14)).foregroundStyle(p.fg3) }
            if let l = r.link.string { Button("Open page") { store.act("open", ["url": l]) }.buttonStyle(.plain).font(.ui(15, .medium)).foregroundStyle(p.accentText) }
            if let n = r.note.string { Text(n).font(.ui(14.5)).foregroundStyle(p.fg3) }
            if r.resume.exists || r.canResume.bool || r.accounts.exists || r.copy.exists {
                VStack(alignment: .leading, spacing: 8) {
                    if let a = r.accounts.string { OtherAccounts(session: session, provider: a, now: r.account.str) }
                    if r.canResume.bool { Button("Continue after the limit resets") { store.act("resumeAfterLimit", ["id": session]) }.disabled(r.scheduling.bool).buttonStyle(Press(kind: .quiet, height: 42)) }
                    if let s = r.resume.string { Button("Don't continue") { store.act("schedule", ["id": session, "schedule": s, "do": "delete"]) }.disabled(r.scheduling.bool).buttonStyle(Press(kind: .quiet, height: 42)) }
                    if let c = r.copy.string { Button("Copy error") { store.act("copy", ["text": c, "said": "Copied error"]) }.buttonStyle(.plain).font(.ui(14, .medium)).foregroundStyle(p.fg3) }
                }
            }
        }.padding(15) }
    }
}
/// At a limit: the same CLI's other accounts.
private struct OtherAccounts: View {
    var session: String, provider: String, now: String
    var body: some View {
        Watch(name: "models", params: ["id": session]) { v in
            let g = v.groups.list.first { $0.provider.str == provider } ?? J()
            VStack(spacing: 8) { ForEach(g.accounts.list.filter { $0.id.str != now }, id: \.id.str) { a in Button("Use \(a.name.str) account") { Store.shared.act("account", ["provider": provider, "account": a.id.str, "id": session]) }.buttonStyle(Press(kind: .ink, height: 42)) } }
        }
    }
}

struct PlanRow: View {
    var session: String; var r: J
    @Environment(\.p) private var p
    private func open(_ kind: String) { Store.shared.sheet("plan", ["id": session, "plan": r.id.str, "kind": kind]) }
    var body: some View {
        Card { VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) { Text("Plan").font(.ui(13.5)).foregroundStyle(p.fg3); if let s = r.state.string { Text(s).font(.ui(13.5)).foregroundStyle(r.tone.str == "ok" || r.tone.str == "good" ? p.ok : r.tone.str == "warn" ? p.warn : p.fg3) }; Spacer()
                Menu { Button("Implement in a new worktree…", icon: "git.branch") { open("worktree") }; Button("Save plan…", systemImage: "square.and.arrow.down") { open("save") } } label: { Image(systemName: "ellipsis").font(.system(size: 14, weight: .semibold)).foregroundStyle(p.fg3).frame(width: 36, height: 24) }.accessibilityLabel("Plan actions") }
            Text(r.title.str).font(.ui(18, .semibold)).foregroundStyle(p.fg)
            Prose(md: r.md, size: 15).equatable().frame(maxHeight: 150, alignment: .top).clipped().mask { LinearGradient(stops: [.init(color: .black, location: 0.6), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom) }.allowsHitTesting(false)
            Button("Read the plan") { open("view") }.buttonStyle(Press(kind: .quiet, height: 42))
            ForEach(Array(r.links.list.enumerated()), id: \.offset) { _, l in Button { Store.shared.show(l.session.str) } label: { HStack(spacing: 7) { Image(icon: "git.branch").accessibilityHidden(true).font(.system(size: 12)); Text(l.branch.str).font(.code(13)) }.foregroundStyle(p.accentText) }.buttonStyle(.plain) }
        }.padding(16) }
    }
}

/// A task the agent offers for a session of its own.
struct SuggestCard: View {
    var session: String; var r: J
    @Environment(\.p) private var p
    private var store: Store { .shared }
    private var at: [String: Any] { ["id": session, "task": r.id.str] }
    private func edit(_ patch: [String: Any]) { store.act("suggest.edit", at.merging(["patch": patch]) { a, _ in a }) }
    var body: some View {
        if r.state.str != "pending" {
            HStack(spacing: 10) { Image(systemName: r.bad.bool ? "exclamationmark.triangle" : r.state.str == "started" ? "checkmark" : "minus").font(.system(size: 12, weight: .semibold)).foregroundStyle(r.bad.bool ? p.warn : p.fg3); Text(r.text.str).font(.ui(15)).foregroundStyle(p.fg3).lineLimit(2); Spacer(minLength: 0)
                Button(r.state.str == "started" ? "Open" : "Undo") { store.act(r.state.str == "started" ? "suggest.open" : "suggest.restore", at) }.buttonStyle(.plain).font(.ui(15, .medium)).foregroundStyle(p.accentText) }
        } else {
            Card { VStack(alignment: .leading, spacing: 12) {
                HStack { Text("Suggested task").font(.ui(13.5)).foregroundStyle(p.fg3); Spacer(); Button { store.act("suggest.dismiss", at) } label: { Image(systemName: "xmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.fg3).frame(width: 36, height: 24, alignment: .trailing) }.buttonStyle(.plain).accessibilityLabel("Dismiss") }
                Button { store.sheet("suggestion", ["session": session, "task": r.id.str]) } label: { VStack(alignment: .leading, spacing: 6) { Text(r.title.str).font(.ui(17, .semibold)).foregroundStyle(p.fg).multilineTextAlignment(.leading); Text(r.why.string ?? r.prompt.str).font(.ui(15)).lineSpacing(3).foregroundStyle(p.fg2).lineLimit(4).multilineTextAlignment(.leading) }.frame(maxWidth: .infinity, alignment: .leading) }.buttonStyle(.plain)
                HStack(spacing: 8) { AgentMark(agent: r.provider.str, size: 14); Text([r.model.string, r.box.string, r.folder.string].compactMap { $0 }.joined(separator: " · ")).lineLimit(1).truncationMode(.tail) }.font(.ui(14)).foregroundStyle(p.fg3)
                if let m = r.message.string ?? (r.starting.bool ? nil : r.blocked.string) { Text(m).font(.ui(14)).foregroundStyle(r.message.exists ? p.danger : p.fg3) }
                Button { store.act("suggest.start", at) } label: { Text(r.starting.bool ? "Starting" : r.retry.bool ? "Try again" : "Start").shine(r.starting.bool) }.buttonStyle(Press(kind: .ink, height: 46)).disabled(r.starting.bool || r.blocked.exists)
            }.padding(16) }
        }
    }
}

/// The files a turn changed, or each place it worked in.
struct ChangesCard: View {
    var session: String; var r: J
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var all = false
    private func review(_ v: J, _ more: [String: Any] = [:]) {
        Store.shared.act("changes.open", (v.v as? [String: Any] ?? [:]).merging(more.merging(["id": session]) { a, _ in a }) { _, b in b }); nav.go(.changes(session))
    }
    var body: some View {
        let files = r.files.list, cap = r.shown.int ?? 5, shown = all || files.count <= cap + 1 ? files : Array(files.prefix(cap))
        Card { VStack(spacing: 0) {
            Button { if r.review.exists { review(r.review) } } label: {
                HStack(spacing: 9) { VStack(alignment: .leading, spacing: 2) { Text(r.title.str).font(.ui(16, .semibold)).foregroundStyle(p.fg); if let b = r.branch.string ?? r.sub.string { Text(b).font(.ui(13.5)).foregroundStyle(p.fg3) } }; if r.add.exists { Counts(add: r.add.int ?? 0, del: r.del.int ?? 0, size: 13.5) }; Spacer(minLength: 4); if r.review.exists { Text("Review").font(.ui(15, .medium)).foregroundStyle(p.accentText) } }.padding(.horizontal, 16).frame(minHeight: 50).contentShape(.rect)
            }
            if !files.isEmpty || r.places.exists { Rectangle().fill(p.line).frame(height: 1) }
            VStack(spacing: 0) {
                ForEach(shown, id: \.path.str) { f in
                    Button { if r.review.exists { review(r.review, ["path": f.path.str].merging(f.token.string.map { ["token": $0] } ?? [:]) { a, _ in a }) } else { nav.go(.file(session, f.path.str, f.line.int)) } } label: { FileName(f: f).padding(.horizontal, 16).frame(minHeight: 42).contentShape(.rect) }
                }
                if shown.count < files.count { Button { withAnimation(.smooth) { all = true } } label: { Text("\(files.count - shown.count) more").font(.ui(14.5)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).frame(height: 40).contentShape(.rect) } }
                if let n = r.more.int { Text("\(n) more").font(.ui(14.5)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).frame(height: 40) }
                ForEach(Array(r.places.list.enumerated()), id: \.offset) { _, x in
                    Button { if x.review.exists { review(x.review) } } label: { HStack(spacing: 9) { VStack(alignment: .leading, spacing: 2) { Text(x.name.str).font(.ui(15.5, .medium)).foregroundStyle(p.fg); Text([x.sub.string, x.files.string].compactMap { $0 }.joined(separator: " · ")).font(.ui(13.5)).foregroundStyle(p.fg3).lineLimit(1) }; Spacer(minLength: 4); if x.add.exists { Counts(add: x.add.int ?? 0, del: x.del.int ?? 0) } }.padding(.horizontal, 16).padding(.vertical, 9).contentShape(.rect) }
                }
            }.padding(.vertical, files.isEmpty && !r.places.exists ? 0 : 4)
            ForEach(Array(r.notes.strings.enumerated()), id: \.offset) { _, n in Text(n).font(.ui(13.5)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.bottom, 11) }
        } }.buttonStyle(.plain)
    }
}

struct FileName: View {
    var f: J; @Environment(\.p) private var p
    var body: some View { HStack(spacing: 8) { (Text(f.dir.str).foregroundStyle(p.fg3) + Text(f.name.str).foregroundStyle(p.fg)).font(.code(13.5)).lineLimit(1).truncationMode(.head); if let t = f.tag.string { Text(t).font(.ui(12.5)).foregroundStyle(t == "deleted" ? p.danger : p.fg3).fixedSize() }; if let s = f.since.string { Text(s).font(.ui(12.5)).foregroundStyle(p.warn).fixedSize() }; Spacer(minLength: 6); Counts(add: f.add.int ?? 0, del: f.del.int ?? 0) } }
}

/// Lines of a change: `[kind, old, new, text]`, as the core gives them.
struct DiffLines: View {
    var lines: [J], path: String; var size: CGFloat = 12.5; var from = 0
    var tap: ((Int) -> Void)?
    var picked: ClosedRange<Int>?
    var under: ((Int, J) -> AnyView?)?
    @Environment(\.p) private var p
    private func text(_ l: J) -> String { l[3].str.replacingOccurrences(of: "\t", with: "  ") }
    /// One side of it, for its colours, and where each line is there.
    private func side(_ off: String) -> (code: String, at: [Int]) {
        var code: [String] = [], at: [Int] = []
        for l in lines { let k = l[0].str; at.append(code.count); if k != off { code.append(k == "@" ? "" : text(l)) } }
        return (code.joined(separator: "\n"), at)
    }
    var body: some View {
        let now = side("-"), was = lines.contains { $0[0].str == "-" } ? side("+") : ("", [])
        Coloured(code: now.code, lang: path) { new in Coloured(code: was.0, lang: was.0.isEmpty ? "" : path) { old in rows { i, k in
            let (r, at) = k == "-" ? (old, was.1) : (new, now.at)
            return r.flatMap { x in at.indices.contains(i) && x.indices.contains(at[i]) ? x[at[i]] : nil }
        } } }
    }
    private func rows(_ runs: @escaping (Int, String) -> [Int]?) -> some View {
        LazyVStack(spacing: 0) { ForEach(Array(lines.enumerated()), id: \.offset) { i, l in
            let k = l[0].str
            if k == "@" { Rectangle().fill(p.line).frame(height: 1).padding(.vertical, 6) } else {
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text("\((k == "-" ? l[1] : l[2]).int ?? 0)").font(.code(size - 1.5)).foregroundStyle(k == "+" ? p.addFg.opacity(0.75) : k == "-" ? p.delFg.opacity(0.75) : p.fg4).lineLimit(1).minimumScaleFactor(0.6).frame(width: size * 2.7, alignment: .trailing).padding(.trailing, 9)
                    Text(paint(text(l), runs(i, k), p, size)).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, size * 0.22).padding(.trailing, 10)
                .background { Rectangle().fill(picked?.contains(from + i) == true ? p.accentSoft : k == "+" ? p.addBg : k == "-" ? p.delBg : .clear).padding(.vertical, -0.34) }
                .overlay(alignment: .leading) { if k != " " { Rectangle().fill(k == "+" ? p.addFg : p.delFg).frame(width: 2.5).padding(.vertical, -0.34) } }
                .contentShape(.rect).onTapGesture { tap?(from + i) }.allowsHitTesting(tap != nil)
                .accessibilityElement(children: .combine).accessibilityLabel("\(k == "+" ? "Added" : k == "-" ? "Removed" : "Line") \((k == "-" ? l[1] : l[2]).int ?? 0): \(l[3].str)")
                if let v = under?(from + i, l) { v }
            }
        } }.background(p.well)
    }
}
