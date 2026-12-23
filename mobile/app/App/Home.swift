import SwiftUI

struct Home: View {
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var renaming: J?
    @State private var name = ""
    @State private var sift = Sift.all
    /// Those picked, while several are being chosen to act on at once.
    @State private var picked: Set<String>?

    private func mine(_ l: J) -> [J] { l.list.filter { store.machine == nil || $0.machine.str == store.machine } }

    /// The machines shown here that can't be reached.
    private var away: String? {
        let off = store.machines.filter { $0.note.str == "Offline" && (store.machine == nil || $0["key"].str == store.machine) }
        return off.isEmpty ? nil : off.count > 2 ? "\(off.count) machines are offline" : "\(off.map(\.name.str).joined(separator: " and ")) \(off.count == 1 ? "is" : "are") offline"
    }

    var body: some View {
        let v = store.sessions.v, all = mine(v.rows), l = all.filter(sift.has), one = store.machines.count < 2
        Group {
        // Each its own: a list that gains its bars while it's covered keeps the room it had without them.
        if store.machines.isEmpty { ScrollView { if v.exists { Pairing() } }.scrollBounceBehavior(.basedOnSize) } else {
        List {
            ForEach(l, id: \.id.str) { row($0, one) }
            if l.isEmpty { Text(v.loaded.bool ? sift.none : "Connecting").font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 180).plainRow() }
            if sift == .all { more("Snoozed", mine(v.snoozed), one); more("Settled", mine(v.settled), one) }
        }
        .listStyle(.plain).scrollContentBackground(.hidden).scrollEdgeEffectStyle(.soft, for: .all).environment(\.defaultMinListRowHeight, 0)
        .animation(.smooth(duration: 0.45), value: l.map { $0.id.str + $0.status.str })
        .safeAreaBar(edge: .top) {
            VStack(alignment: .leading, spacing: 0) {
                FilterPills(on: $sift, rows: all)
                // Their rows are as they were left: said once, not on each. In the bar: a list keeps its place as a row comes in over its first, out of sight.
                if let away { Text(away).font(.ui(14)).foregroundStyle(p.fg3).lineLimit(1).padding(.horizontal, 18).padding(.vertical, 6).transition(.opacity) }
            }.animation(.smooth, value: away)
        }
        .refreshable { await store.run("refresh") }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 10) { ToastView(); if let picked { several(picked) } else { start } }.padding(.horizontal, 16).padding(.bottom, 4).background { Fade() }
        }
        }
        }
        .background { Ground(veil: .home) }
        .toolbar {
            if !store.machines.isEmpty { ToolbarItem(placement: .topBarLeading) { if picked != nil { Button("Cancel") { withAnimation(.smooth) { picked = nil } } } else { machines } } }
            ToolbarItem(placement: .principal) { Text(picked.map { $0.isEmpty ? "Select sessions" : "\($0.count) selected" } ?? store.machines.first { $0["key"].str == store.machine }?.name.str ?? "Sessions").font(.ui(17, .semibold)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle).frame(maxWidth: 190).contentTransition(.opacity).accessibilityAddTraits(.isHeader) }
            if picked == nil { ToolbarItemGroup(placement: .topBarTrailing) {
                if !store.machines.isEmpty { Button("Search", systemImage: "magnifyingglass") { store.sheet("find") } }
                Menu {
                    if !store.machines.isEmpty { Button("Pull requests", systemImage: "arrow.triangle.pull") { store.github("pr", in: store.nav) }; Button("Issues", systemImage: "smallcircle.filled.circle") { store.github("issue", in: store.nav) } }
                    Section { Button("Settings", systemImage: "gearshape") { store.nav.go(.settings) } }
                } label: { Image(systemName: "ellipsis") }.accessibilityLabel("More")
            } } else { ToolbarItem(placement: .topBarTrailing) { let all = l.map(\.id.str); Button(picked == Set(all) ? "None" : "All") { picked = picked == Set(all) ? [] : Set(all) } } }
        }
        .navigationBarTitleDisplayMode(.inline)
        .alert("Rename session", isPresented: .init(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            let id = renaming?.id.str ?? ""
            TextField("Name", text: $name); Button("Cancel", role: .cancel) {}; Button("Suggest one") { store.act("regenerateTitle", ["id": id]) }; Button("Rename") { store.act("rename", ["id": id, "text": name]) }
        }
    }

    /// What can be done with those picked: what the desktop's selection offers.
    private func several(_ ids: Set<String>) -> some View {
        func go(_ what: String) { store.act("several", ["what": what, "ids": Array(ids)]); withAnimation(.smooth) { picked = nil } }
        func one(_ t: String, _ i: String, _ c: Color, _ f: @escaping () -> Void) -> some View { Button(action: f) { VStack(spacing: 4) { Image(systemName: i).font(.system(size: 17)); Text(t).font(.ui(12.5, .medium)) }.foregroundStyle(ids.isEmpty ? p.fg4 : c).frame(maxWidth: .infinity).frame(height: 54).contentShape(.rect) }.buttonStyle(.plain) }
        let back = !ids.isEmpty && ids.allSatisfy { store.row($0).settled.bool }
        return HStack(spacing: 0) { one(back ? "Back in play" : "Settle", back ? "arrow.up" : "checkmark.circle", p.fg) { go("settle") }; one("Archive", "archivebox", p.fg) { go("archive") }; one("Delete", "trash", p.danger) { go("delete") } }
            .disabled(ids.isEmpty).padding(.horizontal, 10).pane()
    }

    private var machines: some View {
        @Bindable var store = store
        let off = store.machines.contains { !$0.up.bool }
        return Menu {
            Picker("Machine", selection: $store.machine.animation(.smooth)) {
                Label("All machines", systemImage: "square.stack.3d.up").tag(String?.none)
                ForEach(store.machines, id: \.key.str) { m in Label([m.name.str, m.note.string].compactMap { $0 }.joined(separator: " · "), systemImage: machineIcon(m)).tag(String?.some(m["key"].str)) }
            }
            Button("Add a machine", systemImage: "plus") { store.sheet("pair") }
        } label: {
            HStack(spacing: 8) { Mark(size: 19, c: p.fg, dot: off ? p.fg4 : p.accent); Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(p.fg3) }.padding(.horizontal, 4)
        }.accessibilityLabel(store.machine == nil ? "All machines" : "One machine")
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
        if !l.isEmpty {
            Folded(title: t, count: l.count) { ForEach(l, id: \.id.str) { row($0, one) } }
        }
    }

    private func row(_ s: J, _ one: Bool) -> some View {
        let running = ["working", "needs"].contains(s.status.str)
        let id = s.id.str, chosen = picked?.contains(id)
        return Button { if let chosen { if chosen { picked?.remove(id) } else { picked?.insert(id) } } else { store.nav.go(.session(id)) } } label: { SessionRow(s: s, one: one, chosen: chosen).equatable() }
            .buttonStyle(RowPress()).plainRow(insets: 10)
            .swipeActions(edge: .trailing, allowsFullSwipe: !running) {
                if !running { Button("Archive", systemImage: "archivebox") { store.act("archive", ["id": s.id.str]) }.tint(p.lineStrong); Button("Snooze", systemImage: "moon") { store.sheet("snooze", ["id": s.id.str]) }.tint(p.lineStrong) }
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
        if s.snoozed.exists { Button("Wake now", systemImage: "sun.max") { store.act("wake", at) } } else if s.status.str != "needs" { Button("Snooze…", systemImage: "moon") { store.sheet("snooze", at) } }
        if !running && !s.snoozed.exists { Button(s.settled.bool ? "Back in play" : "Settle", systemImage: s.settled.bool ? "arrow.up" : "checkmark.circle") { store.act("settle", ["id": s.id.str, "on": !s.settled.bool]) } }
        Toggle(isOn: .init(get: { s.neverSettle.bool }, set: { store.act("neverSettle", ["id": s.id.str, "on": $0]) })) { Label("Never auto-settle", systemImage: "pin.circle") }
        Button("Fork", systemImage: "arrow.triangle.branch") { store.perform(J(["fork", at]), in: store.nav) }
        if running { Button("Stop", systemImage: "stop.fill", role: .destructive) { store.act("stopRow", at) } } else { Button("Archive", systemImage: "archivebox") { store.act("archive", at) } }
        Button("Delete", systemImage: "trash", role: .destructive) { store.act("delete", at) }
    }
}
func machineIcon(_ m: J) -> String { m.kind.str == "mac" ? "laptopcomputer" : "server.rack" }

/// Before anything's connected: the one thing to do.
private struct Pairing: View {
    @Environment(\.p) private var p
    var body: some View {
        VStack(spacing: 12) {
            Mark(size: 58, c: p.fg, dot: p.accent).padding(.bottom, 14)
            Text("Your sessions, here").font(.ui(28, .semibold)).tracking(-0.6).foregroundStyle(p.fg)
            Text("On your Mac, open Cavvy's Settings and choose Phone. Then scan its code.").font(.ui(17)).lineSpacing(3).foregroundStyle(p.fg2).multilineTextAlignment(.center)
            Button("Scan the code") { Store.shared.sheet("pair") }.buttonStyle(Press(kind: .ink, height: 52)).padding(.top, 18)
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
        Button { withAnimation(.smooth(duration: 0.3)) { open.toggle() } } label: { HStack(spacing: 7) { Text(title); Text("\(count)").monospacedDigit(); Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .semibold)).rotationEffect(.degrees(open ? 90 : 0)); Spacer() }.font(.ui(15)).foregroundStyle(p.fg3).padding(.horizontal, 18).frame(height: 46).contentShape(.rect) }.buttonStyle(.plain).plainRow()
        if open { content }
    }
}

extension View {
    func plainRow(insets: CGFloat = 0) -> some View { listRowInsets(.init(top: 0, leading: insets, bottom: 0, trailing: insets)).listRowSeparator(.hidden).listRowBackground(Color.clear) }
}

enum Sift: CaseIterable, Identifiable {
    case all, needs, working, done
    var id: Self { self }
    var name: String { switch self { case .all: "All"; case .needs: "Needs you"; case .working: "Working"; case .done: "Finished" } }
    var none: String { switch self { case .all: "No sessions yet"; case .needs: "Nothing needs you"; case .working: "Nothing is working"; case .done: "Nothing new has finished" } }
    /// Which of these it's under is the core's to say.
    func has(_ s: J) -> Bool { switch self { case .all: true; case .needs: s["in"].str == "needs"; case .working: s["in"].str == "working"; case .done: s["in"].str == "done" } }
}

struct FilterPills: View {
    @Binding var on: Sift
    var rows: [J]
    @Environment(\.p) private var p
    /// Not a row that scrolls: in a bar at the top, iOS 27.2 pushes one down by the bar over it.
    var body: some View {
        ViewThatFits(in: .horizontal) { pills(Sift.allCases); VStack(alignment: .leading, spacing: 7) { pills([.all, .needs]); pills([.working, .done]) }; VStack(alignment: .leading, spacing: 7) { ForEach(Sift.allCases) { pills([$0]) } } }
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.top, 6).padding(.bottom, 10)
    }
    private func pills(_ l: [Sift]) -> some View {
            HStack(spacing: 7) { ForEach(l) { f in
                let n = rows.count { f.has($0) }
                Button { withAnimation(.smooth(duration: 0.3)) { on = f } } label: {
                    HStack(spacing: 5) {
                        Text(f.name).foregroundStyle(on == f ? p.inkFg : p.fg)
                        if f != .all, n > 0 { Text("\(n)").monospacedDigit().foregroundStyle(on == f ? p.inkFg.opacity(0.65) : f == .needs ? p.warn : p.fg3).contentTransition(.numericText()) }
                    }.lineLimit(1).fixedSize().font(.ui(14.5, .medium)).padding(.horizontal, 12).padding(.vertical, 5).frame(minHeight: 36).background(on == f ? p.ink : .clear, in: .capsule).contentShape(.capsule)
                }.buttonStyle(.plain).pane(when: on != f).accessibilityAddTraits(on == f ? .isSelected : [])
            } }
    }
}

/// Whose it is, what it is, and where: the folder and the machine. The ring says how it stands; with Differentiate Without Color on, a mark does too.
struct SessionRow: View, Equatable {
    var s: J; var one = false
    /// Picked or not, while several are being chosen.
    var chosen: Bool?
    @Environment(\.p) private var p
    @Environment(\.dynamicTypeSize) private var big
    @Environment(\.accessibilityDifferentiateWithoutColor) private var shapes
    nonisolated static func == (a: SessionRow, b: SessionRow) -> Bool { a.s == b.s && a.one == b.one && a.chosen == b.chosen }
    private var st: String { s.status.str }
    private var fresh: Bool { s.fresh.bool }
    private var ring: Color { if s.off.exists { return .clear }; return switch st { case "needs": p.warn; case "working": p.working.opacity(0.7); case "failed": p.danger; default: fresh ? p.ok : .clear } }
    private var stands: String { switch st { case "needs": "Needs you. \(s.ask.str)"; case "working": "Working"; case "failed": "Failed"; default: fresh ? "Finished" : "" } }
    private var quiet: Bool { ring == .clear }
    private var place: String { [s.project.string, one ? nil : s.on.string, s.off.string].compactMap { $0 }.joined(separator: " · ") }
    var body: some View {
        HStack(spacing: 13) {
            if let chosen { Image(systemName: chosen ? "checkmark.circle.fill" : "circle").font(.system(size: 22)).foregroundStyle(chosen ? p.accent : p.fg4).transition(.move(edge: .leading).combined(with: .opacity)) }
            AgentMark(agent: s.provider.str, size: 21, named: true).opacity(quiet ? 0.6 : 1).frame(width: 44, height: 44).background(p.fill, in: .circle)
                .overlay { Circle().strokeBorder(ring, lineWidth: 1.75) }
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(s.title.str).font(.ui(17, quiet ? .regular : .medium)).foregroundStyle(quiet ? p.fg2 : p.fg).lineLimit(big.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                    if s.pinned.bool { Image(systemName: "pin.fill").font(.system(size: 10)).foregroundStyle(p.fg3).accessibilityLabel("Pinned") }
                    if shapes { mark.alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 6 } }
                    if let z = s.snoozed.string { Text(z).font(.ui(14)).foregroundStyle(p.fg3) }
                    else if let d = s.at.date { TimelineView(.periodic(from: .now, by: 20)) { t in Text(ago(d, t.date)).font(.ui(14)).monospacedDigit().foregroundStyle(p.fg3) } }
                }
                HStack(spacing: 8) { Text(s.making.bool ? "Making its worktree" : place).lineLimit(1); if let n = s.suggested.string { Text(n).foregroundStyle(p.accentText).lineLimit(1).fixedSize() } }.font(.ui(15)).foregroundStyle(p.fg3)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 11).frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine).accessibilityValue(stands).accessibilityAddTraits(chosen == true ? .isSelected : [])
    }
    @ViewBuilder private var mark: some View {
        switch st {
        case "needs": Image(systemName: "exclamationmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.warn)
        case "working": Image(systemName: "circle.fill").font(.system(size: 7)).foregroundStyle(p.working)
        case "failed": Image(systemName: "xmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.danger)
        default: if fresh { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.ok) }
        }
    }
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
                    Button { store.nav.go(.session(s.id.str)) } label: { SessionRow(s: s).equatable() }.buttonStyle(RowPress()).plainRow(insets: 10)
                        .swipeActions(edge: .trailing) { Button("Restore", systemImage: "tray.and.arrow.up") { store.act("archive", ["id": s.id.str, "on": false]) }.tint(p.lineStrong) }
                        .contextMenu { Button("Restore", systemImage: "tray.and.arrow.up") { store.act("archive", ["id": s.id.str, "on": false]) }; Button("Delete", systemImage: "trash", role: .destructive) { store.act("delete", ["id": s.id.str]) } }
                }
                if l.isEmpty, v.exists { Text(q.isEmpty ? "Nothing archived" : "No matches").font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 160).plainRow() }
            }.listStyle(.plain).scrollContentBackground(.hidden).environment(\.defaultMinListRowHeight, 0).searchable(text: $q, prompt: "Search archived")
        }.background { Floor() }.safeAreaInset(edge: .bottom) { ToastView().padding(.horizontal, 16) }
            .navigationBarTitleDisplayMode(.inline).toolbar { ToolbarItem(placement: .principal) { Text("Archived").font(.ui(17, .semibold)).foregroundStyle(p.fg) } }
    }
}
