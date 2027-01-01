import SwiftUI

// Tasks agents have suggested, as the core says them (mobile/core/src/views/suggested.ts, suggest.ts): the list, one of
// them explained, and what one starts with.

struct SuggestedScreen: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var text = ""
    /// Sections opened that start closed, and closed that start open.
    @State private var turned: Set<String> = []
    /// Those picked, while several are being chosen to act on at once.
    @State private var picked: Set<String>?
    var body: some View {
        Watch(name: "suggested") { v in
            let groups = v.groups.list, sight = groups.filter { open($0, v.searching.bool) }.flatMap(\.rows.list)
            List {
                if !v.sorting.list.isEmpty, picked == nil, !v.searching.bool { sorting(v.sorting.list).plainRow() }
                ForEach(groups, id: \.name.str) { g in
                    Section { if open(g, v.searching.bool) { ForEach(g.rows.list, id: \.key.str) { row($0, led: picked != nil || g.rows.list.contains { $0.n.exists || $0.fresh.bool || $0.done.bool }) } } } header: { head(g, open(g, v.searching.bool), fixed: v.searching.bool) }.listSectionSeparator(.hidden)
                }
                if let e = v.empty.string { Text(e).font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 170).plainRow() }
                else if !v.loaded.bool, !v.error.exists { Late { Waiting() }.frame(maxWidth: .infinity).padding(.top, 170).plainRow() }
                if let t = v.error.string ?? v.silent.string { missed(t).padding(.top, groups.isEmpty && !v.empty.exists ? 170 : 14).plainRow() }
            }
            .listStyle(.plain).scrollContentBackground(.hidden).scrollEdgeEffectStyle(.soft, for: .all).environment(\.defaultMinListRowHeight, 0).environment(\.defaultMinListHeaderHeight, 0)
            .animation(.smooth(duration: 0.35), value: sight.map(\.key.str))
            .refreshable { await store.run("suggested.again") }
            .searchable(text: $text.said { store.tell("suggested.find", ["text": $0]) }, prompt: "Search").textInputAutocapitalization(.never).autocorrectionDisabled()
            .overlay(alignment: .bottom) { ToastView().padding(.horizontal, 16).padding(.bottom, 10) }
            .safeAreaBar(edge: .bottom) { if let on = picked { several(sight.filter { on.contains($0.key.str) }).padding(.horizontal, 16).padding(.bottom, 4).background { Fade() } } }
            .navigationBarBackButtonHidden(picked != nil)
            .toolbar {
                if picked != nil { ToolbarItem(placement: .topBarLeading) { Button("Cancel") { withAnimation(.smooth) { picked = nil } } } }
                ToolbarItem(placement: .principal) { heading(v, sight) }
                ToolbarItem(placement: .topBarTrailing) {
                    if picked != nil { let all = Set(sight.map(\.key.str)); Button(picked == all ? "None" : "All") { picked = picked == all ? [] : all } }
                    else if v.sort.bool { Button("Sort", systemImage: "arrow.up.arrow.down") { store.sheet("suggested-sort") } }
                }
            }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline)
    }
    private func open(_ g: J, _ searching: Bool) -> Bool { searching || g.folds.bool == turned.contains(g.name.str) }

    /// The sessions putting them in order, as the sessions list has what's going on.
    private func sorting(_ l: [J]) -> some View {
        VStack(spacing: 0) { ForEach(Array(l.enumerated()), id: \.element.id.str) { i, s in
            Button { nav.go(.session(s.id.str)) } label: { SessionRow(s: s, card: true).equatable() }.buttonStyle(RowPress(inset: 5, sides: 0))
                .overlay(alignment: .top) { if i > 0 { Rectangle().fill(p.line).frame(height: 0.7).padding(.horizontal, 16).allowsHitTesting(false) } }
        } }.background(p.card, in: .rect(cornerRadius: 26)).padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 8)
    }

    /// What isn't in the list, after what is.
    private func missed(_ t: String) -> some View {
        HStack(spacing: 6) { Text(t).foregroundStyle(p.fg3).lineLimit(2); Button("Try again") { store.act("suggested.again") }.buttonStyle(.plain).fontWeight(.medium).foregroundStyle(p.accentText).fixedSize() }.font(.ui(14.5)).padding(.horizontal, 20).padding(.vertical, 10).frame(maxWidth: .infinity)
    }

    @ViewBuilder private func heading(_ v: J, _ sight: [J]) -> some View {
        let t = { (s: String) in Text(s).font(.ui(17, .semibold)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle) }
        if let picked { let n = sight.count { picked.contains($0.key.str) }; t(n == 0 ? "Select tasks" : "\(n) selected").accessibilityAddTraits(.isHeader) }
        else if v.projects.list.isEmpty { t("Suggested").accessibilityAddTraits(.isHeader) }
        else {
            Menu {
                Button { store.act("suggested.project") } label: { MenuLine("All projects", nil, v.project.exists ? nil : "checkmark") }
                ForEach(v.projects.list, id: \.key.str) { x in Button { store.act("suggested.project", ["key": x["key"].str]) } label: { MenuLine("\(x.name.str) · \(x.n.int ?? 0)", x.on.string, x["key"].str == v.project["key"].string ? "checkmark" : nil) } }
            } label: { HStack(spacing: 5) { t(v.project.name.string ?? "Suggested"); Image(systemName: "chevron.down").font(.system(size: 10.5, weight: .bold)).foregroundStyle(p.fg3) }.frame(maxWidth: 230).contentShape(.rect) }.accessibilityLabel(v.project.name.string ?? "Suggested, all projects").accessibilityAddTraits(.isHeader)
        }
    }

    private func head(_ g: J, _ open: Bool, fixed: Bool) -> some View {
        HStack(spacing: 0) {
            Button { withAnimation(.smooth(duration: 0.3)) { _ = turned.remove(g.name.str) ?? { turned.insert(g.name.str); return nil }() } } label: {
                HStack(spacing: 6) { Text(g.name.str); Text("\(g.rows.list.count)").foregroundStyle(p.fg4).monospacedDigit(); if !fixed { Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(p.fg4).rotationEffect(.degrees(open ? 90 : 0)) }; Spacer(minLength: 0) }.font(.ui(14.5, .medium)).foregroundStyle(p.fg3).frame(height: 40).contentShape(.rect)
            }.buttonStyle(.plain).allowsHitTesting(!fixed).accessibilityAddTraits(.isHeader).accessibilityValue(open ? "Open" : "Closed")
            if g.done.bool, picked == nil { Button("Dismiss all") { store.act("suggested.dismiss", ["keys": g.rows.list.map(\.key.str)]) }.buttonStyle(.plain).font(.ui(14.5, .medium)).foregroundStyle(p.accentText) }
        }.textCase(nil).padding(.horizontal, 32).padding(.top, 6).listRowInsets(.init())
    }

    private func row(_ r: J, led: Bool) -> some View {
        let key = r["key"].str, on = picked?.contains(key)
        return Button { if let on { if on { picked?.remove(key) } else { picked?.insert(key) } } else { nav.go(.task(key)) } } label: { SuggestedRow(r: r, chosen: on, led: led).equatable() }
            .buttonStyle(RowPress()).plainRow(insets: 16)
            .swipeActions(edge: .trailing) { Button("Dismiss", systemImage: "xmark") { store.act("suggested.dismiss", ["keys": [key]]) }.tint(p.lineStrong) }
            .contextMenu {
                Button("Select", systemImage: "checkmark.circle.badge.plus") { withAnimation(.smooth) { picked = [key] } }
                Button("Ask", systemImage: "bubble") { ask([key], r.project.str) }
                Button("Dismiss", systemImage: "xmark") { store.act("suggested.dismiss", ["keys": [key]]) }
            }
    }
    private func ask(_ keys: [String], _ project: String) { store.perform(J(["suggested.ask", ["keys": keys, "project": project]]), in: nav) }

    /// What can be done with those picked.
    private func several(_ l: [J]) -> some View {
        let keys = l.map(\.key.str), project = l.first?.project.str ?? "", apart = Set(l.map(\.project.str)).count > 1
        func done() { withAnimation(.smooth) { picked = nil } }
        func one(_ t: String, _ i: String, _ off: Bool, _ f: @escaping () -> Void) -> some View { Button(action: f) { VStack(spacing: 4) { Image(systemName: i).font(.system(size: 17)); Text(t).font(.ui(12.5, .medium)) }.foregroundStyle(off ? p.fg4 : p.fg).frame(maxWidth: .infinity).frame(height: 54).contentShape(.rect) }.buttonStyle(.plain).disabled(off) }
        return VStack(spacing: 0) {
            if apart { Text("Pick tasks from one project").font(.ui(13.5)).foregroundStyle(p.fg3).padding(.top, 10) }
            HStack(spacing: 0) {
                one("Dismiss", "xmark", l.isEmpty) { store.act("suggested.dismiss", ["keys": keys]); done() }
                one("Ask", "bubble", l.isEmpty || apart) { done(); ask(keys, project) }
                one(l.count > 1 ? "Start as one" : "Start", "play", l.isEmpty || apart) {
                    if l.count == 1 { done(); nav.go(.task(keys[0])); return }
                    Task { let r = await store.run("suggested.together", ["keys": keys, "project": project]); if let s = r.session.string { done(); store.sheet("suggestion", ["session": s, "task": r.task.str, "page": true]) } }
                }
            }
        }.padding(.horizontal, 10).pane()
    }
}

/// Its place in the list, what goes wrong, and what it's about.
private struct SuggestedRow: View, Equatable {
    var r: J; var chosen: Bool?
    /// Its group has marks before its titles.
    var led = true
    @Environment(\.p) private var p
    nonisolated static func == (a: SuggestedRow, b: SuggestedRow) -> Bool { a.r == b.r && a.chosen == b.chosen && a.led == b.led }
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            if led { Group {
                if let chosen { Image(systemName: chosen ? "checkmark.circle.fill" : "circle").font(.system(size: 19)).foregroundStyle(chosen ? p.accent : p.fg4) }
                else if let n = r.n.int { Text("\(n)").font(.ui(14.5, .medium)).monospacedDigit().foregroundStyle(p.fg3) }
                else if r.done.bool { Image(systemName: "checkmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg3) }
                else { Circle().fill(r.fresh.bool ? p.accent : .clear).frame(width: 7, height: 7).alignmentGuide(.firstTextBaseline) { $0[.bottom] + 2 }.accessibilityLabel(r.fresh.bool ? "New" : "") }
            }.frame(width: 24) }
            VStack(alignment: .leading, spacing: 4) {
                Text(r.title.str).font(.ui(16.5)).foregroundStyle(r.done.bool ? p.fg2 : p.fg).lineLimit(3).multilineTextAlignment(.leading)
                HStack(spacing: 6) {
                    if r.kind.exists { SuggestedKind(k: r.kind, size: 14); Text("·") }
                    Text([r.sub.string, r.at.date.map { ago($0) }].compactMap { $0 }.joined(separator: " · ")).lineLimit(1)
                }.font(.ui(14)).foregroundStyle(p.fg3)
            }
            Spacer(minLength: 0)
        }.padding(.horizontal, led ? 10 : 16).padding(.vertical, 10).contentShape(.rect).accessibilityElement(children: .combine).accessibilityAddTraits(chosen == true ? .isSelected : [])
    }
}
private struct SuggestedKind: View {
    var k: J; var size: CGFloat
    @Environment(\.p) private var p
    var body: some View { HStack(spacing: 5) { Image(systemName: k.icon.str).font(.system(size: size - 1.5, weight: .medium)).accessibilityHidden(true); Text(k.label.str).font(.ui(size, .medium)).lineLimit(1) }.foregroundStyle(k.tone.exists ? p.tone(k.tone.str) : p.fg3).fixedSize() }
}

/// One of them, in plain words, and what it starts with.
struct SuggestedTask: View {
    let key: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    var body: some View {
        Watch(name: "suggested-task", params: ["key": key]) { v in
            Group { if v.gone.bool { Text("It isn't waiting any more.").font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, maxHeight: .infinity) } else if v.task.exists { SuggestionForm(session: v.session.str, task: v.task.str, page: true, folded: true, off: v.off.bool) { said(v) } more: { going in
                Button("Dismiss") { store.act("suggested.dismiss", ["keys": [key]]); nav.back() }.buttonStyle(Press(kind: .quiet, height: 50)).disabled(going || v.off.bool)
                Button("Ask") { store.perform(J(["suggested.ask", ["keys": [key], "project": v.project.str]]), in: nav) }.buttonStyle(Press(kind: .quiet, height: 50)).disabled(going || v.off.bool)
            } } else { Late { Waiting() }.frame(maxWidth: .infinity, maxHeight: .infinity) } }
        }.background { Floor() }.navigationBarTitleDisplayMode(.inline)
    }
    private func said(_ v: J) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if v.kind.exists { SuggestedKind(k: v.kind, size: 14.5) }
            Text(v.title.str).font(.ui(24, .semibold)).tracking(-0.4).foregroundStyle(p.fg).accessibilityAddTraits(.isHeader)
            if let d = v.done.string { para(d) }
            if let t = v.text.string, !t.isEmpty { para(t) }
            if let e = v.problem.string { Text(e).font(.ui(15.5)).foregroundStyle(p.danger) }
            if let t = v.when.string { part("When you'd notice"); para(t) }
            if let t = v.sure.string { part("How sure we are"); para(t) }
            part("Found in")
            Button { store.show(v.session.str) } label: { HStack(spacing: 6) { Text(v.from.str).foregroundStyle(p.accentText).lineLimit(1); Text(v.at.date.map { "· \(ago($0))" } ?? "").foregroundStyle(p.fg3).fixedSize() }.font(.ui(16.5)).frame(minHeight: 32).contentShape(.rect) }.buttonStyle(.plain).accessibilityHint("Opens the session")
        }.textSelection(.enabled)
    }
    private func part(_ t: String) -> some View { Text(t).font(.ui(14, .medium)).foregroundStyle(p.fg3).padding(.top, 10).accessibilityAddTraits(.isHeader) }
    private func para(_ t: String) -> some View { Text(t).font(.ui(16.5)).lineSpacing(4).foregroundStyle(p.fg2).fixedSize(horizontal: false, vertical: true) }
}

/// A task's card from its chat, or several as one, to look over and start.
struct SuggestionEditor: View {
    var session: String, task: String, page = false
    var body: some View { SuggestionForm(session: session, task: task, page: page) { EmptyView() } more: { _ in EmptyView() }.navigationTitle(page ? "Start as one session" : "Suggested task") }
}

/// What a task starts with, all of it to change, and Start. Gone from the screen once it has started.
private struct SuggestionForm<Top: View, More: View>: View {
    var session: String, task: String, page = false
    /// Its instructions wait under a line, what's above them having said it.
    var folded = false
    /// It isn't there to start: answered elsewhere, or its machine is away.
    var off = false
    @ViewBuilder var top: Top
    @ViewBuilder var more: (Bool) -> More
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var title = ""
    @State private var prompt = ""
    @State private var filled = false
    @State private var reading = false
    @FocusState private var typing: Bool
    private var at: [String: Any] { ["id": session, "task": task] }
    private func edit(_ patch: [String: Any]) { store.tell("suggest.edit", at.merging(["patch": patch]) { a, _ in a }) }
    var body: some View {
        Watch(name: "suggestion", params: at, key: task) { r in
            let going = r.starting.bool
            ScrollView { VStack(alignment: .leading, spacing: 22) {
                top
                if r.exists {
                    if folded { Button { withAnimation(.smooth(duration: 0.3)) { reading.toggle() } } label: { HStack(spacing: 6) { Text("Instructions"); Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(p.fg3).rotationEffect(.degrees(reading ? 90 : 0)); Spacer(minLength: 0) }.font(.ui(16.5, .medium)).foregroundStyle(p.fg).frame(minHeight: 32).contentShape(.rect) }.buttonStyle(.plain).accessibilityValue(reading ? "Open" : "Closed") }
                    else { TextField("Title", text: $title.said { edit(["title": $0]) }, axis: .vertical).focused($typing).font(.ui(22, .semibold)).foregroundStyle(p.fg).tint(p.accent) }
                    if !folded || reading { TextField("What to do", text: $prompt.said { edit(["prompt": $0]) }, axis: .vertical).focused($typing).font(.ui(16.5)).lineSpacing(4).foregroundStyle(p.fg).tint(p.accent).lineLimit(folded ? 4...60 : 4...12).padding(14).background(p.fill, in: .rect(cornerRadius: 18, style: .continuous)) }
                    options(r).simultaneousGesture(TapGesture().onEnded { typing = false })
                }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(22).background { Color.clear.contentShape(.rect).onTapGesture { typing = false } }.disabled(going) }
                .scrollDismissesKeyboard(.interactively).scrollEdgeEffectStyle(.soft, for: .all).background { Floor() }
                .onChange(of: r.title.exists, initial: true) { _, on in if on, !filled { title = r.title.str; prompt = r.prompt.str; filled = true } }
                .onChange(of: r.state.str) { _, s in if s == "started" || s == "dismissed" { nav.back() } }
                .safeAreaBar(edge: .bottom) { VStack(spacing: 10) {
                    ToastView()
                    if let m = r.message.string ?? (going ? nil : r.blocked.string) { Text(m).font(.ui(14.5)).foregroundStyle(r.message.exists ? p.danger : p.fg3).multilineTextAlignment(.center) }
                    // The keyboard leaves little room: it's for the text.
                    if !typing { HStack(spacing: 8) {
                        more(going)
                        Button { store.act("suggest.start", at.merging(["page": page]) { a, _ in a }) } label: { Text(going ? "Starting" : r.retry.bool ? "Try again" : "Start").shine(going) }.buttonStyle(Press(kind: .ink, height: 50)).disabled(!r.exists || going || off || r.blocked.exists)
                    } }
                }.padding(.horizontal, 16).padding(.bottom, 6).background { if folded { Fade() } } }
        }
    }
    private func options(_ r: J) -> some View {
        VStack(spacing: 0) {
            if store.machines.count > 1 { SetRow(l: "Runs on", v: r.box.str) { ForEach(store.machines, id: \.key.str) { m in Button { edit(["on": m["key"].str]) } label: { MenuLine(m.name.str, m.note.string, m["key"].str == r.on.str ? "checkmark" : nil) }.disabled(!m.up.bool) } }; line }
            Button { store.act("suggest.folder", at) } label: { SetRow<EmptyView>.face("Folder", r.folder.string ?? "Choose a folder", p) }.buttonStyle(.plain); line
            ModelRows(r: r) { edit([$0: $1]) }
            if !r.none.bool { line; Toggle(isOn: .init(get: { r.worktree.bool }, set: { edit(["worktree": $0]) })) { Text("New worktree").font(.ui(17)).foregroundStyle(p.fg) }.tint(p.ok).frame(minHeight: 52) }
        }
    }
    private var line: some View { Rectangle().fill(p.line).frame(height: 1) }
}

/// A line whose value is picked from a menu.
private struct SetRow<C: View>: View {
    var l: String, v: String
    @ViewBuilder var c: C
    @Environment(\.p) private var p
    var body: some View { Menu { c } label: { Self.face(l, v, p) } }
    static func face(_ l: String, _ v: String, _ p: Palette) -> some View { HStack { Text(l).font(.ui(17)).foregroundStyle(p.fg); Spacer(); Text(v).font(.ui(16)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle); Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold)).foregroundStyle(p.fg4) }.frame(minHeight: 52).contentShape(.rect) }
}
private struct ModelRows: View {
    var r: J; var pick: (String, String) -> Void
    @Environment(\.p) private var p
    var body: some View {
        SetRow(l: "Model", v: r.model.string ?? "") { ForEach(r.groups.list, id: \.provider.str) { g in Menu(g.name.str) { ForEach(g.models.list, id: \.ref.str) { m in Button { pick("model", m.ref.str) } label: { MenuLine(m.name.str, nil, m.on.bool ? "checkmark" : nil) } } } } }
        if !r.efforts.list.isEmpty { Rectangle().fill(p.line).frame(height: 1); SetRow(l: "Effort", v: r.effortName.string ?? "") { ForEach(r.efforts.list, id: \.id.str) { e in Button { pick("effort", e.id.str) } label: { MenuLine(e.name.str, nil, e.on.bool ? "checkmark" : nil) } } } }
    }
}

/// An agent to go over them, on a model picked here.
struct SuggestedSort: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    var body: some View {
        Watch(name: "suggested-sort") { v in
            ScrollView { VStack(alignment: .leading, spacing: 18) {
                Text("An agent checks each one in the code and puts the most important first.").font(.ui(16.5)).lineSpacing(3).foregroundStyle(p.fg2)
                VStack(spacing: 0) { ModelRows(r: v) { store.act("suggested.sortOn", [$0: $1]) } }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 22).padding(.top, 8) }.background { Floor() }.navigationTitle(v.title.str)
                .safeAreaBar(edge: .bottom) { VStack(spacing: 10) {
                    ToastView()
                    Button { store.act("suggested.sort", ["keys": v["keys"].strings, "model": v.ref.str].merging(v.effort.string.map { ["effort": $0] } ?? [:]) { a, _ in a }); nav.back() } label: { Text(v.yes.string ?? "Sort") }.buttonStyle(Press(kind: .ink, height: 50)).disabled(!v.model.exists)
                }.padding(.horizontal, 16).padding(.bottom, 6) }
        }
    }
}
