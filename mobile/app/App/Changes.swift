import SwiftUI

/// What changed, file by file, each asked for as it's opened; a tap on a line writes a comment for the next message.
struct ChangesScreen: View {
    /// The session's; "", the folder's a new one would work in.
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var shut: Set<String> = []
    @State private var opened: Set<String> = []
    @State private var jumped = -1
    /// What was left out of a turn's record, listed.
    @State private var told = false
    var body: some View {
        Watch(name: id.isEmpty ? "folder-changes" : "changes", params: ["id": id]) { v in
            let files = v.files.list, many = files.count > 6
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 14, pinnedViews: .sectionHeaders) {
                        if let c = v.commit.subject.string { Text(c).font(.ui(16, .medium)).foregroundStyle(p.fg).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16) }
                        if v.pr.exists { Button { if let n = v.pr.number.int, let c = v.pr.cwd.string, let m = v.pr.on.string { nav.item(["on": m, "cwd": c, "kind": "pr", "number": n, "url": v.pr.url.str]) } else if let u = URL(string: v.pr.url.str) { store.open(u) } } label: { HStack(spacing: 7) { Image(icon: "git.request").accessibilityHidden(true).font(.system(size: 13)).foregroundStyle(p.fg3); if let n = v.pr.num.string { Text(n).foregroundStyle(p.fg3) }; Text(v.pr.text.str).foregroundStyle(v.pr.url.exists ? p.fg : p.fg3).lineLimit(1); Spacer(minLength: 8); if let s = v.pr.state.string { Text(s).foregroundStyle(p.fg3) } }.font(.ui(14.5)).padding(.horizontal, 16).frame(minHeight: 36).contentShape(.rect) }.buttonStyle(.plain).disabled(!v.pr.url.exists) }
                        ForEach(v.notes.strings, id: \.self) { n in
                            if v.left.strings.isEmpty { aside(n) } else { Button { withAnimation(.smooth(duration: 0.28)) { told.toggle() } } label: { HStack(spacing: 6) { Text(n); Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .semibold)).rotationEffect(.degrees(told ? 90 : 0)).accessibilityHidden(true) }.font(.ui(14)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).contentShape(.rect) }.buttonStyle(.plain) }
                        }
                        if told { ForEach(Array(v.left.strings.enumerated()), id: \.offset) { aside($1) } }
                        if let a = v.aside.string { aside(a) }
                        ForEach(files, id: \.key.str) { f in
                            let k = f["key"].str, on = many ? opened.contains(k) : !shut.contains(k)
                            Section { if on { FileDiff(id: id, key: k, dir: f.dir.str + f.name.str).padding(.top, -14) } } header: {
                                Button { withAnimation(.smooth(duration: 0.28)) { if many { if opened.remove(k) == nil { opened.insert(k) } } else if shut.remove(k) == nil { shut.insert(k) } } } label: {
                                    HStack(spacing: 10) { Image(systemName: "chevron.down").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).rotationEffect(.degrees(on ? 0 : -90)); FileName(f: f); if let n = f.comments.int { Text("\(n)").font(.ui(13, .medium)).foregroundStyle(p.accentText) } }
                                        .padding(.horizontal, 16).frame(height: 48).background(p.card).overlay(alignment: .bottom) { Rectangle().fill(p.line).frame(height: 1) }
                                }.buttonStyle(.plain).id(k).contextMenu { if f.opens.bool { Button("Open file", systemImage: "doc") { nav.go(.file(id.isEmpty ? nil : id, f.dir.str + f.name.str, nil)) } }; if !id.isEmpty { Button("Mention in message", systemImage: "at") { store.act("mention", ["id": id, "path": f.dir.str + f.name.str]); nav.back() } } }
                            }
                        }
                        if let m = v.more.int { Text("\(m) more files").font(.ui(15)).foregroundStyle(p.fg3).padding() }
                    }.padding(.top, 6).padding(.bottom, 30)
                }
                // Its file may come after it.
                .onChange(of: "\(v.jump.n.int ?? 0) \(files.contains { $0["key"].str == v.jump["key"].str })", initial: true) {
                    guard let n = v.jump.n.int, n != jumped, let k = v.jump["key"].string else { return }
                    if files.contains(where: { $0["key"].str == k }) { jumped = n; opened.insert(k); shut.remove(k); Task { try? await Task.sleep(for: .seconds(0.25)); withAnimation { proxy.scrollTo(k, anchor: .top) } } }
                }
                .overlay {
                    if let e = v.error.string { note(e) } else if v.loading.bool || !v.exists { Late { Waiting() } }
                    else if files.isEmpty { note(v.reason.string ?? "No changes") }
                }
            }
            .refreshable { await store.run("changes.refresh"); try? await Task.sleep(for: .seconds(0.5)) }
            .scrollDismissesKeyboard(.interactively).scrollEdgeEffectStyle(.soft, for: .all)
            .background { Floor() }
            .safeAreaBar(edge: .bottom) {
                VStack(spacing: 10) { ToastView()
                    if let n = v.comments.int { Button("Write with \(n) comment\(n == 1 ? "" : "s")") { nav.back() }.buttonStyle(Press(kind: .ink, height: 50)) }
                    else if v.foot.exists { HStack(spacing: 8) {
                        if v.foot.commit.exists { Button("Commit") { store.act("changes.ask", ["id": id]) }.buttonStyle(Press(kind: .quiet, height: 50)).disabled(!v.foot.commit.bool) }
                        Button("Push") { store.sheet("publish", ["id": id]) }.buttonStyle(Press(kind: .ink, height: 50)).disabled(!v.foot.push.bool)
                    } }
                }.frame(maxWidth: .infinity).padding(.horizontal, 16).padding(.bottom, 4).background { Fade() }
            }
            .toolbar {
                ToolbarItem(placement: .principal) { Button { if !id.isEmpty { store.sheet("changes-view", ["id": id]) } } label: { VStack(spacing: 1) { HStack(spacing: 5) { Text(v.title.string ?? "Changes").font(.ui(16, .semibold)).foregroundStyle(p.fg); if !id.isEmpty { Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(p.fg3) } }; if !files.isEmpty { Counts(add: v.add.int ?? 0, del: v.del.int ?? 0, size: 12.5) } else if let s = v.sub.string { Text(s).font(.ui(12.5)).foregroundStyle(p.fg3) } }.frame(maxWidth: 230) }.accessibilityHint(id.isEmpty ? "" : "Which changes").allowsHitTesting(!id.isEmpty) }
                ToolbarItem(placement: .topBarTrailing) { Menu { if !id.isEmpty { Button("Git", icon: "git.branch") { store.sheet("git", ["id": id]) } }; Button("Refresh", systemImage: "arrow.clockwise") { store.act("changes.refresh") }; if many { Button(opened.isEmpty ? "Open all" : "Fold all", systemImage: opened.isEmpty ? "chevron.down" : "chevron.right") { withAnimation { opened = opened.isEmpty ? Set(files.map { $0["key"].str }) : [] } } } } label: { Image(systemName: "ellipsis") } }
            }
        }.navigationBarTitleDisplayMode(.inline)
    }
    private func aside(_ t: String) -> some View { Text(t).font(.ui(14)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16) }
    private func note(_ t: String) -> some View { Text(t).font(.ui(16)).foregroundStyle(p.fg3).multilineTextAlignment(.center).padding(40) }
}

private struct FileDiff: View {
    let id: String, key: String, dir: String
    @Environment(\.p) private var p
    /// The line being written on, by its number and side: lines opened above it don't move it.
    @State private var at: String?
    @State private var note = ""
    @FocusState private var writing: Bool
    var body: some View {
        Watch(name: id.isEmpty ? "folder-diff" : "file-diff", params: ["id": id, "key": key]) { v in
            VStack(spacing: 0) {
                if let n = v.note.string { say(n) }
                if let e = v.error.string { say(e) }
                if v.gone.bool { say("No changes left in it.") }
                if v.loading.bool || !v.exists { HStack { Late { Waiting() } }.frame(maxWidth: .infinity).frame(height: 60) }
                ForEach(Array(v.pieces.list.enumerated()), id: \.offset) { _, x in HStack { Text(x.label.str).font(.ui(13.5)).foregroundStyle(p.fg3); Spacer(); Counts(add: x.add.int ?? 0, del: x.del.int ?? 0, size: 12) }.padding(.horizontal, 16).padding(.vertical, 8); DiffLines(lines: x.lines.list, path: dir, size: 12.5) }
                let hunks = v.hunks.list, starts = hunks.reduce(into: [0]) { $0.append($0.last! + $1.lines.list.count) }
                ForEach(Array(hunks.enumerated()), id: \.offset) { i, h in
                    gap(h.gap)
                    DiffLines(lines: h.lines.list, path: dir, size: 12.5, from: starts[i], tap: id.isEmpty ? nil : { n in let l = h.lines.list, i = n - starts[i]; guard l.indices.contains(i) else { return }; let k = name(l[i]); withAnimation(.smooth(duration: 0.25)) { at = at == k ? nil : k; note = "" }; writing = at != nil }, under: { n, l in under(n, l, v.comments.list) })
                }
                gap(v.last)
                if v.cut.bool { say("Too long to show all of it.") }
            }.background(p.well)
        }
    }
    private func say(_ t: String) -> some View { Text(t).font(.ui(14)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 10) }
    @ViewBuilder private func gap(_ g: J) -> some View {
        if let n = g.n.int { Button { Store.shared.act("gap:\(id):\(key)", ["at": g.at.int ?? 0]) } label: { HStack(spacing: 8) { Image(systemName: "arrow.up.and.line.horizontal.and.arrow.down").font(.system(size: 11)); Text(n == 1 ? "1 line" : "\(n) lines") }.font(.ui(13)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).frame(height: 36).background(p.fill.opacity(0.5)).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel("Show \(n) hidden lines") }
    }
    private func name(_ l: J) -> String { l[0].str == "-" ? "-\(l[1].int ?? 0)" : "\(l[2].int ?? 0)" }
    private func under(_ n: Int, _ l: J, _ all: [J]) -> AnyView? {
        let old = l[0].str == "-", no = (old ? l[1] : l[2]).int, mine = all.filter { $0.line.int == no && ($0.side.str == "del" || $0.side.str == "old") == old }
        guard at == name(l) || !mine.isEmpty else { return nil }
        return AnyView(VStack(spacing: 8) {
            ForEach(mine, id: \.id.str) { c in HStack(alignment: .firstTextBaseline) { Text(c.text.str).font(.ui(15)).foregroundStyle(p.fg); Spacer(); Button { Store.shared.act("comment.remove", ["id": id, "comment": c.id.str]) } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).frame(width: 32, height: 24) }.buttonStyle(.plain).accessibilityLabel("Remove comment") }.padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 11).background(p.card, in: .rect(cornerRadius: 14, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(p.cardStroke) } }
            if at == name(l) { HStack(alignment: .bottom, spacing: 6) { TextField("Comment on line \(no ?? 0)", text: $note, axis: .vertical).font(.ui(16)).focused($writing).tint(p.accent).padding(.leading, 14).padding(.vertical, 11)
                Button { Store.shared.act("comment:\(id):\(key)", ["from": n, "to": n, "text": note]); withAnimation(.smooth) { at = nil }; writing = false } label: { Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold)).foregroundStyle(note.isEmpty ? p.fg3 : p.inkFg).frame(width: 34, height: 34).background(note.isEmpty ? p.fill : p.ink, in: .circle) }.buttonStyle(.plain).disabled(note.isEmpty).padding(5).accessibilityLabel("Add comment")
            }.background(p.card, in: .rect(cornerRadius: 20, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(p.lineStrong) } }
        }.padding(10))
    }
}
