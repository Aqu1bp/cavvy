import SwiftUI

/// Prose as Cavvy writes it: headings, lists, code, and paths in the accent.
struct Prose: View {
    var text: String; var size: CGFloat = 16.5
    @Environment(\.p) private var p
    private enum Part { case para(String), head(String), item(String, String), code(String, String) }
    private var parts: [Part] {
        var out: [Part] = [], code: [String]?, lang = ""
        for l in text.components(separatedBy: "\n") {
            if l.hasPrefix("```") { if let c = code { out.append(.code(lang, c.joined(separator: "\n"))); code = nil } else { code = []; lang = String(l.dropFirst(3)) }; continue }
            if code != nil { code!.append(l); continue }
            if l.isEmpty { continue }
            if l.hasPrefix("## ") { out.append(.head(String(l.dropFirst(3)))) }
            else if l.hasPrefix("- ") { out.append(.item("•", String(l.dropFirst(2)))) }
            else if let m = l.firstMatch(of: /^(\d+)\. (.*)/) { out.append(.item("\(m.1).", String(m.2))) }
            else { out.append(.para(l)) }
        }
        if let c = code { out.append(.code(lang, c.joined(separator: "\n"))) }
        return out
    }
    private func inline(_ s: String) -> AttributedString {
        var out = AttributedString()
        for (i, part) in s.components(separatedBy: "`").enumerated() {
            // A path holds together: word joiners keep it from breaking at its slashes.
            var a = AttributedString(i % 2 == 1 ? part.replacingOccurrences(of: "/", with: "\u{2060}/\u{2060}") : part)
            if i % 2 == 1 { a.font = .code(size - 2.2); a.foregroundColor = part.contains("/") ? p.accentText : p.fg }
            out += a
        }
        return out
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                switch part {
                case .para(let t): Text(inline(t)).lineSpacing(4.5)
                case .head(let t): Text(t).font(.ui(size + 0.5, .semibold)).padding(.top, 5)
                case .item(let b, let t): HStack(alignment: .firstTextBaseline, spacing: 9) { Text(b).foregroundStyle(p.fg3).frame(minWidth: b == "•" ? 10 : 19, alignment: .leading); Text(inline(t)).lineSpacing(4) }
                case .code(let l, let c): CodeWell(lang: l, code: c)
                }
            }
        }.font(.ui(size)).foregroundStyle(p.fg).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A small highlighter: enough for a mock. Kept, as a list redraws its lines while it scrolls.
@MainActor private var painted: [String: AttributedString] = [:]
@MainActor func paint(_ line: String, _ p: Palette, _ size: CGFloat) -> AttributedString {
    let key = "\(p.scene.rawValue)\(p.dark)\(size)\(line)"
    if let a = painted[key] { return a }
    let a = highlight(line, p, size); painted[key] = a; return a
}
private func highlight(_ line: String, _ p: Palette, _ size: CGFloat) -> AttributedString {
    var a = AttributedString(line); a.font = .code(size); a.foregroundColor = p.fg
    func mark(_ r: Regex<Substring>, _ c: Color) { for m in line.matches(of: r) { if let x = Range(m.range, in: a) { a[x].foregroundColor = c } } }
    mark(/\b(?:import|from|export|const|let|return|if|for|async|await|function|class|implements|new|interface|type|select|where|order|by|limit|desc|as|alter|table|add|column|create|index|on|using|generated|always|stored|offset|constructor|private|readonly)\b/, p.kw)
    mark(/\b[A-Z][A-Za-z]+\b/, p.typ); mark(/\b[a-z][A-Za-z_]*(?=\()/, p.fn); mark(/"[^"]*"|'[^']*'|`[^`]*`/, p.str); mark(/(?:\/\/|--).*/, p.com)
    return a
}

struct CodeWell: View {
    var lang: String; var code: String
    @Environment(\.p) private var p
    @State private var copied = false
    var body: some View {
        Card(radius: 14) {
            VStack(spacing: 0) {
                HStack { Text(lang.uppercased() == "SQL" ? "SQL" : lang.isEmpty ? "Output" : lang).font(.ui(13)).foregroundStyle(p.fg3); Spacer()
                    Button { UIPasteboard.general.string = code; copied = true; Task { try? await Task.sleep(for: .seconds(1.4)); copied = false } } label: { Image(systemName: copied ? "checkmark" : "square.on.square").font(.system(size: 13)).foregroundStyle(p.fg3).contentTransition(.symbolEffect(.replace)).frame(width: 44, height: 36) }.accessibilityLabel("Copy")
                }.padding(.leading, 14)
                ScrollView(.horizontal, showsIndicators: false) { VStack(alignment: .leading, spacing: 5) { ForEach(Array(code.components(separatedBy: "\n").enumerated()), id: \.offset) { _, l in Text(paint(l.isEmpty ? " " : l, p, 13)) } }.padding(.horizontal, 14).padding(.vertical, 12) }.background(p.well)
            }
        }
    }
}

struct TurnView: View {
    var s: Session; var t: Turn; var last: Bool
    @Environment(\.p) private var p
    @Environment(Store.self) private var store
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack { Spacer(minLength: 52)
                VStack(alignment: .trailing, spacing: 8) {
                    ForEach(Array(t.images.enumerated()), id: \.offset) { _, i in Image(uiImage: i).resizable().scaledToFill().frame(width: 150, height: 150).clipShape(.rect(cornerRadius: 18, style: .continuous)) }
                    if !t.prompt.isEmpty { Text(t.prompt).font(.ui(16.5)).lineSpacing(4).foregroundStyle(p.fg).padding(.horizontal, 16).padding(.vertical, 11).background(p.bubble, in: .rect(topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20, style: .continuous))
                        .contextMenu { Button("Copy", systemImage: "square.on.square") { UIPasteboard.general.string = t.prompt } } }
                }
            }
            let done = t.took != nil && !(last && s.running)
            let cut = done && !t.stopped ? max(0, t.blocks.count - 1) : 0
            if done, cut > 0 || t.stopped {
                Button { withAnimation(.smooth(duration: 0.35)) { open.toggle() } } label: {
                    HStack(spacing: 7) { Text("\(t.stopped ? "Stopped after" : "Worked for") \(span(t.took!))").font(.ui(15)); if cut > 0 { Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .semibold)).rotationEffect(.degrees(open ? 90 : 0)) } }.foregroundStyle(p.fg3).frame(minHeight: 28).contentShape(.rect)
                }.buttonStyle(.plain).disabled(cut == 0)
            }
            ForEach(Array(t.blocks.enumerated()), id: \.element.id) { i, b in if i >= cut || open { BlockView(b: b).transition(.opacity) } }
            if done, !t.files.isEmpty { FilesCard(s: s, files: t.files) }
        }
    }
}

struct BlockView: View {
    var b: Block
    @Environment(\.p) private var p
    @State private var open = false
    var body: some View {
        switch b.kind {
        case .text(let t): Prose(text: t).textSelection(.enabled)
        case .thought(let t, let secs): fold("Thought for \(secs)s") { Text(t).font(.ui(15)).lineSpacing(4).foregroundStyle(p.fg2) }
        case .steps(let l): fold(summary(l)) { StepList(steps: l) }
        case .note(let t):
            let l = t.components(separatedBy: "\n")
            VStack(alignment: .leading, spacing: 3) { if l.count > 1 { Text(l[0]).font(.ui(14)).foregroundStyle(p.fg3) }; HStack(spacing: 7) { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(p.ok); Text(l.last!).font(.ui(15.5, .medium)).foregroundStyle(p.fg) } }
        case .steer(let t, let read):
            HStack { Spacer(minLength: 52); VStack(alignment: .trailing, spacing: 5) {
                Text(t).font(.ui(16.5)).foregroundStyle(p.fg).padding(.horizontal, 16).padding(.vertical, 11).background(p.bubble, in: .rect(topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20, style: .continuous))
                Text(read ? "Steered in" : "Waiting for a pause").font(.ui(13)).foregroundStyle(read ? p.steer : p.fg3).contentTransition(.opacity) } }
        case .agents(let a): AgentsCard(agents: a)
        }
    }
    private func fold<C: View>(_ t: String, @ViewBuilder _ c: @escaping () -> C) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { withAnimation(.smooth(duration: 0.3)) { open.toggle() } } label: { HStack(spacing: 7) { Text(t).font(.ui(15)).lineLimit(1).truncationMode(.middle).contentTransition(.numericText()); Image(systemName: "chevron.right").font(.system(size: 10.5, weight: .semibold)).rotationEffect(.degrees(open ? 90 : 0)) }.foregroundStyle(p.fg3).frame(minHeight: 26).contentShape(.rect) }.buttonStyle(.plain)
            if open { c().padding(.leading, 13).overlay(alignment: .leading) { Capsule().fill(p.line).frame(width: 2) }.transition(.opacity) }
        }
    }
}

struct StepList: View {
    var steps: [Step]
    @Environment(\.p) private var p
    @State private var shown: Set<Int> = []
    var body: some View {
        VStack(alignment: .leading, spacing: 12) { ForEach(Array(steps.enumerated()), id: \.offset) { i, st in
            let more = st.out?.isEmpty == false || st.file != nil
            VStack(alignment: .leading, spacing: 8) {
                Button { withAnimation(.smooth(duration: 0.25)) { _ = shown.remove(i) ?? { shown.insert(i); return i }() } } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 7) { Text(st.did).font(.ui(14.5)).foregroundStyle(p.fg2); Text(st.arg).font(.code(13)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle); if let f = st.file { Counts(add: f.added, del: f.removed, size: 12.5) }; if more { Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(p.fg4).rotationEffect(.degrees(shown.contains(i) ? 90 : 0)) } }.contentShape(.rect)
                }.buttonStyle(.plain).disabled(!more)
                if shown.contains(i) { if let f = st.file { Card(radius: 12) { DiffLines(lines: f.lines, size: 11.5) } } else if let o = st.out { CodeWell(lang: "", code: o) } }
            } } }
    }
}

struct AgentsCard: View {
    var agents: [SubAgent]
    @Environment(\.p) private var p
    var body: some View {
        Card { VStack(spacing: 0) { ForEach(agents) { a in
            HStack(spacing: 11) {
                AgentMark(agent: a.agent, size: 17)
                VStack(alignment: .leading, spacing: 2) { Text(a.name).font(.ui(15, .medium)).foregroundStyle(p.fg); let now = a.done ? "Done" : a.stopped ? "Stopped" : a.doing; Rolling(value: now) { Text(now).font(.ui(13.5)).foregroundStyle(p.fg3).lineLimit(1) } }
                Spacer(); if a.done { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(p.ok) } else if !a.stopped { Dots(color: p.working, size: 3.4) }
            }.padding(.horizontal, 15).padding(.vertical, 11)
            if a != agents.last { Rectangle().fill(p.line).frame(height: 1).padding(.leading, 43) }
        } } }
    }
}

struct FilesCard: View {
    var s: Session; var files: [DiffFile]
    @Environment(\.p) private var p
    @Environment(Store.self) private var store
    var body: some View {
        Card { VStack(spacing: 0) {
            Button { store.path.append(.changes(s, nil)) } label: { HStack(spacing: 9) { Text(files.count == 1 ? "1 changed file" : "\(files.count) changed files").font(.ui(16, .semibold)).foregroundStyle(p.fg); Counts(add: files.reduce(0) { $0 + $1.added }, del: files.reduce(0) { $0 + $1.removed }, size: 13.5); Spacer(); Text("Review").font(.ui(15, .medium)).foregroundStyle(p.accentText) }.padding(.horizontal, 16).frame(height: 50).contentShape(.rect) }
            Rectangle().fill(p.line).frame(height: 1)
            VStack(spacing: 0) { ForEach(files) { f in Button { store.path.append(.changes(s, f.path)) } label: { FileName(f: f).padding(.horizontal, 16).frame(minHeight: 42).contentShape(.rect) } } }.padding(.vertical, 4)
        } }.buttonStyle(.plain)
    }
}

struct FileName: View {
    var f: DiffFile; @Environment(\.p) private var p
    var body: some View { HStack(spacing: 8) { (Text(f.folder).foregroundStyle(p.fg3) + Text(f.name).foregroundStyle(p.fg)).font(.code(13.5)).lineLimit(1).truncationMode(.head); if f.new { Text("new").font(.ui(12.5)).foregroundStyle(p.fg3) }; Spacer(minLength: 6); Counts(add: f.added, del: f.removed) } }
}

struct DiffLines: View {
    var lines: [DiffLine]; var size: CGFloat = 12.5
    var tap: ((DiffLine) -> Void)?
    var under: (DiffLine) -> AnyView? = { _ in nil }
    @Environment(\.p) private var p
    var body: some View {
        VStack(spacing: 0) { ForEach(lines) { l in
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text("\(l.no)").font(.code(size - 1.5)).foregroundStyle(l.kind == .add ? p.addFg.opacity(0.75) : l.kind == .del ? p.delFg.opacity(0.75) : p.fg4).frame(width: size * 2.5, alignment: .trailing).padding(.trailing, 9)
                Text(paint(l.text.isEmpty ? " " : l.text, p, size)).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, size * 0.22).padding(.trailing, 10)
            .background { Rectangle().fill(l.kind == .add ? p.addBg : l.kind == .del ? p.delBg : .clear).padding(.vertical, -0.34) }
            .overlay(alignment: .leading) { if l.kind != .same { Rectangle().fill(l.kind == .add ? p.addFg : p.delFg).frame(width: 2.5).padding(.vertical, -0.34) } }
            .contentShape(.rect).onTapGesture { tap?(l) }.allowsHitTesting(tap != nil)
            .accessibilityElement(children: .combine).accessibilityLabel("\(l.kind == .add ? "Added" : l.kind == .del ? "Removed" : "Line") \(l.no): \(l.text)")
            under(l)
        } }.background(p.well)
    }
}
