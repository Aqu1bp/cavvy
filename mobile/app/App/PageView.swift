import SwiftUI

/// A page as the core says it (mobile/core/src/page.ts): settings, pickers and dialogs, all drawn here.
struct PageView: View {
    let name: String; let params: [String: Any]
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @Environment(\.inSheet) private var inSheet
    @State private var query = ""
    var body: some View {
        Watch(name: "page:\(name)", params: params) { v in
            let secs = v.sections.list
            ScrollView {
                VStack(alignment: .leading, spacing: 26) {
                    if v.search.exists { HStack(spacing: 9) { Image(systemName: "magnifyingglass").foregroundStyle(p.fg3); TextField(v.search.placeholder.str, text: $query.said { store.perform(v.search["do"], ["text": $0], in: nav) }).font(.ui(16)).tint(p.accent).autocorrectionDisabled().textInputAutocapitalization(.never) }.padding(.horizontal, 16).frame(height: 46).background(p.fill, in: .capsule) }
                    if let e = v.error.string { Text(e).font(.ui(15.5)).foregroundStyle(p.danger).textSelection(.enabled) }
                    ForEach(Array(secs.enumerated()), id: \.offset) { _, s in PageSection(s: s) }
                    if v.exists, !v.loading.bool, !v.error.exists, let e = v.empty.string, secs.allSatisfy({ $0.rows.list.isEmpty }) { Text(e).font(.ui(16)).foregroundStyle(p.fg3).multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.top, 60) }
                    if v.loading.bool || !v.exists { Late { Waiting() }.frame(maxWidth: .infinity).padding(.top, 60) }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 22).padding(.top, 14).padding(.bottom, 32).animation(.smooth(duration: 0.25), value: secs.count)
            }
            .id(v.at.str)
            .onChange(of: v.at.str) { if !query.isEmpty { query = ""; store.perform(v.search["do"], ["text": ""], in: nav) } }
            .scrollDismissesKeyboard(.interactively).scrollEdgeEffectStyle(.soft, for: .all)
            .refreshing(v.refresh.exists) { await store.run(v.refresh[0].str, v.refresh[1].v as? [String: Any] ?? [:]) }
            .safeAreaBar(edge: .bottom) {
                VStack(spacing: 10) {
                    ToastView()
                    if !v.buttons.list.isEmpty { Buttons(list: v.buttons.list) }
                }.padding(.horizontal, 16).padding(.bottom, 6)
            }
            .toolbar { ToolbarItem(placement: .principal) { VStack(spacing: 1) { Text(v.title.str).font(.ui(v.sub.exists ? 16 : 17, .semibold)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle).minimumScaleFactor(v.title.str.count > 28 ? 0.8 : 1); if let s = v.sub.string { Text(s).font(.ui(12.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle) } }.frame(maxWidth: 250) } }
        }
        .navigationBarTitleDisplayMode(.inline)
        .background { (inSheet ? p.card : p.ground).ignoresSafeArea() }
    }
    private struct Buttons: View {
        var list: [J]
        var body: some View {
            // The one to press first, last: nearest the thumb.
            VStack(spacing: 8) { ForEach(list.count > 3 ? list : list, id: \.id.str) { b in Act(r: b) { busy in Text(b.label.str).shine(busy) }.buttonStyle(Press(kind: b.tone.str == "accent" ? .ink : b.tone.str == "danger" ? .danger : list.count == 1 ? .ink : .quiet, height: b.tone.str == "accent" ? 50 : 46)) } }
        }
    }
}
private extension View { @ViewBuilder func refreshing(_ on: Bool, _ f: @escaping @Sendable () async -> Void) -> some View { if on { refreshable(action: f) } else { self } } }
extension EnvironmentValues { @Entry var inSheet = false }

/// What a row or a button does, asked about first where the core says to.
struct Act<L: View>: View {
    var r: J; var extra: [String: Any] = [:]
    @ViewBuilder var label: (Bool) -> L
    @Environment(\.nav) private var nav
    @State private var asking = false
    var body: some View {
        Button { if r.sure.exists { asking = true } else { go() } } label: { label(r.busy.bool) }.disabled(r.off.bool || r.busy.bool)
            .alert(r.sure.title.str, isPresented: $asking) { Button("Cancel", role: .cancel) {}; Button(r.sure.yes.str, role: r.tone.str == "danger" ? .destructive : nil) { go() } } message: { if let t = r.sure.text.string { Text(t) } }
    }
    private func go() { if r["do"].exists { Store.shared.perform(r["do"], extra, in: nav, closes: r.closes.bool) } else if r.go.exists { nav.go(.to(r.go[0].str, r.go[1])) } else if r.closes.bool { nav.back() } }
}

private struct PageSection: View {
    var s: J
    @Environment(\.p) private var p
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let t = s.title.string { Text(t).font(.ui(14, .medium)).foregroundStyle(p.fg3).accessibilityAddTraits(.isHeader) }
            let rows = s.rows.list
            VStack(alignment: .leading, spacing: 0) { ForEach(Array(rows.enumerated()), id: \.element.id.str) { i, r in
                PageRow(r: r).equatable()
                if i < rows.count - 1, lined(r), lined(rows[i + 1]) { Rectangle().fill(p.line).frame(height: 1).padding(.leading, r.icon.exists || r.provider.exists || r.face.exists || r.dot.exists ? 38 : 0) }
            } }
            if let f = s.foot.string { Text(f).font(.ui(13.5)).foregroundStyle(p.fg3).padding(.top, 4).fixedSize(horizontal: false, vertical: true) }
        }
    }
    private func lined(_ r: J) -> Bool { ["row", "toggle", "pick"].contains(r.k.str) }
}

private struct PageRow: View, Equatable {
    var r: J
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @Environment(\.dynamicTypeSize) private var size
    private var huge: Bool { size.isAccessibilitySize }
    @State private var asking = false
    @State private var sure: J?
    /// A switch goes where it's put at once; one the core doesn't take goes back.
    @State private var flipped: Bool?
    private func flip(_ on: Bool) { flipped = on; store.perform(r["do"], ["on": on], in: nav); Task { try? await Task.sleep(for: .seconds(3)); flipped = nil } }
    nonisolated static func == (a: PageRow, b: PageRow) -> Bool { a.r == b.r }
    private var store: Store { .shared }
    private var ink: Color { switch r.tone.str { case "danger": p.danger; case "warning": p.warn; case "good": p.ok; case "accent": p.accentText; case "dim": p.fg3; default: p.fg } }

    var body: some View {
        switch r.k.str {
        case "row": row
        case "toggle":
            HStack(spacing: 4) { Toggle(isOn: .init(get: { flipped ?? r.on.bool }, set: { on in if on, r.sure.exists { asking = true } else { flip(on) } })) { words }.tint(p.ok).disabled(r.off.bool || r.busy.bool)
                .onChange(of: r.on.bool) { flipped = nil }.padding(.vertical, 10).frame(minHeight: 52)
                .alert(r.sure.title.str, isPresented: $asking) { Button("Cancel", role: .cancel) {}; Button(r.sure.yes.str, role: .destructive) { flip(true) } } message: { Text(r.sure.text.str) }; more }
        case "pick":
            Menu { ForEach(r.options.list, id: \.id.str) { o in Button { store.perform(r["do"], ["value": o.id.str], in: nav) } label: { if o.id.str == r.value.str { Image(systemName: "checkmark") }; Text(o.label.str); if let d = o.detail.string { Text(d) } }.disabled(o.off.bool) } } label: {
                // One with no name of its own says what the list below is: it leads.
                let named = !r.label.str.isEmpty
                let what = Text(r.options.list.first { $0.id.str == r.value.str }?.label.str ?? r.value.str).font(.ui(16, named ? .regular : .semibold)).lineLimit(huge ? 3 : 1)
                HStack(spacing: named ? 10 : 6) {
                    // Beside its name where both fit whole, else under it.
                    if named { ViewThatFits(in: .horizontal) {
                        HStack(spacing: 0) { words; Spacer(minLength: 14); what.foregroundStyle(p.fg3).fixedSize() }
                        VStack(alignment: .leading, spacing: 3) { words; what.foregroundStyle(p.fg2) }.frame(maxWidth: .infinity, alignment: .leading)
                    } } else { what.foregroundStyle(p.fg) }
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold)).foregroundStyle(p.fg4)
                }.padding(.vertical, 10).frame(minHeight: 52).contentShape(.rect)
            }.disabled(r.off.bool || r.busy.bool).opacity(r.off.bool ? 0.5 : 1)
        case "field": PageField(r: r)
        case "button": Act(r: r) { busy in Text(r.label.str).shine(busy) }.buttonStyle(Press(kind: r.tone.str == "danger" ? .danger : r.tone.str == "accent" ? .ink : .quiet, height: 46)).padding(.vertical, 5)
        case "note": Text(r.mono.bool ? AttributedString(r.label.str) : marked(r.label.str)).font(r.mono.bool ? .code(13) : .ui(15)).lineSpacing(3).foregroundStyle(r.tone.exists ? ink : p.fg2).fixedSize(horizontal: false, vertical: true).textSelection(.enabled).padding(.vertical, 5)
        case "wait": Text(r.label.str).font(.ui(15)).foregroundStyle(p.fg2).shine().frame(minHeight: 44)
        case "code": CodeWell(lang: r.label.str, code: r.value.str.isEmpty ? r.detail.str : r.value.str, plain: true, wraps: true).padding(.vertical, 5)
        case "md": Prose(md: r.md, size: 16.5).equatable().padding(.vertical, 5)
        case "meter":
            VStack(spacing: 7) { HStack { Text(r.label.str).foregroundStyle(p.fg2); Spacer(); if let v = r.value.string { Text(v).foregroundStyle(r.tone.exists ? ink : p.fg) }; if let d = r.detail.string { Text(d).foregroundStyle(p.fg3) } }.font(.ui(14.5)).monospacedDigit(); Bar(share: (r.pct.double ?? 0) / 100, tone: r.tone.str) }.padding(.vertical, 9)
        case "date":
            DatePicker("", selection: .init(get: { Date(timeIntervalSince1970: (r.pct.double ?? 0) / 1000) }, set: { store.perform(r["do"], ["value": $0.timeIntervalSince1970 * 1000], in: nav) }), in: Date()..., displayedComponents: [.date, .hourAndMinute]).disabled(r.off.bool).labelsHidden().tint(p.accent).frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 8)
        default: EmptyView()
        }
    }
    private func marked(_ s: String) -> AttributedString { var out = AttributedString(); for (i, x) in s.components(separatedBy: "`").enumerated() { var a = AttributedString(x); if i % 2 == 1 { a.font = .code(13.5) }; out += a }; return out }

    private var words: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(r.label.str).font(r.mono.bool ? .code(15) : .ui(17)).foregroundStyle(ink).lineLimit(huge ? nil : 2).truncationMode(r.mono.bool ? .middle : .tail)
            // Where something is, is one line, its middle given up first.
            if let d = r.detail.string, !d.isEmpty { let path = (d.hasPrefix("~/") || d.hasPrefix("/")) && !d.contains(" "); Text(d).font(.ui(14)).foregroundStyle(p.fg3).lineLimit(path ? 1 : huge ? nil : 3).truncationMode(path ? .middle : .tail) }
        }.multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
    }
    private var row: some View {
        let does = r["do"].exists || r.go.exists
        return HStack(spacing: 0) {
            Act(r: r) { busy in
                HStack(spacing: 13) {
                    if r.face.exists { Face(who: r.face, on: r.face.on.str, size: 25) } else if let c = r.dot.string { Circle().fill(Color(hex: UInt32(c, radix: 16) ?? 0x888888)).frame(width: 13, height: 13).frame(width: 25) } else if let i = r.provider.string { AgentMark(agent: i, size: 19).frame(width: 25) } else if let i = r.icon.string { Image(icon: i).accessibilityHidden(i.hasPrefix("git.")).font(.system(size: 16)).foregroundStyle(r.tone.exists ? ink : p.fg2).frame(width: 25) }
                    words.shine(busy)
                    Spacer(minLength: 8)
                    if r.add.exists || r.del.exists { Counts(add: r.add.int ?? 0, del: r.del.int ?? 0) }
                    if let v = r.value.string { Text(v).font(r.mono.string == "value" ? .code(14) : .ui(15.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle) }
                    if r.on.bool { Image(systemName: "checkmark").font(.system(size: 14, weight: .bold)).foregroundStyle(p.fg) }
                    if r.go.exists || r["do"][0].str == "go" { Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg4) }
                }.padding(.vertical, 10).frame(minHeight: 52).contentShape(.rect)
            }.buttonStyle(.plain).allowsHitTesting(does).opacity(r.off.bool ? 0.5 : 1).accessibilityAddTraits(r.on.bool ? .isSelected : [])
            more
        }
    }
    /// What else can be done with it.
    @ViewBuilder private var more: some View {
            let all = r.more.list
            if !all.isEmpty {
                Menu { ForEach(Array(all.enumerated()), id: \.offset) { _, m in Button(role: m.tone.str == "danger" ? .destructive : nil) { if m.sure.exists { sure = m } else { store.perform(m["do"], in: nav) } } label: { Text(m.label.str) } } } label: { Image(systemName: "ellipsis").font(.system(size: 15, weight: .semibold)).foregroundStyle(p.fg3).frame(width: 42, height: 48, alignment: .trailing).contentShape(.rect) }.accessibilityLabel("More for \(r.label.str)").disabled(r.busy.bool || r.moreOff.bool)
                    .alert(sure?.sure.title.str ?? "", isPresented: .init(get: { sure != nil }, set: { if !$0 { sure = nil } })) { let m = sure ?? J(); Button("Cancel", role: .cancel) {}; Button(m.sure.yes.str, role: m.tone.str == "danger" ? .destructive : nil) { store.perform(m["do"], in: nav) } } message: { if let t = sure?.sure.text.string { Text(t) } }
            }
    }
}

struct Bar: View {
    var share: Double; var tone = ""
    @Environment(\.p) private var p
    var body: some View { GeometryReader { g in ZStack(alignment: .leading) { Capsule().fill(p.fill); Capsule().fill(tone == "danger" || tone == "full" || tone == "err" ? p.danger : tone == "warning" || tone == "warn" || tone == "near" ? p.warn : p.fg2).frame(width: share > 0 ? max(5, g.size.width * min(1, share)) : 0) } }.frame(height: 5).accessibilityHidden(true) }
}

/// Something typed: its text is the field's while it's being typed in.
private struct PageField: View {
    var r: J
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var text = ""
    /// What it told the core: its own words coming back while it's typed in aren't news.
    @State private var told: [String] = []
    @FocusState private var on: Bool
    @State private var edits = FieldEdits()
    private var typed: Binding<String> {
        $text.said { t in
            guard r.draft.bool else { return }
            var params = r["do"][1].v as? [String: Any] ?? [:]
            params["text"] = t
            if let ack = r.ack.int { params["edit"] = edits.next(after: ack) }
            else { told.append(t) }
            Store.shared.tell(r["do"][0].str, params)
        }
    }
    private func say() { Store.shared.perform(r["do"], ["text": text], in: nav, closes: r.closes.bool) }
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let l = r.label.string { Text(l).font(.ui(15)).foregroundStyle(p.fg2) }
            HStack(alignment: .bottom, spacing: 4) {
                Group {
                    if r.secret.bool { SecureField(r.placeholder.str, text: typed) }
                    else if let n = r.lines.int, n > 1 { TextField(r.placeholder.str, text: typed, axis: .vertical).lineLimit(n...max(n, 12)) }
                    else { TextField(r.placeholder.str, text: typed).submitLabel(r.draft.bool ? .done : .go).onSubmit { if !r.draft.bool { say() } } }
                }.font(r.mono.bool || r.secret.bool ? .code(15) : .ui(16.5)).foregroundStyle(p.fg).tint(p.accent).focused($on).disabled(r.off.bool)
                    .textInputAutocapitalization(r.mono.bool || r.secret.bool ? .never : .sentences).autocorrectionDisabled(r.mono.bool || r.secret.bool).padding(.leading, 16).padding(.vertical, 12)
                if !r.draft.bool, !text.isEmpty, text != r.value.str { Button(action: say) { Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold)).foregroundStyle(p.inkFg).frame(width: 34, height: 34).background(p.ink, in: .circle) }.buttonStyle(.plain).padding(5).accessibilityLabel("Done") }
            }.padding(.trailing, 8).background(p.fill, in: .rect(cornerRadius: 22, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(r.tone.str == "danger" ? p.danger : .clear) }
            if let d = r.detail.string { Text(d).font(.ui(13.5)).foregroundStyle(p.fg3) }
        }.padding(.vertical, 6)
            .onAppear { text = r.value.str }
            // Written by the core meanwhile (a suggested message): taken, unless it's what was just typed.
            .onChange(of: r) { old, row in
                let v = row.value.str
                guard old.value.str != v || old.ack.int != row.ack.int else { return }
                if let ack = row.ack.int {
                    if edits.accepts(ack), v != text { text = v }
                } else if let i = told.firstIndex(of: v) { told.removeSubrange(...i) }
                else if v != text { text = v }
            }
    }
}
