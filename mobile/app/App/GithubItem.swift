import SwiftUI

/// A pull request or an issue: what it is, whether it can merge, what was said of it.
struct GithubItem: View {
    let at: J
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var tab = "talk"
    /// The file a thread was followed to.
    @State private var file: String?
    /// The keyboard is up: the room is for what's written.
    @State private var typing = false
    @State private var tight = false
    var body: some View {
        Watch(name: "gh-item", params: at.v as? [String: Any] ?? [:]) { v in
            let me = v.at.v as? [String: Any] ?? at.v as? [String: Any] ?? [:], pull = v.at.kind.string.map { $0 == "pr" } ?? (at.kind.str == "pr"), n = at.number.int ?? 0
            Group {
                switch tab {
                case "files": GithubFiles(at: me, item: v, to: $file)
                case "checks": GithubChecks(at: me)
                case "guide": GithubGuide(at: me)
                default: talk(v, me, pull)
                }
            }
            .safeAreaBar(edge: .top) { if pull, v.title.exists, !tight { tabs(v).padding(.horizontal, 16).padding(.top, 2).padding(.bottom, 8).background { TopFade() } } }
            .safeAreaBar(edge: .bottom) { VStack(spacing: 10) { ToastView(); if !typing { foot(v, me, pull) } }.frame(maxWidth: .infinity).padding(.horizontal, 16).padding(.bottom, 4).background { if !typing { Fade() } } }
            .background { Floor() }
            .toolbar {
                ToolbarItem(placement: .principal) { Text("#\(String(n))").font(.ui(17, .semibold)).foregroundStyle(p.fg).monospacedDigit() }
                if v.loaded.bool { ToolbarItemGroup(placement: .topBarTrailing) { if v.jobs.exists { jobs(v, me) }; more(v, me, pull) } }
            }
            .onChange(of: v.elsewhere.string, initial: true) { _, u in if let u, let u = URL(string: u) { nav.back(); store.open(u) } }
            .environment(\.openURL, OpenURLAction { u in
                let repo = v.repo.str
                Task { let r = await store.run("gh.link", ["url": u.absoluteString, "repo": repo]); if let n = r.number.int { var q: [String: Any] = ["on": me["on"] ?? "", "cwd": me["cwd"] ?? "", "kind": r.kind.str, "number": n]; if r.either.bool { q["either"] = true }; nav.item(q) } else { store.act("open", ["url": u.absoluteString]) } }
                return .handled
            })
        }.navigationBarTitleDisplayMode(.inline).roomToType($tight)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in typing = true }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in typing = false }
    }

    private func tabs(_ v: J) -> some View {
        Picker("", selection: $tab) { Text("Overview").tag("talk"); Text("Files \(v.files.int ?? 0)").tag("files"); Text("Checks").tag("checks"); Text("Guide").tag("guide") }.pickerStyle(.segmented).labelsHidden()
    }
    private func jobs(_ v: J, _ me: [String: Any]) -> some View {
        Menu {
            Button("Work on this", systemImage: "play") { work("work", me) }
            Section { Button("Fix failing checks") { work("checks", me) }.disabled(!v.jobs.checks.bool); Button("Address comments") { work("comments", me) }.disabled(!v.jobs.comments.bool); Button("Resolve conflicts") { work("conflicts", me) }.disabled(!v.jobs.conflicts.bool) }
        } label: { Image(systemName: "play").shine(v.busy.str == "work") }.disabled(v.busy.str == "work").accessibilityLabel("Work on this")
    }
    private func work(_ j: String, _ me: [String: Any]) { var q = me; q["job"] = j; store.perform(J(["gh.work", q]), in: nav) }
    private func more(_ v: J, _ me: [String: Any], _ pull: Bool) -> some View {
        Menu {
            if let u = v.url.string { Button("Open on GitHub", systemImage: "arrow.up.right") { store.act("open", ["url": u]) }; Button("Copy link", systemImage: "link") { store.act("copy", ["text": u, "said": "Link copied"]) } }
            if v.edits.bool { Section { Button(pull ? "Edit title and base…" : "Edit title…", systemImage: "pencil") { store.sheet("gh-edit", me) }; Button("Edit description…", systemImage: "text.alignleft") { write("about", v.about.id.str, me) } } }
            if v.end.str == "issue" { Section("Close") { Button("Done", systemImage: "checkmark.circle") { state(me, false) }; Button("Not planned", systemImage: "slash.circle") { state(me, false, true) } } }
            else { Section {
                if v.drafts.bool { Button("Turn into a draft", icon: "git.draft") { store.act("gh.draft", me) } }
                if v.end.str == "close" { Button("Close pull request", systemImage: "xmark.circle", role: .destructive) { state(me, false) } }
                if v.end.str == "reopen" { Button("Reopen", systemImage: "arrow.uturn.backward") { state(me, true) } }
            } }
        } label: { Image(systemName: "ellipsis") }.accessibilityLabel("More")
    }
    private func state(_ me: [String: Any], _ open: Bool, _ dropped: Bool = false) { var q = me; q["open"] = open; q["dropped"] = dropped; store.act("gh.state", q) }
    private func write(_ what: String, _ id: String?, _ me: [String: Any], _ review: Bool = false) { var q = me; q["what"] = what; q["id"] = id; q["review"] = review; store.sheet("gh-write", q) }

    @ViewBuilder private func foot(_ v: J, _ me: [String: Any], _ pull: Bool) -> some View {
        if v.loaded.bool {
            if tab == "talk" {
                HStack(spacing: 10) {
                    Button { write("comment", nil, me) } label: { HStack { Text("Add a comment").font(.ui(16.5)).foregroundStyle(p.fg2).lineLimit(1); Spacer(minLength: 0) }.padding(.leading, 20).frame(height: 50).contentShape(.capsule) }.buttonStyle(.plain).pane()
                    if v.review.exists { reviewing(v, me) } else if !pull { Button { store.perform(J(["gh.start", me]), in: nav) } label: { Text("Start a session").shine(v.busy.str == "work") }.buttonStyle(Press(kind: v.state.str == "open" ? .ink : .quiet, height: 50, wide: false)).disabled(v.busy.str == "work") }
                }
            } else if tab == "files" || tab == "guide", v.review.exists { reviewing(v, me, wide: true) }
        }
    }
    private func reviewing(_ v: J, _ me: [String: Any], wide: Bool = false) -> some View {
        let n = v.review.n.int ?? 0
        return Button { store.sheet("gh-review", me) } label: { Text(n > 0 ? "Finish review · \(n)" : "Review").contentTransition(.numericText()) }.buttonStyle(Press(kind: tab == "guide" && n == 0 ? .quiet : .ink, height: 50, wide: wide))
    }

    private func talk(_ v: J, _ me: [String: Any], _ pull: Bool) -> some View {
        let on = me["on"] as? String ?? ""
        let last = v.rows.list.last ?? J()
        return ScrollViewReader { to in ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                if let o = v.old.string { Old(text: o) { store.act("gh.again", me) } }
                if v.title.exists { Hero(v: v, pull: pull, on: on) { tab = "files" } }
                if v.trouble.exists { Trouble(t: v.trouble, at: me) { store.act("gh.again", me) } }
                if v.loaded.bool {
                    if v.merge.exists, v.state.str != "closed" { MergeCard(m: v.merge, at: me, busy: v.busy.str, mine: v.mine.bool, tab: { tab = $0 }, job: { work($0, me) }) }
                    facts(v, me, pull, on)
                    Said(s: v.about, at: me, about: true, edits: v.edits.bool, whole: false)
                    if let e = v.earlier.string { HStack(spacing: 5) { Text("\(e)."); Button("See on GitHub") { store.act("open", ["url": v.url.str]) }.foregroundStyle(p.accentText).buttonStyle(.plain) }.font(.ui(14.5)).foregroundStyle(p.fg3) }
                    ForEach(v.rows.list, id: \.id.str) { r in Happened(r: r, at: me) { file = $0; tab = "files" } }
                } else if !v.trouble.exists { Late { Waiting() }.frame(maxWidth: .infinity).padding(.top, v.title.exists ? 30 : 120) }
            }.padding(.horizontal, 18).padding(.top, 8).padding(.bottom, 30)
        }.scrollEdgeEffectStyle(.soft, for: .all).refreshable { await store.run("gh.again", me) }
        // Just said: it goes to the end of the page, which may be far below.
        .onChange(of: last.id.string) { was, now in if was != nil, let now, last.said.who.login.str == v.me.login.str, let at = last.said.at.date, at.timeIntervalSinceNow > -60 { withAnimation(.smooth) { to.scrollTo(now, anchor: .bottom) } } } }
    }

    /// Who reviews it, who has it, its labels, what it's stacked with and what it closes.
    @ViewBuilder private func facts(_ v: J, _ me: [String: Any], _ pull: Bool, _ on: String) -> some View {
        let asks = v.asks.bool, triage = v.triage.bool
        VStack(alignment: .leading, spacing: 0) {
            if pull { fact("Reviewers", asks ? "reviewers" : nil, me) { if v.reviewers.list.isEmpty { none("No one yet") } else { HStack(spacing: 10) { ForEach(v.reviewers.list.prefix(4), id: \.who.login.str) { r in HStack(spacing: 5) { Face(who: r.who, on: on, size: 20); if v.reviewers.list.count == 1 { Text(r.who.login.str).lineLimit(1) }; Image(systemName: r.state.str == "approved" ? "checkmark.circle.fill" : r.state.str == "changes" ? "xmark.circle.fill" : r.state.str == "commented" ? "bubble.fill" : r.state.str == "dismissed" ? "slash.circle" : "clock").font(.system(size: 13)).foregroundStyle(r.state.str == "approved" ? p.ok : r.state.str == "changes" ? p.danger : p.fg3) }.accessibilityElement(children: .ignore).accessibilityLabel("\(r.who.login.str), \(r.word.str)") } } } } }
            if triage || !v.people.list.isEmpty { fact("Assignees", triage ? "people" : nil, me) { if v.people.list.isEmpty { none("No one") } else { HStack(spacing: 6) { ForEach(v.people.list.prefix(5), id: \.login.str) { Face(who: $0, on: on, size: 20) }; if v.people.list.count == 1 { Text(v.people[0].login.str).lineLimit(1) } }.accessibilityElement(children: .ignore).accessibilityLabel(v.people.list.map(\.login.str).joined(separator: ", ")) } } }
            if triage || !v.labels.list.isEmpty { fact("Labels", triage ? "labels" : nil, me) { if v.labels.list.isEmpty { none("None") } else { Flow { ForEach(v.labels.list, id: \.name.str) { Chip(l: $0) } } } } }
            if v.stack.exists { VStack(alignment: .leading, spacing: 0) {
                Text("Stack").font(.ui(15)).foregroundStyle(p.fg3).padding(.top, 13).padding(.bottom, 4)
                ForEach(v.stack.rows.list, id: \.n.int) { s in Button { if !s.here.bool { item(s.n.int ?? 0, "pr", me) } } label: { HStack(spacing: 10) { Image(icon: stateIcon(s.state.str, pull: true)).accessibilityHidden(true).font(.system(size: 13)).foregroundStyle(p.state(s.state.str)).frame(width: 20); Text(s.title.str).font(.ui(15.5, s.here.bool ? .semibold : .regular)).foregroundStyle(p.fg).lineLimit(1); Spacer(minLength: 6); Text("#\(String(s.n.int ?? 0))").font(.ui(14)).foregroundStyle(p.fg3); if s.checks.exists { CheckRing(counts: s.checks, size: 15) } }.frame(height: 40).contentShape(.rect) }.buttonStyle(.plain).accessibilityValue(s.state.str).background(alignment: .leading) { Rectangle().fill(p.lineStrong).frame(width: 1.5, height: 14).offset(x: 9.25, y: 20) } }
                HStack(spacing: 10) { Circle().fill(p.lineStrong).frame(width: 7, height: 7).frame(width: 20); Text(v.stack.base.str).font(.code(13.5)).foregroundStyle(p.fg3) }.frame(height: 34)
            }.frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 6); line }
            if !v.links.list.isEmpty { VStack(alignment: .leading, spacing: 0) {
                Text(pull ? "Closes" : "Pull requests").font(.ui(15)).foregroundStyle(p.fg3).padding(.top, 13).padding(.bottom, 4)
                ForEach(Array(v.links.list.enumerated()), id: \.offset) { _, l in Button { item(l.n.int ?? 0, l.kind.str, me) } label: { HStack(spacing: 10) { Image(icon: stateIcon(l.state.str, pull: l.kind.str == "pr")).accessibilityHidden(true).font(.system(size: 13)).foregroundStyle(p.state(l.state.str)).frame(width: 20); Text(l.title.str).font(.ui(15.5)).foregroundStyle(p.fg).lineLimit(1); Spacer(minLength: 6); Text("\(l.repo.str)#\(String(l.n.int ?? 0))").font(.ui(14)).foregroundStyle(p.fg3) }.frame(height: 40).contentShape(.rect) }.buttonStyle(.plain).disabled(l.repo.exists).accessibilityValue(pull ? l.state.str : "") }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 6); line }
        }
    }
    private func item(_ n: Int, _ kind: String, _ me: [String: Any]) { nav.item(["on": me["on"] ?? "", "cwd": me["cwd"] ?? "", "kind": kind, "number": n]) }
    private var line: some View { Rectangle().fill(p.line).frame(height: 1) }
    private func none(_ t: String) -> some View { Text(t).foregroundStyle(p.fg3) }
    @ViewBuilder private func fact<C: View>(_ t: String, _ pick: String?, _ me: [String: Any], @ViewBuilder _ c: () -> C) -> some View {
        let row = HStack(spacing: 12) { Text(t).foregroundStyle(p.fg3).frame(width: 84, alignment: .leading); c().foregroundStyle(p.fg); Spacer(minLength: 0); if pick != nil { Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg4) } }.font(.ui(15.5)).padding(.vertical, 10).frame(minHeight: 46).contentShape(.rect)
        if let pick { Button { var q = me; q["what"] = pick; store.sheet("gh-pick", q) } label: { row }.buttonStyle(.plain) } else { row }
        line
    }
}

private struct Hero: View {
    var v: J; var pull: Bool; var on: String; var files: () -> Void
    @Environment(\.p) private var p
    var body: some View {
        let c = p.state(v.state.str)
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                HStack(spacing: 5) { Image(icon: stateIcon(v.state.str, pull: pull)).accessibilityHidden(true).font(.system(size: 12, weight: .semibold)); Text(v.stateWord.str).font(.ui(14, .medium)) }.shine(v.busy.str == "state").foregroundStyle(c).padding(.horizontal, 10).frame(height: 27).background(c.opacity(0.14), in: .capsule)
                Face(who: v.who, on: on, size: 20); Text(v.who.login.str).foregroundStyle(p.fg2).lineLimit(1); Text(v.updated.date.map { "· \(ago($0))" } ?? "").fixedSize()
            }.font(.ui(14.5)).foregroundStyle(p.fg3)
            Text(v.title.str).font(.ui(22, .semibold)).tracking(-0.4).foregroundStyle(p.fg).fixedSize(horizontal: false, vertical: true).textSelection(.enabled).accessibilityAddTraits(.isHeader)
            if pull { HStack(spacing: 7) {
                Text(v.head.str).lineLimit(1).truncationMode(.middle); Image(systemName: "arrow.right").font(.system(size: 10, weight: .semibold)); Text(v.base.str).lineLimit(1).truncationMode(.middle).layoutPriority(1)
                Spacer(minLength: 6)
                Button(action: files) { Counts(add: v.add.int ?? 0, del: v.del.int ?? 0, size: 13).fixedSize().padding(8).contentShape(.rect).padding(-8) }.buttonStyle(.plain).accessibilityHint("See the files")
            }.font(.code(13)).foregroundStyle(p.fg3) }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Whether it can merge, what's in the way with what to do about each, and merges it.
private struct MergeCard: View {
    var m: J, at: [String: Any], busy: String, mine: Bool; var tab: (String) -> Void, job: (String) -> Void
    @Environment(\.p) private var p
    /// What was pressed, as it stood then: a merge can't be taken back.
    @State private var asking: J?
    private var store: Store { .shared }
    private func act(_ n: String, _ ask: J) { var q = at; q["ask"] = ask.v; store.act(n, q) }
    private var tone: Color { switch m.tone.str { case "merged": p.merged; case "closed", "stopped": p.danger; case "ready": p.ok; case "draft": p.fg3; default: p.warn } }
    var body: some View {
        Card(radius: 20) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 9) { Image(icon: "git.merge").accessibilityHidden(true).font(.system(size: 15, weight: .semibold)).foregroundStyle(tone); Text(m.title.str).font(.ui(17, .semibold)).foregroundStyle(p.fg).contentTransition(.opacity); Spacer(minLength: 6); if let d = m.ended.at.date { Text([m.ended.by.string, ago(d)].compactMap { $0 }.joined(separator: " · ")).font(.ui(14)).foregroundStyle(p.fg3).lineLimit(1) } }.padding(.bottom, m.lines.list.isEmpty ? 0 : 6)
                ForEach(Array(m.lines.list.enumerated()), id: \.offset) { _, l in row(l) }
                if m.ready.bool { Button { store.act("gh.ready", at) } label: { Text("Ready for review").shine(busy == "ready") }.buttonStyle(Press(kind: .quiet, height: 46)).disabled(!busy.isEmpty).padding(.top, 12) }
                if m.auto.exists { HStack { Text(m.auto.text.str).font(.ui(15)).foregroundStyle(p.fg3); Spacer(minLength: 8); Button { act("gh.auto", m.auto["do"]) } label: { Text("Turn off").shine(busy == "auto") }.buttonStyle(Press(kind: .quiet, height: 38, wide: false)).disabled(!busy.isEmpty) }.padding(.top, 12) }
                if m.go.exists { go(m.go) }
            }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
        }
        .alert(asking?.text.str ?? "", isPresented: .init(get: { asking != nil }, set: { if !$0 { asking = nil } })) { let a = asking ?? J(); Button("Cancel", role: .cancel) {}; Button(a.yes.str) { act("gh.merge", a["do"]) } }
    }
    private func row(_ l: J) -> some View {
        let k = l.k.str
        return HStack(spacing: 11) {
            Group { if k == "checks" { CheckRing(counts: l.counts, size: 17).accessibilityHidden(true) } else { Image(systemName: k == "good" ? "checkmark.circle" : k == "bad" ? "xmark.circle" : k == "warn" ? "exclamationmark.triangle" : k == "threads" ? "bubble" : k == "none" ? "circle.dashed" : "clock").font(.system(size: 15)).foregroundStyle(k == "good" ? p.ok : k == "bad" ? p.danger : k == "warn" ? p.warn : p.fg3) } }.frame(width: 20)
            Button { tab(k == "checks" ? "checks" : "files") } label: { Text(l.text.str.ticks).font(.ui(15.5)).foregroundStyle(k == "none" ? p.fg3 : p.fg2).multilineTextAlignment(.leading).frame(maxWidth: .infinity, minHeight: 36, alignment: .leading).contentShape(.rect) }.buttonStyle(.plain).allowsHitTesting(k == "checks" || k == "threads")
            if let t = l.job[0].string { link(t, busy == "work") { job(l.job[1].str) } }
            if l.update.exists { link("Update", busy == "update") { act("gh.update", l.update) } }
        }
    }
    private func link(_ t: String, _ on: Bool, _ f: @escaping () -> Void) -> some View { Button(action: f) { Text(t).font(.ui(15.5, .medium)).foregroundStyle(p.accentText).shine(on).padding(.vertical, 8).padding(.leading, 10).contentShape(.rect) }.buttonStyle(.plain).disabled(!busy.isEmpty) }
    @ViewBuilder private func go(_ g: J) -> some View {
        let kind: Press.Kind = g.held.bool || g.off.bool ? .quiet : .ink
        HStack(spacing: 8) {
            Button { if g.ask.exists { asking = g.ask } else { act("gh.auto", g.auto) } } label: { Text(g.label.str).shine(busy == "merge" || busy == "auto") }.buttonStyle(Press(kind: kind, height: 48)).disabled(g.off.bool || !busy.isEmpty)
            if g.methods.exists || g.both.bool || g.past.exists { Menu {
                if g.methods.exists { Picker("", selection: .init(get: { g.methods.list.first { $0.on.bool }?.id.str ?? "" }, set: { var q = at; q["method"] = $0; store.act("gh.method", q) })) { ForEach(g.methods.list, id: \.id.str) { Text($0["name"].str).tag($0.id.str) } }.pickerStyle(.inline).labelsHidden() }
                if g.both.bool { Section { Button("Merge when ready") { act("gh.auto", g.auto) } } }
                if g.past.exists { Section { Button("Merge past the requirements…", role: .destructive) { asking = g.past } } }
            } label: { Image(systemName: "chevron.down").font(.system(size: 14, weight: .semibold)).foregroundStyle(kind == .ink ? p.inkFg : p.fg).frame(width: 48, height: 48).background(kind == .ink ? p.ink : p.fill, in: .circle) }.disabled(!busy.isEmpty).accessibilityLabel("How to merge") }
        }.padding(.top, 12)
        if g.deletes.exists { Toggle(isOn: .init(get: { g.deletes.bool }, set: { store.act("gh.deletes", ["on": $0]) })) { Text("Delete branch after").font(.ui(15.5)).foregroundStyle(p.fg2) }.tint(p.ok).padding(.top, 12) }
    }
}

/// Something written, with who wrote it.
struct Said: View {
    var s: J, at: [String: Any]; var about = false; var edits = false; var whole = true; var small = false; var badge: String?
    @Environment(\.p) private var p
    @State private var open = false
    @State private var sure = false
    private var store: Store { .shared }
    var body: some View {
        let md = s.md.list, cut = !whole && !open && md.count > 10
        VStack(alignment: .leading, spacing: small ? 7 : 11) {
            HStack(spacing: 8) {
                Face(who: s.who, on: at["on"] as? String ?? "", size: small ? 21 : 26); Text(s.who.login.str).font(.ui(15, .semibold)).foregroundStyle(p.fg).lineLimit(1)
                Text("\(s.at.date.map { ago($0) } ?? "")\(s.edited.bool ? " · edited" : "")").font(.ui(14)).foregroundStyle(p.fg3).lineLimit(1); Spacer(minLength: 0)
                Menu {
                    if edits || s.mine.bool { Button("Edit", systemImage: "pencil") { var q = at; q["what"] = about ? "about" : "edit"; q["id"] = s.id.str; q["review"] = s.review.bool; store.sheet("gh-write", q) } }
                    if let u = s.url.string { Button("Open on GitHub", systemImage: "arrow.up.right") { store.act("open", ["url": u]) } }
                    Button("Copy text", systemImage: "square.on.square") { var q = at; q["comment"] = s.id.str; Task { if let t = await store.run("gh.copy", q).text.string { UIPasteboard.general.string = t } } }
                    if s.mine.bool { Button("Delete…", systemImage: "trash", role: .destructive) { sure = true } }
                } label: { Image(systemName: "ellipsis").font(.system(size: 14, weight: .semibold)).foregroundStyle(p.fg3).frame(width: 40, height: 30, alignment: .trailing).contentShape(.rect) }.accessibilityLabel("More")
            }
            if md.isEmpty { Text("No description").font(.ui(15.5)).foregroundStyle(p.fg3) } else { Prose(md: cut ? J(Array((s.md.v as? [Any] ?? []).prefix(8))) : s.md, size: small ? 15.5 : 16).equatable() }
            if cut { Button("Show all") { open = true }.font(.ui(15, .medium)).foregroundStyle(p.accentText).buttonStyle(.plain) }
        }.alert("Delete this comment?", isPresented: $sure) { Button("Cancel", role: .cancel) {}; Button("Delete", role: .destructive) { var q = at; q["comment"] = s.id.str; q["review"] = s.review.bool; store.act("gh.delete", q) } } message: { Text("It goes from GitHub for everyone.") }
    }
}

/// A conversation about some lines: its comments, an answer, and whether it's settled.
struct GithubThread: View {
    var t: J, at: [String: Any]; var inDiff = false; var show: ((String) -> Void)?
    @Environment(\.p) private var p
    @State private var open = false
    private var store: Store { .shared }
    var body: some View {
        let folded = t.resolved.bool && !open
        Card(radius: 16) {
            VStack(alignment: .leading, spacing: 0) {
                if !inDiff {
                    Button { show?(t.path.str) } label: { HStack(spacing: 6) { Text(t["name"].str).font(.code(13, .medium)).foregroundStyle(p.fg2).lineLimit(1).truncationMode(.middle); if let l = t.line.string { Text(l).font(.code(13)).foregroundStyle(p.fg3).fixedSize() }; if t.outdated.bool { Text("Outdated").font(.ui(13)).foregroundStyle(p.warn).fixedSize() }; Spacer(minLength: 0) }.padding(.horizontal, 14).frame(height: 40).contentShape(.rect) }.buttonStyle(.plain).disabled(show == nil || t.outdated.bool)
                    if !folded, !t.quote.strings.isEmpty { VStack(alignment: .leading, spacing: 0) { ForEach(Array(t.quote.strings.enumerated()), id: \.offset) { _, l in Text(l.isEmpty ? " " : l).font(.code(12)).foregroundStyle(p.fg2).lineLimit(1).padding(.vertical, 2.5).padding(.horizontal, 14).frame(maxWidth: .infinity, alignment: .leading).background(l.hasPrefix("+") ? p.addBg : l.hasPrefix("-") ? p.delBg : p.well) } } }
                }
                if folded { Button { withAnimation(.smooth(duration: 0.25)) { open = true } } label: { HStack(spacing: 8) { Image(systemName: "checkmark.circle").font(.system(size: 13)).foregroundStyle(p.ok); Text("Resolved · \(t.first.str)").font(.ui(14.5)).foregroundStyle(p.fg3).lineLimit(1); Spacer(minLength: 0) }.padding(.horizontal, 14).frame(height: 40).contentShape(.rect) }.buttonStyle(.plain) }
                else {
                    VStack(alignment: .leading, spacing: 16) { ForEach(t.said.list, id: \.id.str) { Said(s: $0, at: at, small: true) }; if let m = t.more.string { Button("\(m) on GitHub") { store.act("open", ["url": t.url.str]) }.font(.ui(14.5)).foregroundStyle(p.accentText).buttonStyle(.plain) } }.padding(14).padding(.top, inDiff || !t.quote.strings.isEmpty ? 0 : -12)
                    HStack(spacing: 8) {
                        if t.answers.bool { Button("Reply") { var q = at; q["what"] = "reply"; q["id"] = t.id.str; store.sheet("gh-write", q) }.buttonStyle(Press(kind: .quiet, height: 38)) }
                        if t.settles.bool { Button(t.resolved.bool ? "Reopen" : "Resolve") { open = false; var q = at; q["thread"] = t.id.str; q["resolved"] = !t.resolved.bool; store.act("gh.settle", q) }.buttonStyle(Press(kind: .quiet, height: 38)) }
                    }.padding(.horizontal, 12).padding(.bottom, 12)
                }
            }
        }
    }
}

/// One thing in its history.
private struct Happened: View {
    var r: J, at: [String: Any]; var show: (String) -> Void
    @Environment(\.p) private var p
    @State private var open = false
    private var store: Store { .shared }
    var body: some View {
        switch r.k.str {
        case "said": Card(radius: 18) { Said(s: r.said, at: at).padding(16) }
        case "thread": threads
        case "review":
            VStack(alignment: .leading, spacing: 12) {
                line(r.state.str == "approved" ? "checkmark.circle.fill" : r.state.str == "changes" ? "xmark.circle.fill" : "bubble", r.state.str == "approved" ? p.ok : r.state.str == "changes" ? p.danger : p.fg3, r.who.login.str, r.text.str)
                if r.said.exists { Card(radius: 18) { Said(s: r.said, at: at).padding(16) } }
                threads
            }
        case "commits":
            let l = r["list"].list
            if l.count > 3, !open { Button { withAnimation(.smooth(duration: 0.25)) { open = true } } label: { line("git.commit", p.fg3, r.who.str, "pushed \(l.count) commits") }.buttonStyle(.plain) }
            else { VStack(alignment: .leading, spacing: 9) { ForEach(l, id: \.oid.str) { c in Button { store.act("open", ["url": c.url.str]) } label: { HStack(spacing: 10) { Image(icon: "git.commit").accessibilityHidden(true).font(.system(size: 13)).foregroundStyle(p.fg3).frame(width: 20); Text(c.text.str).font(.ui(14.5)).foregroundStyle(p.fg2).lineLimit(1); Spacer(minLength: 4); Text(c.oid.str).font(.code(12.5)).foregroundStyle(p.fg3) }.contentShape(.rect) }.buttonStyle(.plain) } } }
        default:
            let w = r.what.str
            line(w == "merged" ? "git.merge" : w == "closed" ? "xmark.circle" : w == "reopened" ? "arrow.uturn.backward" : w == "ready" ? "checkmark.seal" : w == "draft" ? "git.draft" : w == "pushed" ? "arrow.clockwise" : w == "renamed" ? "pencil" : w == "asked" ? "bell" : "circle", w == "merged" ? p.merged : p.fg3, r.who.login.str, r.text.str)
        }
    }
    private var threads: some View { VStack(spacing: 12) { ForEach(r.threads.list, id: \.id.str) { GithubThread(t: $0, at: at, show: show) } } }
    private func line(_ i: String, _ c: Color, _ who: String, _ what: String) -> some View {
        var t = AttributedString(who); t.font = .ui(14.5, .semibold); t.foregroundColor = p.fg2
        var d = AttributedString(r.detail.string.map { " \($0)" } ?? ""); d.font = .ui(14.5, .medium); d.foregroundColor = p.fg2
        return HStack(alignment: .firstTextBaseline, spacing: 10) { Image(icon: i).accessibilityHidden(true).font(.system(size: 13)).foregroundStyle(c).frame(width: 20); Text(t + AttributedString(" \(what)") + d + AttributedString(r.at.date.map { " · \(ago($0))" } ?? "")).font(.ui(14.5)).foregroundStyle(p.fg3).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true) }.frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
    }
}

/// Writing on GitHub: a comment, an answer, or something said again.
struct GithubWrite: View {
    let at: [String: Any]
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var text = ""
    @State private var filled = false
    @State private var looks = false
    @FocusState private var on: Bool
    private var store: Store { .shared }
    var body: some View {
        Watch(name: "gh-write", params: at) { v in
            let k = v["key"].str
            ScrollView {
                if looks { if v.preview.list.isEmpty { Text("Nothing to preview").font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading) } else { Prose(md: v.preview, size: 16) } }
                else { TextField("Write something", text: $text.said { store.tell("gh.typed:\(k)", ["text": $0]) }, axis: .vertical).font(.ui(17)).lineSpacing(3).foregroundStyle(p.fg).tint(p.accent).focused($on).lineLimit(5...).disabled(v.busy.bool || !filled) }
            }.contentMargins(.horizontal, 22, for: .scrollContent).contentMargins(.top, 14, for: .scrollContent).background(p.card.ignoresSafeArea())
                .onChange(of: v.text.string, initial: true) { _, t in if let t, !filled { text = t; filled = true } }
                // Once the field is there to take it.
                .task(id: filled && !looks) { if filled, !looks { try? await Task.sleep(for: .seconds(0.3)); on = true } }
                .onChange(of: looks) { store.act("gh.preview:\(k)", ["on": looks]) }
                .safeAreaBar(edge: .bottom) { VStack(spacing: 10) { ToastView(); HStack(spacing: 8) {
                    Button(looks ? "Write" : "Preview") { looks.toggle() }.buttonStyle(Press(kind: .quiet, height: 48, wide: false)).disabled(text.isEmpty && !looks)
                    Button { store.perform(J(["gh.send:\(k)"]), in: nav) } label: { Text(v.send.str).shine(v.busy.bool) }.buttonStyle(Press(kind: .ink, height: 48)).disabled(!v.ready.bool)
                } }.padding(.horizontal, 16).padding(.bottom, 8) }
                .navigationTitle(v.title.str)
        }
    }
}
