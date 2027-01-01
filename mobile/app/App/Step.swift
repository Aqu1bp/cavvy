import SwiftUI

/// The work of a turn, in a panel over the conversation: its steps, one under the other. Each opens in its place here.
struct WorkedView: View {
    var session: String; var at: J
    @Environment(\.p) private var p
    var body: some View {
        Watch(name: "worked", params: ["session": session].merging(at.v as? [String: Any] ?? [:]) { a, _ in a }) { v in
            ScrollView {
                if let f = v.failed.string { Text(f).font(.ui(14)).foregroundStyle(p.fg3).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.top, 6) }
                RowList(session: session, turn: at.turn.str, agent: at.agent.str, rows: v.rows.list, still: true).padding(.horizontal, 20).padding(.top, 6).padding(.bottom, 28)
            }
            .overlay { if v.loading.bool { Late { Waiting() } } }
            .toolbar { ToolbarItem(placement: .principal) { Text(v.title.str).font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(2).multilineTextAlignment(.center).minimumScaleFactor(0.85).frame(maxWidth: 260) } }
        }.background(p.card.ignoresSafeArea()).navigationBarTitleDisplayMode(.inline).environment(\.session, session).modifier(Links(session: session))
    }
}

/// One step: what was run or changed, how it stands, and what came of it.
struct StepView: View {
    var session: String; var ids: [String]
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    var body: some View {
        Watch(name: "step", params: ["session": session, "ids": ids]) { v in
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    // What it's for, or what it's of.
                    if let n = v.name.string { Text(n).font(.ui(19, .semibold)).tracking(-0.3).lineSpacing(2).foregroundStyle(p.fg) }
                    if let a = v.arg.string {
                        let words = Text(a).font(v.kind.str == "plain" ? .ui(16) : .code(14.5)).lineSpacing(2)
                        if v.file.exists { Button { nav.go(.file(session, v.file.path.str, v.file.line.int)) } label: { words.foregroundStyle(p.accentText).multilineTextAlignment(.leading) }.buttonStyle(.plain).accessibilityHint("Opens the file") } else { words.foregroundStyle(p.fg2).textSelection(.enabled) }
                    }
                    ForEach(v.parts.list, id: \.id.str) { PartView(session: session, r: $0) }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.top, 6).padding(.bottom, 28)
            }
            // What's still coming is followed at its end; what's done is read from its top.
            .overlay { if v.loading.bool { Late { Waiting() } } }
            .defaultScrollAnchor(v.live.bool ? .bottom : .top, for: .sizeChanges)
            .toolbar {
                ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(v.what.str).font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1).shine(v.live.bool); stands(v) }.frame(maxWidth: 230) }
                if let t = v.task.string { ToolbarItem(placement: .topBarTrailing) { Button("Stop", systemImage: "stop.fill") { Store.shared.act("stopTasks", ["id": session, "tasks": [t]]) } } }
            }
        }.background(p.card.ignoresSafeArea()).navigationBarTitleDisplayMode(.inline).environment(\.session, session).modifier(Links(session: session))
    }
    /// How it stands, under what it is.
    @ViewBuilder private func stands(_ v: J) -> some View {
        let since = v.since.double, meta = v.meta.string, time = v.time.string
        if since != nil || meta != nil || time != nil || v.add.exists {
            HStack(spacing: 6) {
                if v.add.exists { Counts(add: v.add.int ?? 0, del: v.del.int ?? 0, size: 12) }
                if let meta { Text(meta).foregroundStyle(v.tone.str == "err" ? p.danger : v.tone.str == "warn" ? p.warn : p.fg3).lineLimit(1) }
                if let since { Clock(since: since) } else if let time { Text(time) }
            }.font(.ui(12.5)).foregroundStyle(p.fg3)
        }
    }
}

/// What was run, or what came of it, whole: its lines wrap, as wide as the panel. A few lines to a text, so a long one opens at once.
struct Printed: View {
    var label: String; var text: String; var tones: [Int]?; var bad = false; var lang: String?
    @Environment(\.p) private var p
    @State private var copied = false
    private struct Part: Identifiable { var id: Int; var lines: [String]; var from: Int; var tone: Int }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !label.isEmpty { HStack { Text(label).font(.ui(14, .medium)).foregroundStyle(p.fg3); Spacer(); copy } }
            box.overlay(alignment: .topTrailing) { if label.isEmpty { copy.padding(.trailing, 12).padding(.top, 7) } }
        }
    }
    private var copy: some View { Button { UIPasteboard.general.string = text; copied = true; Task { try? await Task.sleep(for: .seconds(1.4)); copied = false } } label: { Image(systemName: copied ? "checkmark" : "square.on.square").font(.system(size: 13)).foregroundStyle(p.fg3).contentTransition(.symbolEffect(.replace)).frame(width: 44, height: 28, alignment: .trailing).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel(label.isEmpty ? "Copy" : "Copy \(label.lowercased())") }
    private var box: some View {
        let lines = text.replacingOccurrences(of: "\t", with: "    ").components(separatedBy: "\n")
        return Coloured(code: lang == nil ? "" : lines.joined(separator: "\n"), lang: lang ?? "") { runs in
                LazyVStack(alignment: .leading, spacing: 3) {
                    ForEach(parts(lines)) { b in
                        Group {
                            if lang != nil { Text(coloured(b, runs)) }
                            else { Text(b.lines.joined(separator: "\n")).font(.code(13)).foregroundStyle(b.tone == 1 || (bad && tones == nil) ? p.danger : b.tone == 2 ? p.ok : p.fg) }
                        }.lineSpacing(3).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                    }
                }.padding(.leading, 14).padding(.trailing, label.isEmpty ? 40 : 14).padding(.vertical, 12).background(p.well, in: .rect(cornerRadius: 14, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(p.cardStroke) }
        }
    }
    private func parts(_ lines: [String]) -> [Part] {
        var out: [Part] = []
        for (i, l) in lines.enumerated() {
            let t = tones.flatMap { $0.indices.contains(i) ? $0[i] : 0 } ?? 0
            if let b = out.last, b.tone == t, b.lines.count < 30 { out[out.count - 1].lines.append(l) } else { out.append(.init(id: i, lines: [l], from: i, tone: t)) }
        }
        return out
    }
    private func coloured(_ b: Part, _ runs: Painter.Lines?) -> AttributedString {
        var a = AttributedString()
        for (i, l) in b.lines.enumerated() { if i > 0 { a += AttributedString("\n") }; a += paint(l, runs.flatMap { $0.indices.contains(b.from + i) ? $0[b.from + i] : nil }, p, 13) }
        return a
    }
}
