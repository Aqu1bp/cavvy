import SwiftUI

/// The project's folders, as a tree, or what the filter finds in them.
struct FilesScreen: View {
    let id: String?
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var q = ""
    var body: some View {
        Watch(name: "files", params: id.map { ["id": $0] } ?? [:]) { v in
            List {
                ForEach(v.rows.list, id: \.path.str) { r in
                    let d = CGFloat(r.d.int ?? 0) * 18
                    if r.note.exists && !r.folder.bool && r.name.str.isEmpty { if r.note.str.isEmpty { Late { Waiting(size: 14) }.padding(.leading, 46 + d).frame(height: 40).plainRow() } else { Text(r.note.str).font(.ui(15)).foregroundStyle(p.fg3).padding(.leading, 46 + d).frame(minHeight: 40).plainRow() } }
                    else { Button { tap(r, key: v.key.str, project: v.project.string) } label: {
                        HStack(spacing: 10) {
                            if r.folder.bool { Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .bold)).foregroundStyle(p.fg3).rotationEffect(.degrees(r.open.bool ? 90 : 0)).frame(width: 14) } else { Color.clear.frame(width: 14, height: 1) }
                            if r.note.str != "more" { Image(systemName: r.folder.bool ? "folder" : icon(r.name.str)).font(.system(size: 14)).foregroundStyle(r.folder.bool ? p.accentText : p.fg3).frame(width: 20) }
                            Text(r.name.str).font(q.isEmpty ? .ui(16) : .code(14)).foregroundStyle(r.note.str == "more" ? p.fg3 : p.fg).lineLimit(1).truncationMode(.head); Spacer(minLength: 4)
                            if r.editing.bool { Circle().fill(p.accent).frame(width: 7, height: 7).accessibilityLabel("Unsaved changes") }
                        }.padding(.leading, 14 + d).padding(.trailing, 16).frame(height: 42).contentShape(.rect)
                    }.buttonStyle(RowPress()).plainRow().contextMenu { if r.note.str != "more" { Button("Mention in message", systemImage: "at") { store.act("mention", (id.map { ["id": $0] } ?? [:]).merging(["path": r.path.str]) { a, _ in a }); nav.back() }; Button("Copy path", systemImage: "square.on.square") { UIPasteboard.general.string = r.path.str } } } }
                }
                if v.capped.bool { Text("Only the first ones are shown.").font(.ui(14)).foregroundStyle(p.fg3).padding(16).plainRow() }
            }.listStyle(.plain).scrollContentBackground(.hidden).environment(\.defaultMinListRowHeight, 0).animation(.smooth(duration: 0.25), value: v.rows.list.count)
                .refreshable { await store.run("files.refresh:\(v.key.str)"); try? await Task.sleep(for: .seconds(0.4)) }
                .toolbar { ToolbarItem(placement: .principal) { Text(v.cwd.str.split(separator: "/").last.map(String.init) ?? "Files").font(.ui(17, .semibold)).foregroundStyle(p.fg).lineLimit(1) }; ToolbarItem(placement: .topBarTrailing) { Button("Search in project", systemImage: "text.magnifyingglass") { nav.go(.search(id)) } } }
                .task(id: "\(v.key.str):\(q)") {
                    if let key = v.key.string { store.tell("files.filter:\(key)", ["text": q]) }
                }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline).searchable(text: $q, prompt: "Find a file")
            .safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
    }
    private func tap(_ r: J, key: String, project: String?) {
        if r.note.str == "more" { store.act("files.more:\(key)", ["dir": String(r.path.str.dropLast())]) }
        else if r.folder.bool { if q.isEmpty { store.act("files.toggle:\(key)", ["dir": r.path.str]) } else { store.act("files.reveal:\(key)", ["dir": r.path.str]); q = "" } }
        else { nav.go(.file(id, r.path.str, nil, project: project)) }
    }
    private func icon(_ n: String) -> String { let e = n.split(separator: ".").last?.lowercased() ?? ""; return ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico"].contains(e) ? "photo" : ["md", "txt", "mdx"].contains(e) ? "doc.text" : ["json", "yml", "yaml", "toml", "lock"].contains(e) ? "curlybraces" : "doc" }
}

/// One file: its text, or a picture; and the edit under way.
struct FileScreen: View {
    let id: String?, path: String, line: Int?, project: String?
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var text = ""
    @State private var editing = false
    private func act(_ key: String, _ n: String, _ q: [String: Any] = [:]) { store.act("file.\(n):\(key)", q) }
    private var params: [String: Any] {
        var p: [String: Any] = ["path": path]
        if let id { p["id"] = id }
        if let line { p["line"] = line }
        if let project { p["project"] = project }
        return p
    }
    var body: some View {
        Watch(name: "file", params: params) { v in
            let e = v.editing
            Group {
                if editing { TextEditor(text: $text.said { store.tell("file.typed:\(v.key.str)", ["text": $0]) }).font(.code(14)).foregroundStyle(p.fg).tint(p.accent).scrollContentBackground(.hidden).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).disabled(e.saving.bool) }
                else if let n = v.error.string ?? v.note.string { Text(n).font(.ui(16)).foregroundStyle(p.fg3).multilineTextAlignment(.center).padding(40).frame(maxHeight: .infinity) }
                else if v.kind.str == "image", let im = picture(v) { ScrollView { Image(uiImage: im).resizable().scaledToFit().clipShape(.rect(cornerRadius: 12)).padding(16).onTapGesture { Viewer.show(im) } } }
                else if v.blocks.exists { ScrollView { Prose(md: v.blocks).equatable().padding(.horizontal, 20).padding(.vertical, 14) }.environment(\.session, id ?? "") }
                else if let t = v.text.string { Lines(text: t, path: path, at: line) }
                else { Late { Waiting() }.frame(maxHeight: .infinity) }
            }.frame(maxWidth: .infinity)
                .onChange(of: e.exists, initial: true) { _, on in if on, !editing { text = e.original.str; editing = true } else if !on { editing = false } }
                .toolbar {
                    ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(v.name.string ?? String(path.split(separator: "/").last ?? "")).font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle); if let d = v.dir.string, !d.isEmpty { Text(d).font(.ui(12.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.head) } }.frame(maxWidth: 200) }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if editing { Button("Discard", systemImage: "xmark") { act(v.key.str, "discard") }.disabled(e.saving.bool); if e.saving.bool { Waiting(text: "Saving") } else { Button("Save", systemImage: "checkmark") { act(v.key.str, "save", ["text": text]) } } }
                        else {
                            if v.editable.bool { Button("Edit", systemImage: "pencil") { act(v.key.str, "edit") } }
                            Menu {
                                if v.md.bool { Button(v.raw.bool ? "Show formatted" : "Show source", systemImage: "text.alignleft") { act(v.key.str, "raw", ["on": !v.raw.bool]) } }
                                Button("Mention in message", systemImage: "at") { store.act("mention", ["path": path].merging(id.map { ["id": $0] } ?? [:]) { a, _ in a }); nav.back() }
                                Button("Copy path", systemImage: "square.on.square") { act(v.key.str, "copyPath") }
                                if let t = v.text.string { Button("Copy all", systemImage: "doc.on.doc") { UIPasteboard.general.string = t }; ShareLink(item: t) }
                                if let m = v.mac.string { Button("Open on \(m)", systemImage: "arrow.up.forward.app") { act(v.key.str, "editor") } }
                                Button("Refresh", systemImage: "arrow.clockwise") { act(v.key.str, "refresh") }
                            } label: { Image(systemName: "ellipsis") }.accessibilityLabel("File actions")
                        }
                    }
                }
                .safeAreaInset(edge: .bottom) { VStack(spacing: 8) { if let m = e.error.string { Text(m).font(.ui(15)).foregroundStyle(p.danger).padding(12).background(p.card, in: .rect(cornerRadius: 14)) }; ToastView() }.padding(.horizontal, 16) }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline)
    }
}

/// A file's lines, numbered, scrolled to one.
private struct Lines: View {
    var text: String, path: String; var at: Int?
    @Environment(\.p) private var p
    @State private var lines: [String] = []
    @State private var wrap = true
    var body: some View {
        ScrollViewReader { proxy in
            Coloured(code: lines.joined(separator: "\n"), lang: path) { runs in ScrollView { LazyVStack(alignment: .leading, spacing: 0) { ForEach(Array(lines.enumerated()), id: \.offset) { i, l in
                HStack(alignment: .firstTextBaseline, spacing: 10) { Text("\(i + 1)").font(.code(10.5)).foregroundStyle(p.fg4).lineLimit(1).minimumScaleFactor(0.6).frame(width: 34, alignment: .trailing); Text(paint(l, runs.flatMap { $0.indices.contains(i) ? $0[i] : nil }, p, 13)).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading) }
                    .padding(.vertical, 2.5).padding(.trailing, 12).background(at == i + 1 ? p.accentSoft : .clear).id(i + 1)
            } }.padding(.vertical, 10).textSelection(.enabled) } }
                .task(id: text) { lines = text.replacingOccurrences(of: "\t", with: "    ").components(separatedBy: "\n"); if let at { try? await Task.sleep(for: .seconds(0.1)); proxy.scrollTo(at, anchor: .center) } }
        }
    }
}

struct SearchScreen: View {
    let id: String?
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var q = ""
    @State private var flags = Set<String>()
    @State private var search: Live?
    @State private var revision = 0
    @FocusState private var on: Bool

    var body: some View {
        let busy = revision > (search?.v.rev.int ?? 0)
        ProjectMatches(id: id, search: search)
            .safeAreaBar(edge: .top) {
                HStack(spacing: 6) {
                    HStack(spacing: 9) {
                        Image(systemName: "magnifyingglass").foregroundStyle(busy ? p.fg : p.fg3).shine(busy)
                        TextField("Search in project", text: $q.said(ask)).font(.ui(16)).tint(p.accent).focused($on).autocorrectionDisabled().textInputAutocapitalization(.never)
                    }.padding(.horizontal, 14).frame(height: 44).background(p.fill, in: .capsule)
                    flag("Aa", "caseSensitive", "Match case")
                    flag("W", "wholeWord", "Whole word")
                    flag(".*", "regex", "Regular expression")
                }.padding(.horizontal, 14).padding(.vertical, 6)
            }
            .background { Floor() }.navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if search == nil { search = Live("project-search", id.map { ["id": $0] } ?? [:]) }
                on = q.isEmpty
            }
            .toolbar { ToolbarItem(placement: .principal) { Text("Search in project").font(.ui(17, .semibold)).foregroundStyle(p.fg) } }
    }

    private func ask(_ query: String) {
        guard let search else { return }
        revision += 1
        store.tell("search.ask:\(search.id)", ["query": query, "rev": revision, "caseSensitive": flags.contains("caseSensitive"),
            "wholeWord": flags.contains("wholeWord"), "regex": flags.contains("regex")])
    }

    private func flag(_ t: String, _ k: String, _ l: String) -> some View {
        let selected = flags.contains(k)
        return Button {
            if selected { flags.remove(k) } else { flags.insert(k) }
            ask(q)
        } label: {
            Text(t).font(.code(14, .medium)).foregroundStyle(selected ? p.inkFg : p.fg2).frame(width: 40, height: 40).background(selected ? p.ink : .clear, in: .circle)
        }.buttonStyle(.plain).accessibilityLabel(l).accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// The visible rows only depend on an answer. Typing updates the controls above them.
private struct ProjectMatches: View {
    let id: String?
    let search: Live?
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav

    var body: some View {
        let v = search?.v ?? J()
        ScrollView { LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
            if let e = v.error.string { Text(e).font(.ui(15)).foregroundStyle(p.danger).padding(16) }
            ForEach(v.files.list, id: \.path.str) { f in
                Section { ForEach(Array(f.hits.list.enumerated()), id: \.offset) { _, m in
                    Button { nav.go(.file(id, f.path.str, m.line.int, project: v.project.string)) } label: { HStack(alignment: .firstTextBaseline, spacing: 10) { Text("\(m.line.int ?? 0)").font(.code(11)).foregroundStyle(p.fg4).frame(width: 34, alignment: .trailing); Text(hit(m)).lineLimit(2).multilineTextAlignment(.leading); Spacer(minLength: 0) }.padding(.vertical, 6).padding(.trailing, 14).contentShape(.rect) }.buttonStyle(RowPress())
                } } header: { Text(f.path.str).font(.code(13, .medium)).foregroundStyle(p.fg2).lineLimit(1).truncationMode(.head).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).frame(height: 36).background(p.ground) }
            }
            if let l = v.line.string { Text(l).font(.ui(14)).foregroundStyle(p.fg3).padding(16) }
        } }.scrollDismissesKeyboard(.immediately)
    }

    private func hit(_ m: J) -> AttributedString {
        let t = m.preview.text.str; var a = AttributedString(t); a.font = .code(13); a.foregroundColor = p.fg2
        for r in m.preview.ranges.list { if let s = r[0].int, let e = r[1].int, e > s, let x = Range(NSRange(location: s, length: e - s), in: a) { a[x].foregroundColor = p.fg; a[x].backgroundColor = p.warn.opacity(0.28) } }
        return a
    }
}
