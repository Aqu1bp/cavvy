import SwiftUI

struct ChangesView: View {
    @Bindable var s: Session; var open: String?
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @State private var shut: Set<String> = []
    @State private var at: (String, Int)?
    @State private var note = ""
    @State private var commit = false
    @FocusState private var writing: Bool
    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 14, pinnedViews: .sectionHeaders) { ForEach(s.files) { f in
                    Section { if !shut.contains(f.path) { DiffLines(lines: f.lines, size: 12.5, tap: { l in withAnimation(.smooth(duration: 0.25)) { at = at?.0 == f.path && at?.1 == l.id ? nil : (f.path, l.id); note = "" }; writing = at != nil }, under: { l in under(f, l) }).padding(.top, -14) } }
                    header: { Button { withAnimation(.smooth(duration: 0.28)) { _ = shut.remove(f.path) ?? { shut.insert(f.path); return "" }() } } label: { HStack(spacing: 10) { Image(systemName: "chevron.down").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).rotationEffect(.degrees(shut.contains(f.path) ? -90 : 0)); FileName(f: f) }.padding(.horizontal, 16).frame(height: 48).background(p.card).overlay(alignment: .bottom) { Rectangle().fill(p.line).frame(height: 1) } }.buttonStyle(.plain).id(f.path) }
                } }.padding(.top, 6).padding(.bottom, 30)
            }.onAppear { if let o = open { proxy.scrollTo(o, anchor: .top) } }
        }
        .scrollDismissesKeyboard(.interactively)
        .background { p.ground.ignoresSafeArea() }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 10) { ToastView()
                if !writing { HStack(spacing: 8) {
                    if s.comments.isEmpty, let did = s.landed { Label(did, systemImage: "checkmark").font(.ui(16, .medium)).foregroundStyle(p.ok).frame(maxWidth: .infinity, minHeight: 50) }
                    else if s.comments.isEmpty { Button("Commit") { commit = true }.buttonStyle(Press(kind: .ink, height: 50)) }
                    else { Button("Send \(s.comments.count) comment\(s.comments.count == 1 ? "" : "s")") { sendNotes() }.buttonStyle(Press(kind: .ink, height: 50)) }
                }.transition(.opacity) } }.padding(.horizontal, 16).padding(.bottom, 4).background { Fade() }
        }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(s.files.count == 1 ? "1 changed file" : "\(s.files.count) changed files").font(.ui(16, .semibold)).foregroundStyle(p.fg); Counts(add: s.added, del: s.removed, size: 12.5) } } }
        .sheet(isPresented: $commit) { CommitSheet(s: s).environment(\.p, p) }
    }
    private func under(_ f: DiffFile, _ l: DiffLine) -> AnyView? {
        let mine = s.comments.filter { $0.path == f.path && $0.line == l.no }
        let writingHere = at?.0 == f.path && at?.1 == l.id
        guard writingHere || (!mine.isEmpty && l.kind != .del) else { return nil }
        return AnyView(VStack(spacing: 8) {
            if l.kind != .del { ForEach(mine) { c in HStack(alignment: .firstTextBaseline) { Text(c.text).font(.ui(15)).foregroundStyle(p.fg); Spacer(); Button { withAnimation { s.comments.removeAll { $0 == c } } } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).frame(width: 32, height: 24) }.buttonStyle(.plain).accessibilityLabel("Remove comment") }.padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 11).background(p.card, in: .rect(cornerRadius: 14, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(p.cardStroke) } } }
            if writingHere { HStack(alignment: .bottom, spacing: 6) { TextField("Comment on line \(l.no)", text: $note, axis: .vertical).font(.ui(16)).focused($writing).tint(p.accent).padding(.leading, 14).padding(.vertical, 11)
                Button { withAnimation(.smooth) { s.comments.append(.init(path: f.path, line: l.no, text: note)); at = nil }; writing = false } label: { Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold)).foregroundStyle(note.isEmpty ? p.fg3 : p.inkFg).frame(width: 34, height: 34).background(note.isEmpty ? p.fill : p.ink, in: .circle) }.buttonStyle(.plain).disabled(note.isEmpty).padding(5).accessibilityLabel("Add comment")
            }.background(p.card, in: .rect(cornerRadius: 20, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(p.lineStrong) } }
        }.padding(10))
    }
    private func sendNotes() {
        let t = s.comments.map { "`\($0.path):\($0.line)` \($0.text)" }.joined(separator: "\n"); s.comments = []; store.path.removeLast()
        if s.running { Engine.steer(t.replacingOccurrences(of: "`", with: ""), s) } else { Engine.send(t.replacingOccurrences(of: "`", with: ""), to: s, beats: s.files.contains { $0.path == Files.search.path } ? Scripts.reviewed : nil) }
    }
}

struct CommitSheet: View {
    var s: Session
    @Environment(\.p) private var p
    @Environment(\.dismiss) private var dismiss
    @State private var msg = ""
    @State private var then = 1
    @State private var busy = false
    private let labels = ["Commit", "Commit and push", "Open pull request"]
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack { Text("Commit").font(.ui(20, .semibold)).foregroundStyle(p.fg); Spacer(); HStack(spacing: 6) { Image(systemName: "arrow.triangle.branch").font(.system(size: 12)); Text(s.branch).font(.code(13)) }.foregroundStyle(p.fg3) }
            TextField("Message", text: $msg, axis: .vertical).font(.ui(17)).lineLimit(2...5).tint(p.accent).padding(14).background(p.fill, in: .rect(cornerRadius: 16, style: .continuous))
            VStack(spacing: 0) { ForEach(0..<3, id: \.self) { i in Button { withAnimation(.snappy(duration: 0.2)) { then = i } } label: { HStack { Text(labels[i]).font(.ui(17)).foregroundStyle(p.fg); Spacer(); Image(systemName: "checkmark").font(.system(size: 14, weight: .bold)).foregroundStyle(p.fg).opacity(then == i ? 1 : 0) }.frame(height: 46).contentShape(.rect) }.buttonStyle(.plain) } }
            Button { busy = true; Task { try? await Task.sleep(for: .seconds(1.5)); withAnimation(.smooth) { s.commit = (["Committed", "Committed and pushed", "Pull request opened"][then], s.edits) }; dismiss() } } label: { if busy { Dots(color: p.inkFg, size: 5) } else { Text(labels[then]) } }.buttonStyle(Press(kind: .ink, height: 50)).disabled(msg.isEmpty)
        }.padding(22).padding(.top, 4).tint(p.fg)
        .onAppear { msg = s.title }.presentationDetents([.height(418)]).presentationBackground(p.card).allowsHitTesting(!busy)
    }
}
