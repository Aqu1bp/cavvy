import SwiftUI

/// What it asks, docked over the message box. Folds to its question while you type an answer of your own.
struct RequestCard: View {
    @Environment(\.dynamicTypeSize) private var type
    var s: Session; var r: Request; var compact: Bool
    @Environment(\.p) private var p
    @State private var pick: Int?
    @State private var whole = false
    var body: some View {
        Card(edge: p.warnLine, radius: 24) {
            VStack(alignment: .leading, spacing: 14) {
                switch r.kind {
                case .edit(let f):
                    HStack(alignment: .firstTextBaseline, spacing: 8) { head(f.new ? "Create" : "Edit", f.path); Spacer(minLength: 4); Counts(add: f.added, del: f.removed, size: 13.5) }
                    if !compact {
                        Button { whole = true } label: {
                            DiffLines(lines: Array(f.lines.prefix(9)), size: 12).frame(maxHeight: 176, alignment: .top).clipShape(.rect(cornerRadius: 13, style: .continuous))
                                .overlay(alignment: .bottom) { if f.lines.count > 7 { LinearGradient(stops: [.init(color: p.card.opacity(0), location: 0), .init(color: p.card.opacity(0.96), location: 0.6)], startPoint: .top, endPoint: .bottom).frame(height: type.isAccessibilitySize ? 96 : 64).overlay(alignment: .bottom) { Text("All \(f.lines.count) lines").font(.ui(14, .medium)).foregroundStyle(p.fg2).padding(.bottom, 6) }.clipShape(.rect(cornerRadius: 13, style: .continuous)) } }
                        }.buttonStyle(.plain).accessibilityLabel("Show all of \(f.path)")
                        answers("Allow all edits")
                    }
                case .run(let c, let why):
                    VStack(alignment: .leading, spacing: 5) { Text(why + "?").font(.ui(17, .semibold)).foregroundStyle(p.fg) }
                    if !compact {
                        Text(c).font(.code(14)).foregroundStyle(p.fg).padding(.horizontal, 14).padding(.vertical, 12).frame(maxWidth: .infinity, alignment: .leading).background(p.well, in: .rect(cornerRadius: 13, style: .continuous))
                        answers("Always allow")
                    }
                case .question(let q):
                    Text(q.text).font(.ui(17, .semibold)).foregroundStyle(p.fg).fixedSize(horizontal: false, vertical: true)
                    if !compact {
                        VStack(spacing: 6) { ForEach(Array(q.options.enumerated()), id: \.offset) { i, o in
                            Button { withAnimation(.snappy(duration: 0.2)) { pick = i } } label: {
                                HStack(spacing: 12) { VStack(alignment: .leading, spacing: 2) { Text(o.0).font(.ui(16, .medium)).foregroundStyle(p.fg); Text(o.1).font(.ui(14)).foregroundStyle(p.fg3) }; Spacer(minLength: 0)
                                    Image(systemName: "checkmark").font(.system(size: 14, weight: .bold)).foregroundStyle(p.fg).opacity(pick == i ? 1 : 0) }
                                .padding(.horizontal, 14).padding(.vertical, 10).background(pick == i ? p.fill : p.well, in: .rect(cornerRadius: 14, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(pick == i ? p.fg3 : .clear, lineWidth: 1) }
                            }.buttonStyle(.plain).accessibilityAddTraits(pick == i ? .isSelected : [])
                        } }.sensoryFeedback(.selection, trigger: pick)
                        HStack(spacing: 8) { Button("Skip") { Engine.answer(s, .deny) }.buttonStyle(Press(kind: .quiet)).frame(width: 104); Button("Answer") { Engine.answer(s, .answer(q.options[pick!].0)) }.buttonStyle(Press(kind: .ink)).disabled(pick == nil) }
                    }
                case .plan(let pl):
                    Button { whole = true } label: { HStack { VStack(alignment: .leading, spacing: 3) { Text(pl.title).font(.ui(17, .semibold)).foregroundStyle(p.fg); if !compact { Text(pl.body.components(separatedBy: "\n")[0]).font(.ui(15)).lineSpacing(3).foregroundStyle(p.fg2).multilineTextAlignment(.leading) } }; Spacer(minLength: 0) }.contentShape(.rect) }.buttonStyle(.plain)
                    if !compact { VStack(spacing: 8) { Button("Read the plan") { whole = true }.buttonStyle(Press(kind: .ink)); pair { Button("Keep planning") { Engine.answer(s, .keepPlanning) }.buttonStyle(Press(kind: .quiet, height: 46)); Button("Approve") { Engine.answer(s, .approve(.edits)) }.buttonStyle(Press(kind: .quiet, height: 46)) } } }
                }
            }.padding(16)
        }
        .animation(.smooth(duration: 0.3), value: compact)
        .sheet(isPresented: $whole) { WholeSheet(s: s, r: r).environment(\.p, p) }
    }
    private func head(_ verb: String, _ path: String) -> some View { (Text("\(verb) ").font(.ui(17, .semibold)) + Text(path).font(.code(14.5, .medium)) + Text("?").font(.ui(17, .semibold))).foregroundStyle(p.fg).lineLimit(2) }
    private func answers(_ broad: String) -> some View {
        VStack(spacing: 8) {
            Button("Allow once") { Engine.answer(s, .allow) }.buttonStyle(Press(kind: .ink, height: 50))
            pair { Button("Deny") { Engine.answer(s, .deny) }.buttonStyle(Press(kind: .danger, height: 46)); Button(broad) { Engine.answer(s, .allowAll) }.buttonStyle(Press(kind: .quiet, height: 46)) }
        }
    }
    /// Two answers side by side; at accessibility text sizes under each other, so neither is cut off.
    private func pair(@ViewBuilder _ c: () -> some View) -> some View { (type.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))) { c() } }
}

/// The whole edit, or the whole plan, with its answers still at the bottom.
struct WholeSheet: View {
    var s: Session; var r: Request
    @Environment(\.p) private var p
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            ScrollView { Group {
                switch r.kind { case .edit(let f): DiffLines(lines: f.lines, size: 12.5)
                case .plan(let pl): VStack(alignment: .leading, spacing: 14) { Text(pl.title).font(.ui(27, .semibold)).tracking(-0.6).foregroundStyle(p.fg); Prose(text: pl.body, size: 17) }.padding(.horizontal, 22).padding(.vertical, 8)
                default: EmptyView() }
            }.padding(.bottom, 24) }
            .background(p.card)
            .safeAreaBar(edge: .bottom) { Group {
                if case .plan = r.kind { VStack(spacing: 8) { Button("Approve, accept edits") { act(.approve(.edits)) }.buttonStyle(Press(kind: .ink, height: 50)); Button("Approve, ask for edits") { act(.approve(.manual)) }.buttonStyle(Press(kind: .quiet, height: 46)) } }
                else { HStack(spacing: 8) { Button("Deny") { act(.deny) }.buttonStyle(Press(kind: .danger, height: 50)); Button("Allow once") { act(.allow) }.buttonStyle(Press(kind: .ink, height: 50)) } }
            }.padding(.horizontal, 16).padding(.bottom, 4) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { dismiss() } }
                ToolbarItem(placement: .principal) { if case .edit(let f) = r.kind { Text(f.path).font(.code(14, .medium)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.head) } } }
        }.presentationDragIndicator(.hidden).tint(p.fg)
    }
    private func act(_ a: Reply) { dismiss(); Engine.answer(s, a) }
}
