import SwiftUI

/// The files of a pull request, each with the threads on its lines: tap a line to say something of it.
struct GithubFiles: View {
    var at: [String: Any], item: J; @Binding var to: String?
    @Environment(\.p) private var p
    /// Opened or folded by hand; the rest: folded once viewed, or when there are many.
    @State private var folds: [String: Bool] = [:]
    @State private var find = ""
    private var store: Store { .shared }
    var body: some View {
        Watch(name: "gh-files", params: at) { v in
            let all = v.files.list, many = all.count > 6, files = find.isEmpty ? all : all.filter { $0.path.str.localizedCaseInsensitiveContains(find) }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0, pinnedViews: .sectionHeaders) {
                        VStack(spacing: 12) {
                            if let s = v.stale.string { Old(text: s, act: "Show them") { again() } }
                            if let o = v.old.string { Old(text: o) { again() } }
                            if v.trouble.exists { Trouble(t: v.trouble, at: at) { again() } }
                            if !all.isEmpty { HStack(spacing: 12) { Bar(share: Double(v.viewed.int ?? 0) / Double(max(1, all.count))); Text("\(v.viewed.int ?? 0) of \(all.count) viewed").font(.ui(14)).foregroundStyle(p.fg3).monospacedDigit().fixedSize() } }
                            if all.count > 12 || !find.isEmpty { HStack(spacing: 9) { Image(systemName: "magnifyingglass").foregroundStyle(p.fg3); TextField("Find a file", text: $find).font(.ui(16)).tint(p.accent).autocorrectionDisabled().textInputAutocapitalization(.never) }.padding(.horizontal, 16).frame(height: 42).background(p.fill, in: .capsule) }
                        }.padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 10)
                        ForEach(files, id: \.path.str) { f in
                            let k = f.path.str, on = folds[k] ?? !(f.viewed.bool || many)
                            Section { if on { GithubDiff(at: at, path: k) } } header: { header(f, on) }
                        }
                        if let m = v.more.string { Button("\(m) on GitHub") { store.act("open", ["url": v.url.str]) }.font(.ui(15)).foregroundStyle(p.accentText).buttonStyle(.plain).padding(20) }
                        if v.loading.bool || !v.exists { Late { Waiting() }.padding(.top, 110) }
                    }.padding(.bottom, 30)
                }
                .onChange(of: "\(to ?? "") \(all.count)", initial: true) { if let k = to, all.contains(where: { $0.path.str == k }) { to = nil; find = ""; folds[k] = true; Task { try? await Task.sleep(for: .seconds(0.25)); withAnimation { proxy.scrollTo(k, anchor: .top) } } } }
            .revealing(proxy)
            }.scrollDismissesKeyboard(.interactively).scrollEdgeEffectStyle(.soft, for: .all).refreshable { var q = at; q["files"] = true; await store.run("gh.again", q) }
        }
    }
    private func again() { var q = at; q["files"] = true; store.act("gh.again", q) }
    private func header(_ f: J, _ on: Bool) -> some View {
        let k = f.path.str
        return HStack(spacing: 0) {
            Button { withAnimation(.smooth(duration: 0.28)) { folds[k] = !on } } label: { FileLine(f: f, on: on).padding(.leading, 16).frame(height: 48).contentShape(.rect) }.buttonStyle(.plain)
            Button { let v = !f.viewed.bool; withAnimation(.smooth(duration: 0.28)) { folds[k] = !v }; var q = at; q["path"] = k; q["viewed"] = v; Task { if !(await store.run("gh.viewed", q).bool) { folds[k] = v } } } label: { Image(systemName: f.viewed.bool ? "checkmark.circle.fill" : f.changed.bool ? "arrow.trianglehead.clockwise" : "circle").font(.system(size: 19)).foregroundStyle(f.viewed.bool ? p.ok : f.changed.bool ? p.warn : p.fg4).frame(width: 52, height: 48).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel(f.changed.bool ? "Changed since you viewed it" : "Viewed").accessibilityAddTraits(f.viewed.bool ? .isSelected : [])
        }.background(p.card).overlay(alignment: .bottom) { Rectangle().fill(p.line).frame(height: 1) }.id(k)
    }
}
private struct FileLine: View {
    var f: J; var on: Bool
    @Environment(\.p) private var p
    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "chevron.down").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).rotationEffect(.degrees(on ? 0 : -90))
            VStack(alignment: .leading, spacing: 1) { HStack(spacing: 6) { Text(f["name"].str).font(.code(14, .medium)).foregroundStyle(f.viewed.bool ? p.fg3 : p.fg).lineLimit(1).truncationMode(.middle); if let t = f.tag.string { Text(t).font(.ui(12.5)).foregroundStyle(p.fg3).lineLimit(1) } }; if let d = f.dir.string { Text(d).font(.code(11.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.head) } }
            Spacer(minLength: 6)
            if let n = f.comments.int { HStack(spacing: 3) { Image(systemName: "bubble").font(.system(size: 11)); Text("\(n)") }.font(.ui(13, .medium)).foregroundStyle(p.accentText).fixedSize() }
            Counts(add: f.add.int ?? 0, del: f.del.int ?? 0, size: 12.5).fixedSize()
        }
    }
}

/// One file's changes. `hunks`: only those (a guide's step).
struct GithubDiff: View {
    var at: [String: Any], path: String; var hunks: [Int]?
    @Environment(\.p) private var p
    /// The lines being written on: a second one tapped takes in those between.
    @State private var from: Int?
    @State private var to = 0
    @State private var note = ""
    /// What isn't sent yet and the lines it's on, by file: folded, or moved to another step of a guide, it's still there.
    private struct Unsent { var by: UUID, note: String, from: String?, to: String?, head: String }
    @MainActor private static var unsent: [String: [Unsent]] = [:]
    @MainActor private static var shown: Set<UUID> = []
    @State private var me = UUID()
    /// The lines it was last put back among.
    @State private var drawn = ""
    private var noted: String { "\(path)\n\(at["on"] ?? "")\n\(at["cwd"] ?? "")\n\(at["number"] ?? 0)" }
    @FocusState private var writing: Bool
    private var store: Store { .shared }
    private var params: [String: Any] { var q = at; q["path"] = path; if let hunks { q["hunks"] = hunks }; return q }
    private var key: String { "\(hunks.map { $0.map(String.init).joined(separator: ",") } ?? ""):\(path):\(at["on"] ?? "")\n\(at["cwd"] ?? "")\n\(at["kind"] ?? "")\n\(at["number"] ?? 0)" }
    var body: some View {
        Watch(name: "gh-file", params: params, key: hunks.map { "\($0)" } ?? "") { v in
            VStack(spacing: 0) {
                if let n = v.note.string { say(n) }
                if v.gone.bool { say("No changes left in it.") }
                if v.loading.bool || !v.exists { Late { Waiting() }.frame(maxWidth: .infinity).frame(height: 60) }
                ForEach(v.lost.list, id: \.id.str) { draft($0, lost: true).padding(10) }
                let all = v.hunks.list, starts = all.reduce(into: [0]) { $0.append($0.last! + $1.lines.list.count) }
                ForEach(Array(all.enumerated()), id: \.offset) { i, h in
                    if i > 0 { Rectangle().fill(p.line).frame(height: 1).padding(.vertical, 6) }
                    DiffLines(lines: h.lines.list, path: path, size: 12.5, from: starts[i], tap: { tap($0, starts[i]..<starts[i + 1]) }, picked: from.map { min($0, to)...max($0, to) }, under: { n, l in under(n, v, all) })
                }
                if v.cut.bool { say("Too long to show all of it.") }
            }.background(p.well)
                .onChange(of: v.of.string, initial: true) { _, now in if now != nil { found(v) } }
                .onChange(of: note) { keep(note, v) }.onChange(of: from) { keep(note, v) }.onChange(of: to) { keep(note, v) }
        }
        .onAppear { Self.shown.insert(me) }.onDisappear { Self.shown.remove(me) }
    }
    /// A line by what it is, wherever it's drawn.
    private func mark(_ l: J) -> String { "\(l[0].str)\((l[0].str == "-" ? l[1] : l[2]).int ?? 0) \(l[3].str)" }
    private func head(_ v: J) -> String { String(v.of.str.prefix { $0 != " " }) }
    private func keep(_ said: String, _ v: J, as was: Unsent? = nil) {
        var all = Self.unsent[noted] ?? []
        let was = was ?? all.first { $0.by == me }
        all.removeAll { $0.by == me }
        if !said.isEmpty {
            // Its box closed, it's still that line's.
            var one = was ?? .init(by: me, note: said, from: nil, to: nil, head: head(v))
            one.note = said
            let lines = v.hunks.list.flatMap(\.lines.list)
            if let from, lines.indices.contains(from), lines.indices.contains(to) { (one.from, one.to, one.head) = (mark(lines[from]), mark(lines[to]), head(v)) }
            all.append(one)
        }
        Self.unsent[noted] = all.isEmpty ? nil : all
    }
    /// Its lines came, or are others now: what's written goes back to its own, or waits for a line to be picked again.
    private func found(_ v: J) {
        drawn = v.of.str
        let marks = v.hunks.list.flatMap(\.lines.list).map(mark), all = Self.unsent[noted] ?? []
        let mine = all.firstIndex { $0.by == me } ?? all.firstIndex { u in !Self.shown.contains(u.by) && (u.from.map(marks.contains) ?? false || u.head != head(v)) }
        guard let mine else { from = nil; return }
        let u = all[mine], a = u.from.flatMap(marks.firstIndex), b = u.to.flatMap(marks.firstIndex)
        Self.unsent[noted]?[mine].by = me
        note = u.note
        // On both ends of it, in one piece.
        let starts = v.hunks.list.reduce(into: [0]) { $0.append($0.last! + $1.lines.list.count) }
        guard let a, let b, starts.last(where: { $0 <= a }) == starts.last(where: { $0 <= b }) else { from = nil; return }
        if u.by == me, from == a, to == b { return }
        from = nil
        // Once they're laid out: put in as they first are, the lines under it are cut off.
        Task { [now = v.of.str] in try? await Task.sleep(for: .seconds(0.05)); guard drawn == now, from == nil else { return }; withAnimation(.smooth(duration: 0.25)) { from = a; to = b } }
    }
    private func say(_ t: String) -> some View { Text(t).font(.ui(14)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 10) }
    private func tap(_ n: Int, _ hunk: Range<Int>) {
        withAnimation(.smooth(duration: 0.25)) {
            if let f = from, hunk.contains(f) { if f == n || to == n { from = nil; writing = false } else { to = n } } else { from = n; to = n }
        }
        // The field is another one under each line: once it's there.
        if from != nil { Task { try? await Task.sleep(for: .seconds(0.05)); writing = true } }
    }
    private func number(_ n: Int, _ all: [J]) -> String { let l = all.flatMap(\.lines.list); guard l.indices.contains(n) else { return "" }; return l[n][0].str == "-" ? "−\(l[n][1].int ?? 0)" : "\(l[n][2].int ?? 0)" }
    private func under(_ n: Int, _ v: J, _ all: [J]) -> AnyView? {
        let here = v["on"].list.filter { $0.i.int == n }, box = from != nil && max(from!, to) == n
        guard box || !here.isEmpty else { return nil }
        return AnyView(VStack(spacing: 8) {
            ForEach(Array(here.enumerated()), id: \.offset) { _, x in if x.thread.exists { GithubThread(t: x.thread, at: at, inDiff: true) } else { draft(x.draft) } }
            if box { write(v, all).revealed("writing \(key)", on: writing) }
        }.padding(10))
    }
    private func write(_ v: J, _ all: [J]) -> some View {
        let a = min(from ?? 0, to), b = max(from ?? 0, to), empty = note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: 10) {
            TextField(a == b ? "Comment on line \(number(a, all))" : "Comment on lines \(number(a, all)) to \(number(b, all))", text: $note, axis: .vertical).font(.ui(16)).focused($writing).tint(p.accent).lineLimit(2...)
            HStack(spacing: 8) { Button("Comment now") { send(true, v) }.buttonStyle(Press(kind: .quiet, height: 38)); Button(v.waiting.exists ? "Add to review" : "Start a review") { send(false, v) }.buttonStyle(Press(kind: .ink, height: 38)) }.disabled(empty)
        }.padding(14).background(p.card, in: .rect(cornerRadius: 18, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(p.lineStrong) }
    }
    private func send(_ now: Bool, _ v: J) {
        let said = note, was = Self.unsent[noted]?.first { $0.by == me }, q: [String: Any] = ["from": from ?? 0, "to": to, "text": said, "now": now, "of": v.of.str]
        // Not taken: it's there for the lines picked next.
        Task { if !(await store.run("gh.comment:\(key)", q).bool), note.isEmpty { note = said; keep(said, v, as: was) } }
        withAnimation(.smooth) { from = nil }; note = ""; writing = false
    }
    private func draft(_ d: J, lost: Bool = false) -> some View {
        var q = at; q["draft"] = d.id.str
        return Card(radius: 16) { VStack(alignment: .leading, spacing: 8) {
            Prose(md: d.md, size: 15.5)
            HStack(spacing: 8) {
                Text(d.going.bool ? "Sending" : "In your review").foregroundStyle(p.accentText).shine(d.going.bool); if lost { Text("Outdated · \(d["at"].str)").foregroundStyle(p.warn) }; Spacer(minLength: 0)
                if !d.going.bool { Button { var w = at; w["what"] = "draft"; w["id"] = d.id.str; store.sheet("gh-write", w) } label: { Image(systemName: "pencil").frame(width: 38, height: 32).contentShape(.rect) }.accessibilityLabel("Edit comment"); Button { store.act("gh.draft.remove", q) } label: { Image(systemName: "trash").frame(width: 38, height: 32).contentShape(.rect) }.accessibilityLabel("Delete comment") }
            }.font(.ui(14)).foregroundStyle(p.fg3).buttonStyle(.plain)
        }.padding(.horizontal, 14).padding(.top, 13).padding(.bottom, 7) }
    }
}

/// The checks: by workflow, what failed first, with a failed one's log in place.
struct GithubChecks: View {
    var at: [String: Any]
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    private var store: Store { .shared }
    var body: some View {
        Watch(name: "gh-checks", params: at) { v in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if v.trouble.exists { Trouble(t: v.trouble, at: at) { store.act("gh.again", at) } }
                    if let t = v.title.string {
                        HStack(alignment: .firstTextBaseline, spacing: 10) { Text(t).font(.ui(20, .semibold)).tracking(-0.3).foregroundStyle(p.fg); Spacer(minLength: 4); if let s = v.since.double { HStack(spacing: 4) { Text("Running for"); Clock(since: s) }.font(.ui(14.5)).foregroundStyle(p.fg3) } else if let k = v.took.string { Text("Took \(k)").font(.ui(14.5)).foregroundStyle(p.fg3) } }
                        if v.total.exists { GeometryReader { g in HStack(spacing: 3) { ForEach([("passed", p.ok), ("failed", p.danger), ("pending", p.lineStrong)], id: \.0) { k, c in if let n = v.counts[k].double, n > 0 { Capsule().fill(c).frame(width: max(6, (g.size.width - 6) * n / (v.total.double ?? 1))) } } } }.frame(height: 5).padding(.top, 12).accessibilityHidden(true) }
                        if v.fix.bool { HStack(spacing: 8) { if v.again.bool { Button { store.act("gh.rerun", at) } label: { Text("Run failed again").shine(v.busy.str == "rerun") }.buttonStyle(Press(kind: .quiet, height: 44)).disabled(v.busy.exists) }; Button { var q = at; q["job"] = "checks"; store.perform(J(["gh.work", q]), in: nav) } label: { Text("Fix with an agent").shine(v.busy.str == "work") }.buttonStyle(Press(kind: .ink, height: 44)).disabled(v.busy.exists) }.padding(.top, 16) }
                    } else if v.exists, !v.loading.bool, !v.trouble.exists { Text("No checks on this commit").font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 110) }
                    ForEach(v.groups.list, id: \.name.str) { g in
                        Text(g["name"].str).font(.ui(14, .medium)).foregroundStyle(p.fg3).padding(.top, 24).padding(.bottom, 2).accessibilityAddTraits(.isHeader)
                        ForEach(g.rows.list, id: \.id.str) { Check(c: $0, at: at) }
                    }
                    if let m = v.more.string { Button("\(m) on GitHub") { store.act("open", ["url": v.url.str]) }.font(.ui(15)).foregroundStyle(p.accentText).buttonStyle(.plain).padding(.top, 20) }
                    if v.loading.bool || !v.exists { Late { Waiting() }.frame(maxWidth: .infinity).padding(.top, 110) }
                }.padding(.horizontal, 18).padding(.top, 12).padding(.bottom, 30)
            }.scrollEdgeEffectStyle(.soft, for: .all).refreshable { await store.run("gh.again", at) }
        }
    }
}
private struct Check: View {
    var c: J, at: [String: Any]
    @Environment(\.p) private var p
    @State private var open = false
    @State private var log: String?
    @State private var asking = false
    private var store: Store { .shared }
    private var tone: Color { switch c.status.str { case "passed": p.ok; case "failed": p.danger; case "pending": p.warn; default: p.fg3 } }
    private func read() { var q = at; q["job"] = c.job.str; asking = true; Task { log = await store.run("gh.log", q).text.string; asking = false } }
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { if c.job.exists { withAnimation(.smooth(duration: 0.25)) { open.toggle() }; if open, log == nil { read() } } else if let u = c.url.string { store.act("open", ["url": u]) } } label: {
                VStack(spacing: 7) {
                    HStack(spacing: 11) {
                        Image(systemName: c.status.str == "passed" ? "checkmark.circle" : c.status.str == "failed" ? "xmark.circle.fill" : c.status.str == "pending" ? "clock" : "slash.circle").font(.system(size: 15)).foregroundStyle(tone).frame(width: 20)
                        VStack(alignment: .leading, spacing: 1) { Text(c["name"].str).font(.ui(16)).foregroundStyle(p.fg).lineLimit(2).multilineTextAlignment(.leading); let s = [c.required.bool ? "Required" : nil, c.note.string].compactMap { $0 }; if !s.isEmpty { Text(s.joined(separator: " · ")).font(.ui(13.5)).foregroundStyle(p.fg3) } }
                        Spacer(minLength: 6)
                        Group { if let t = c.took.string { Text(t) } else if let s = c.since.double { Clock(since: s) } }.font(.ui(14)).foregroundStyle(p.fg3).monospacedDigit().fixedSize()
                        if c.job.exists { Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).rotationEffect(.degrees(open ? 90 : 0)) }
                    }
                    // When it ran beside the others.
                    if c.bar.exists { GeometryReader { g in Capsule().fill(tone.opacity(0.55)).frame(width: max(3, g.size.width * (c.bar.width.double ?? 0) / 100)).offset(x: g.size.width * (c.bar.left.double ?? 0) / 100) }.frame(height: 3).padding(.leading, 31).accessibilityHidden(true) }
                }.padding(.vertical, 9).frame(minHeight: 48).contentShape(.rect)
            }.buttonStyle(.plain)
            if open { VStack(alignment: .leading, spacing: 0) {
                if let log {
                    let lines = log.components(separatedBy: "\n")
                    ScrollView([.horizontal, .vertical]) { Text(log.isEmpty ? "The log is empty." : lines.suffix(80).joined(separator: "\n")).font(.code(12)).foregroundStyle(p.fg2).textSelection(.enabled).fixedSize().padding(14) }.defaultScrollAnchor(.bottomLeading).frame(height: min(320, CGFloat(min(80, lines.count)) * 17 + 34))
                    HStack(spacing: 18) { Button("Read it all") { store.sheet("select", ["text": log, "code": true, "title": c["name"].str]) }; Button("Copy") { store.act("copy", ["text": log, "said": "Log copied"]) }; Spacer(); if let u = c.url.string { Button("On GitHub") { store.act("open", ["url": u]) } } }.font(.ui(14.5, .medium)).foregroundStyle(p.accentText).buttonStyle(.plain).padding(14)
                } else if asking { Waiting(text: "Reading the log").padding(16) } else { Button("Try again") { read() }.font(.ui(15, .medium)).foregroundStyle(p.accentText).buttonStyle(.plain).padding(16) }
            }.frame(maxWidth: .infinity, alignment: .leading).background(p.well, in: .rect(cornerRadius: 14, style: .continuous)).padding(.bottom, 10) }
        }
    }
}

/// A model's ordered tour of it, each step with the lines it's about.
struct GithubGuide: View {
    var at: [String: Any]
    @Environment(\.p) private var p
    /// Files opened or folded by hand, by step.
    @State private var folds: [String: Bool] = [:]
    private var store: Store { .shared }
    private var key: String { "\(at["on"] ?? "")\n\(at["cwd"] ?? "")\n\(at["kind"] ?? "")\n\(at["number"] ?? 0)" }
    private func write() { store.act("gh.guide.write:\(key)") }
    var body: some View {
        Watch(name: "gh-guide", params: at) { v in
            ScrollViewReader { proxy in ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if v.trouble.exists { Trouble(t: v.trouble, at: at) { store.act("gh.guide.again:\(key)") } }
                    else if v.none.bool {
                        VStack(spacing: 10) {
                            Image(systemName: "point.topleft.down.to.point.bottomright.curvepath").font(.system(size: 34)).foregroundStyle(p.fg3).padding(.bottom, 8)
                            Text(v.writing.bool ? "Writing the guide" : "Read it in order").font(.ui(21, .semibold)).foregroundStyle(p.fg).shine(v.writing.bool)
                            Text(v.writing.bool ? "Going through \(v.files.str)" : "A guide puts the changes in the order that makes sense, and says what to check.").font(.ui(16)).lineSpacing(3).foregroundStyle(p.fg2).multilineTextAlignment(.center)
                            if !v.writing.bool { Button("Write a guide", action: write).buttonStyle(Press(kind: .ink, height: 48, wide: false)).padding(.top, 12) }
                            if let f = v.failed.string { Text(f).font(.ui(15)).foregroundStyle(p.danger).multilineTextAlignment(.center).padding(.top, 6) }
                        }.padding(.horizontal, 34).padding(.top, 90).frame(maxWidth: .infinity)
                    } else if v.steps.exists {
                        let steps = v.steps.list
                        VStack(alignment: .leading, spacing: 14) {
                            if let s = v.stale.string { Old(text: s, act: v.writing.bool ? "Writing" : "Rewrite", go: write) }
                            if let f = v.failed.string { Text(f).font(.ui(15)).foregroundStyle(p.danger) }
                            HStack(spacing: 12) { Bar(share: Double(v.read.int ?? 0) / Double(max(1, steps.count))); Text("\(v.read.int ?? 0) of \(steps.count) read").font(.ui(14)).foregroundStyle(p.fg3).monospacedDigit().fixedSize() }
                            Prose(md: v.summary, size: 16)
                            HStack(spacing: 5) { Text("\(v.by.str), \(v.at.date.map { ago($0) } ?? "") ·"); Button(action: write) { Text(v.writing.bool ? "Writing" : "Rewrite").foregroundStyle(p.accentText).shine(v.writing.bool) }.buttonStyle(.plain).disabled(v.writing.bool) }.font(.ui(14)).foregroundStyle(p.fg3)
                        }.padding(.horizontal, 18).padding(.top, 10)
                        ForEach(Array(steps.enumerated()), id: \.offset) { i, s in step(i, s, steps.count, proxy) }
                        if let m = v.more.string { Button("\(m) on GitHub") { store.act("open", ["url": v.url.str]) }.font(.ui(15)).foregroundStyle(p.accentText).buttonStyle(.plain).padding(20) }
                    }
                    if v.loading.bool || !v.exists { Late { Waiting() }.frame(maxWidth: .infinity).padding(.top, 110) }
                }.padding(.bottom, 30)
            }.revealing(proxy).scrollDismissesKeyboard(.interactively).scrollEdgeEffectStyle(.soft, for: .all) }
        }
    }
    private func step(_ i: Int, _ s: J, _ n: Int, _ proxy: ScrollViewProxy) -> some View {
        let read = s.read.bool
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 11) { Group { if read { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)) } else { Text("\(i + 1)").font(.ui(14, .semibold)).monospacedDigit() } }.foregroundStyle(read ? p.ok : p.fg2).frame(width: 27, height: 27).background(p.fill, in: .circle); Text(s.title.str).font(.ui(18.5, .semibold)).tracking(-0.2).foregroundStyle(p.fg).fixedSize(horizontal: false, vertical: true) }.padding(.horizontal, 18)
            if s.md.exists { Prose(md: s.md, size: 16).padding(.horizontal, 18) }
            if s.check.exists { HStack(alignment: .firstTextBaseline, spacing: 10) { Image(systemName: "eye").font(.system(size: 14)).foregroundStyle(p.accentText).accessibilityLabel("Worth checking"); Prose(md: s.check, size: 15.5) }.padding(14).background(p.accentSoft, in: .rect(cornerRadius: 16, style: .continuous)).padding(.horizontal, 18) }
            VStack(spacing: 0) { ForEach(s.parts.list, id: \.path.str) { f in
                let k = "\(i) \(f.path.str)", on = folds[k] ?? !(s.rest.bool || read)
                Button { withAnimation(.smooth(duration: 0.28)) { folds[k] = !on } } label: { FileLine(f: f, on: on).padding(.horizontal, 18).frame(height: 48).background(p.card).contentShape(.rect) }.buttonStyle(.plain)
                if on { GithubDiff(at: at, path: f.path.str, hunks: f.hunks.exists ? f.hunks.list.compactMap(\.int) : nil) } else { Rectangle().fill(p.line).frame(height: 1) }
            } }
            Button { store.act("gh.guide.read:\(key)", ["i": i, "on": !read]); if !read, i + 1 < n { Task { try? await Task.sleep(for: .seconds(0.15)); withAnimation { proxy.scrollTo(i + 1, anchor: .top) } } } } label: { Label(read ? "Read" : "Mark as read", systemImage: "checkmark") }.buttonStyle(Press(kind: .quiet, height: 42, wide: false)).padding(.horizontal, 18)
        }.padding(.top, 28).id(i)
    }
}
