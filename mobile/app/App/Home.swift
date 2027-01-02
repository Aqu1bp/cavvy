import SwiftUI

struct Home: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var renaming: J?
    @State private var name = ""
    /// Those picked, while several are being chosen to act on at once.
    @State private var picked: Set<String>?

    private func mine(_ l: J) -> [J] { l.list.filter { store.machine == nil || $0.machine.str == store.machine } }
    private var shownMachines: [J] { store.machines.filter { store.machine == nil || $0["key"].str == store.machine } }

    /// The machines shown here that can't be reached.
    private var away: String? {
        let shown = shownMachines
        if !shown.isEmpty, shown.allSatisfy(\.cut.bool) { return "Waiting for connection" }
        let off = shown.filter { $0.note.str == "Offline" }
        return off.isEmpty ? nil : off.count > 1 ? "\(off.count) machines are offline" : store.machine != nil || store.machines.count < 2 ? "Offline" : "\(off[0].name.str) is offline"
    }

    @ViewBuilder private var empty: some View {
        if away != nil || shownMachines.contains(where: \.cut.bool) {
            Button("Try again") { store.act("refresh") }.buttonStyle(Press(kind: .quiet, wide: false))
        } else {
            let shown = shownMachines
            let note = shown.count == 1 ? shown[0].note.string : nil
            // A different machine can still be offline when this one's list is complete.
            let answered = store.machine == nil ? store.sessions.v.loaded.bool : shown.first?.up.bool == true
            let ready = answered && !shown.contains(where: \.partial.bool)
            Text(note ?? (ready ? "No sessions yet" : "Connecting")).font(.ui(16)).foregroundStyle(p.fg3)
        }
    }

    var body: some View {
        let v = store.sessions.v, l = mine(v.rows)
        // One machine's sessions don't each say it.
        let one = store.machines.count < 2 || store.machine != nil
        let live = l.filter(\.live.bool), days = l.filter { !$0.live.bool }.reduce(into: [(name: String, rows: [J])]()) { a, s in if a.last?.name == s.day.str { a[a.count - 1].rows.append(s) } else { a.append((s.day.str, [s])) } }
        Group {
        // Each its own: a list that gains its bars while it's covered keeps the room it had without them.
        if store.machines.isEmpty { ScrollView { if v.exists { Pairing() } }.scrollBounceBehavior(.basedOnSize) } else {
        List {
            if !live.isEmpty { Section { ForEach(live, id: \.id.str) { s in row(s, one, card: true, first: s.id.str == live[0].id.str) } } }
            ForEach(days, id: \.name) { d in Section { ForEach(d.rows, id: \.id.str) { row($0, one) } } header: { Text(d.name).font(.ui(14.5, .medium)).foregroundStyle(p.fg3).textCase(nil).padding(.leading, 32).padding(.bottom, 4).listRowInsets(.init()) }.listSectionMargins(.horizontal, 0) }
            if l.isEmpty { empty.frame(maxWidth: .infinity).padding(.top, 180).plainRow() }
            more("Snoozed", mine(v.snoozed), one); more("Settled", mine(v.settled), one)
        }
        .listStyle(.insetGrouped).listSectionSpacing(18).contentMargins(.top, 8, for: .scrollContent).scrollContentBackground(.hidden).scrollEdgeEffectStyle(.soft, for: .all).environment(\.defaultMinListRowHeight, 0).environment(\.defaultMinListHeaderHeight, 0)
        .animation(.smooth(duration: 0.45), value: l.map { $0.id.str + $0.status.str + ($0.live.bool ? "+" : "") })
        .refreshable { await store.run("refresh") }
        // Over the list rather than in the bar: the rows at its end stay where they are as one comes and goes.
        .overlay(alignment: .bottom) { ToastView().padding(.horizontal, 16).padding(.bottom, 10) }
        .safeAreaBar(edge: .bottom) {
            Group { if let picked { several(picked) } else { start } }
                .padding(.horizontal, 16).padding(.bottom, 4).background { Fade() }
        }
        }
        }
        .background { Ground(veil: .home) }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                if picked != nil { Button("Cancel") { withAnimation(.smooth) { picked = nil } } } else {
                    Menu {
                        if !store.machines.isEmpty { Button { store.nav.go(.suggested) } label: { MenuLine("Suggested", v.suggested.int.map { "\($0) new" }, "lightbulb") }; Button("Pull requests", icon: "git.request") { store.github("pr", in: store.nav) }; Button("Issues", systemImage: "smallcircle.filled.circle") { store.github("issue", in: store.nav) } }
                        Section { Button("Settings", systemImage: "gearshape") { store.nav.go(.settings) } }
                    } label: { Image(systemName: "line.3.horizontal").overlay(alignment: .topTrailing) { if v.suggested.exists { Circle().fill(p.accent).frame(width: 8, height: 8).offset(x: 6, y: -7).transition(.opacity) } } }.accessibilityLabel("Menu").accessibilityValue(v.suggested.int.map { "\($0) suggested" } ?? "")
                }
            }
            ToolbarItem(placement: .principal) { if picked == nil, !store.machines.isEmpty { machines } else if picked != nil || !v.exists { title(picked.map { $0.isEmpty ? "Select sessions" : "\($0.count) selected" } ?? "All sessions").accessibilityAddTraits(.isHeader) } }
            if picked != nil { ToolbarItem(placement: .topBarTrailing) { let all = l.map(\.id.str); Button(picked == Set(all) ? "None" : "All") { picked = picked == Set(all) ? [] : Set(all) } } }
            else if !store.machines.isEmpty { ToolbarItem(placement: .topBarTrailing) { Button("Search", systemImage: "magnifyingglass") { store.sheet("find") } } }
        }
        .navigationBarTitleDisplayMode(.inline)
        .alert("Rename session", isPresented: .init(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            let id = renaming?.id.str ?? ""
            TextField("Name", text: $name); Button("Cancel", role: .cancel) {}; Button("Suggest one") { store.act("regenerateTitle", ["id": id]) }; Button("Rename") { store.act("rename", ["id": id, "text": name]) }
        }
    }
    private func title(_ t: String) -> some View { Text(t).font(.ui(17, .semibold)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle).contentTransition(.opacity) }

    /// What can be done with those picked: what the desktop's selection offers.
    private func several(_ ids: Set<String>) -> some View {
        func go(_ what: String) { store.act("several", ["what": what, "ids": Array(ids)]); withAnimation(.smooth) { picked = nil } }
        func one(_ t: String, _ i: String, _ c: Color, _ f: @escaping () -> Void) -> some View { Button(action: f) { VStack(spacing: 4) { Image(systemName: i).font(.system(size: 17)); Text(t).font(.ui(12.5, .medium)) }.foregroundStyle(ids.isEmpty ? p.fg4 : c).frame(maxWidth: .infinity).frame(height: 54).contentShape(.rect) }.buttonStyle(.plain) }
        let back = !ids.isEmpty && ids.allSatisfy { store.row($0).settled.bool }
        return HStack(spacing: 0) { one(back ? "Back in play" : "Settle", back ? "arrow.up" : "checkmark.circle", p.fg) { go("settle") }; one("Archive", "archivebox", p.fg) { go("archive") }; one("Delete", "trash", p.danger) { go("delete") } }
            .disabled(ids.isEmpty).padding(.horizontal, 10).pane()
    }

    /// Whose sessions these are, and the way to another machine's.
    private var machines: some View {
        @Bindable var store = store
        let on = store.machines.first { $0["key"].str == store.machine }?.name.str
        return Menu {
            Picker("Machine", selection: $store.machine.animation(.smooth)) {
                Label("All machines", systemImage: "square.stack.3d.up").tag(String?.none)
                ForEach(store.machines, id: \.key.str) { m in Label([m.name.str, m.note.string].compactMap { $0 }.joined(separator: " · "), systemImage: machineIcon(m)).tag(String?.some(m["key"].str)) }
            }
            Button("Add a machine", systemImage: "plus") { store.sheet("add-machine") }
        } label: {
            // Their rows are as they were left: said once, here, not on each.
            VStack(spacing: 1) {
                HStack(spacing: 5) { title(on ?? "All sessions"); Image(systemName: "chevron.down").font(.system(size: 10.5, weight: .bold)).foregroundStyle(p.fg3) }
                if let away { Text(away).font(.ui(12.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle).transition(.opacity) }
            }.frame(maxWidth: 240).contentShape(.rect).animation(.smooth, value: away)
        }.accessibilityLabel(on ?? "Sessions, all machines").accessibilityValue(away ?? "").accessibilityAddTraits(.isHeader)
    }

    /// The message box, where it is in every session: here it starts one.
    private var start: some View {
        Button { store.nav.go(.new) } label: {
            HStack(spacing: 10) {
                Text("What should we work on?").font(.ui(17)).foregroundStyle(p.fg2).lineLimit(1).minimumScaleFactor(0.7)
                Spacer()
                Image(systemName: "plus").font(.system(size: 17, weight: .semibold)).foregroundStyle(p.inkFg).frame(width: 40, height: 40).background(p.ink, in: .circle)
            }.padding(.leading, 22).padding(.trailing, 7).frame(height: 54).contentShape(.capsule)
        }
        .buttonStyle(.plain).pane().accessibilityLabel("New session")
    }

    @ViewBuilder private func more(_ t: String, _ l: [J], _ one: Bool) -> some View {
        if !l.isEmpty { Section { Folded(title: t, count: l.count) { ForEach(l, id: \.id.str) { row($0, one) } } }.listSectionMargins(.horizontal, 0) }
    }

    /// `card`: among what's going on, on a surface of its own.
    private func row(_ s: J, _ one: Bool, card: Bool = false, first: Bool = true) -> some View {
        let running = ["working", "needs"].contains(s.status.str)
        let id = s.id.str, chosen = picked?.contains(id)
        return Button { if let chosen { if chosen { picked?.remove(id) } else { picked?.insert(id) } } else { store.nav.go(.session(id)) } } label: { SessionRow(s: s, one: one, card: card, chosen: chosen).equatable().padding(.horizontal, card ? 0 : 16) }
            .buttonStyle(RowPress(inset: card ? 5 : 0, sides: card ? 0 : 16)).listRowInsets(.init()).listRowBackground(card ? p.card : .clear).listRowSeparator(.hidden)
            // Not the list's own: that one keeps its colour when the look changes.
            .overlay(alignment: .top) { if !first { Rectangle().fill(p.line).frame(height: 0.7).padding(.horizontal, 16).allowsHitTesting(false) } }
            .swipeActions(edge: .trailing, allowsFullSwipe: !running) {
                if !running {
                    Button("Archive", systemImage: "archivebox") { store.act("archive", ["id": s.id.str]) }.tint(p.lineStrong)
                    if !s.noSnooze.bool { Button("Snooze", systemImage: "moon") { store.sheet("snooze", ["id": s.id.str]) }.tint(p.lineStrong) }
                }
                else { Button("Stop", systemImage: "stop.fill") { store.act("stopRow", ["id": s.id.str]) }.tint(p.danger) }
            }
            .swipeActions(edge: .leading) {
                Button(s.pinned.bool ? "Unpin" : "Pin", systemImage: s.pinned.bool ? "pin.slash" : "pin") { store.act("pin", ["id": s.id.str, "on": !s.pinned.bool]) }.tint(p.lineStrong)
            }
            .contextMenu { menu(s, running) }
    }
    @ViewBuilder private func menu(_ s: J, _ running: Bool) -> some View {
        let at: [String: Any] = ["id": s.id.str]
        Button("Select", systemImage: "checkmark.circle.badge.plus") { withAnimation(.smooth) { picked = [s.id.str] } }
        Button("Rename", systemImage: "pencil") { name = s.title.str; renaming = s }
        Button(s.pinned.bool ? "Unpin" : "Pin", systemImage: s.pinned.bool ? "pin.slash" : "pin") { store.act("pin", ["id": s.id.str, "on": !s.pinned.bool]) }
        if s.snoozed.exists { Button("Wake now", systemImage: "sun.max") { store.act("wake", at) } } else if !s.noSnooze.bool { Button("Snooze…", systemImage: "moon") { store.sheet("snooze", at) } }
        if !running && !s.snoozed.exists { Button(s.settled.bool ? "Back in play" : "Settle", systemImage: s.settled.bool ? "arrow.up" : "checkmark.circle") { store.act("settle", ["id": s.id.str, "on": !s.settled.bool]) } }
        Toggle(isOn: .init(get: { s.neverSettle.bool }, set: { store.act("neverSettle", ["id": s.id.str, "on": $0]) })) { Label("Never auto-settle", systemImage: "pin.circle") }
        Button("Fork", icon: "git.fork") { store.perform(J(["fork", at]), in: store.nav) }
        if running { Button("Stop", systemImage: "stop.fill", role: .destructive) { store.act("stopRow", at) } } else { Button("Archive", systemImage: "archivebox") { store.act("archive", at) } }
        Button("Delete", systemImage: "trash", role: .destructive) { store.act("delete", at) }
    }
}
func machineIcon(_ m: J) -> String { m.kind.str == "mac" ? "laptopcomputer" : "server.rack" }

/// Drafts and on-device dictation can be used before pairing.
private struct Pairing: View {
    @Environment(\.p) private var p
    var body: some View {
        VStack(spacing: 12) {
            Mark(size: 58, c: p.fg, dot: p.accent).padding(.bottom, 14)
            Text("Your sessions, here").font(.ui(28, .semibold)).tracking(-0.6).foregroundStyle(p.fg)
            Text("On your Mac, open Cavvy's Settings and choose Phone. Then scan its code.").font(.ui(17)).lineSpacing(3).foregroundStyle(p.fg2).multilineTextAlignment(.center)
            Button("Scan the code") { Store.shared.sheet("pair") }.buttonStyle(Press(kind: .ink, height: 52)).padding(.top, 18)
            Button { Store.shared.nav.go(.new) } label: {
                Label("Draft offline", systemImage: "mic").font(.ui(16, .medium)).frame(minHeight: 44)
            }.foregroundStyle(p.fg)
        }.padding(.horizontal, 34).padding(.top, 150).frame(maxWidth: .infinity)
    }
}

/// Sessions put aside, under a line that opens them.
private struct Folded<C: View>: View {
    let title: String, count: Int
    @ViewBuilder let content: C
    @State private var open = false
    @Environment(\.p) private var p
    var body: some View {
        Button { withAnimation(.smooth(duration: 0.3)) { open.toggle() } } label: { HStack(spacing: 6) { Text(title); Text("\(count)").monospacedDigit(); Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .semibold)).rotationEffect(.degrees(open ? 90 : 0)); Spacer() }.font(.ui(14.5, .medium)).foregroundStyle(p.fg3).padding(.horizontal, 32).frame(height: 40).contentShape(.rect) }.buttonStyle(.plain).plainRow()
        if open { content }
    }
}

extension View {
    func plainRow(insets: CGFloat = 0) -> some View { listRowInsets(.init(top: 0, leading: insets, bottom: 0, trailing: insets)).listRowSeparator(.hidden).listRowBackground(Color.clear) }
}

/// What it is, how it's doing when that's news (else when it last moved), then whose it is and where: the folder and the machine.
struct SessionRow: View, Equatable {
    var s: J; var one = false
    /// It's among what's going on.
    var card = false
    /// Found by searching, or archived: under no heading that says it's pinned.
    var found = false
    /// Picked or not, while several are being chosen.
    var chosen: Bool?
    @Environment(\.p) private var p
    @Environment(\.dynamicTypeSize) private var big
    nonisolated static func == (a: SessionRow, b: SessionRow) -> Bool { a.s == b.s && a.one == b.one && a.card == b.card && a.chosen == b.chosen }
    private var st: String { s.status.str }
    var body: some View {
        let huge = big.isAccessibilitySize
        HStack(spacing: 13) {
            if let chosen { Image(systemName: chosen ? "checkmark.circle.fill" : "circle").font(.system(size: 22)).foregroundStyle(chosen ? p.accent : p.fg4).transition(.move(edge: .leading).combined(with: .opacity)) }
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(s.title.str).font(.ui(17, card ? .medium : .regular)).foregroundStyle(p.fg).lineLimit(huge ? 2 : 1)
                    Spacer(minLength: 0)
                    if !huge { stands }
                }
                if huge { stands }
                HStack(spacing: 7) {
                    AgentMark(agent: s.provider.str, size: 14, named: true)
                    Text(s.making.bool ? "Making its worktree" : [s.project.string, one ? nil : s.short.string].compactMap { $0 }.joined(separator: " · ")).lineLimit(1)
                }.font(.ui(15)).foregroundStyle(p.fg3)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, card ? 13 : 10).frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine).accessibilityAddTraits(chosen == true ? .isSelected : [])
    }
    private var stands: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            // Elsewhere its heading says so.
            if s.pinned.bool, card || found { Image(systemName: "pin.fill").font(.system(size: 10)).foregroundStyle(p.fg3).accessibilityLabel("Pinned") }
            if let o = s.off.string { Text(o).foregroundStyle(p.fg3) }
            else if let w = s.word.string { Text(w).foregroundStyle(st == "needs" ? p.warn : st == "failed" ? p.danger : w == "Stopped" ? p.fg2 : p.ok) }
            else if st != "working", let z = s.snoozed.string { Text(z).foregroundStyle(p.fg3) }
            else if let d = s.at.date { TimelineView(.periodic(from: .now, by: 20)) { t in
                if st == "working" { Text(worked(d, t.date)).foregroundStyle(p.accentText).shine() } else { Text(ago(d, t.date)).foregroundStyle(p.fg3) }
            } }
        }.font(.ui(14.5)).monospacedDigit().lineLimit(1).fixedSize()
    }
    /// By the minute, as the window's row has it.
    private func worked(_ d: Date, _ now: Date) -> String { let m = Int(now.timeIntervalSince(d)) / 60; return m < 1 ? "Working" : "Working \(m < 60 ? "\(m)m" : "\(m / 60)h \(m % 60)m")" }
}

struct ArchivedScreen: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var q = ""
    var body: some View {
        Watch(name: "archived") { v in
            let l = v.rows.list.filter { q.isEmpty || $0.title.str.localizedCaseInsensitiveContains(q) || $0.project.str.localizedCaseInsensitiveContains(q) }
            List {
                ForEach(l, id: \.id.str) { s in
                    Button { store.nav.go(.session(s.id.str)) } label: { SessionRow(s: s, found: true).equatable() }.buttonStyle(RowPress()).plainRow(insets: 4)
                        .swipeActions(edge: .trailing) { Button("Restore", systemImage: "tray.and.arrow.up") { store.act("archive", ["id": s.id.str, "on": false]) }.tint(p.lineStrong) }
                        .contextMenu { Button("Restore", systemImage: "tray.and.arrow.up") { store.act("archive", ["id": s.id.str, "on": false]) }; Button("Delete", systemImage: "trash", role: .destructive) { store.act("delete", ["id": s.id.str]) } }
                }
                if l.isEmpty, v.exists { Text(v.loading.string ?? (q.isEmpty ? "Nothing archived" : "No matches")).font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 160).plainRow() }
            }.listStyle(.plain).scrollContentBackground(.hidden).environment(\.defaultMinListRowHeight, 0).searchable(text: $q, prompt: "Search archived")
        }.background { Floor() }.safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
            .navigationBarTitleDisplayMode(.inline).toolbar { ToolbarItem(placement: .principal) { Text("Archived").font(.ui(17, .semibold)).foregroundStyle(p.fg) } }
    }
}
