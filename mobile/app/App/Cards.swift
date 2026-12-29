import SwiftUI

/// What it asks, docked over the message box. Folds to its question while you type an answer of your own.
struct RequestCard: View {
    var session: String; var c: J; var compact: Bool; var picked: [String]
    @Environment(\.p) private var p
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.verticalSizeClass) private var height
    @State private var whole = false
    @State private var busy = false
    private var store: Store { .shared }
    private func answer(_ r: [String: Any]) {
        busy = true
        Task { let ok = await store.run("respond", ["id": session, "it": c.id.str, "response": r.merging(["kind": c.kind.str]) { a, _ in a }]); if !ok.bool { busy = false } }
    }
    var body: some View {
        Card(edge: c.danger.exists ? p.danger.opacity(0.5) : p.warnLine, radius: 24) {
            VStack(alignment: .leading, spacing: 13) {
                switch c.kind.str {
                case "permission": permission
                case "question": question
                case "plan": plan
                case "secret": SecretFields(c: c, compact: compact) { answer($0.map { ["value": $0] } ?? [:]) }
                case "confirm": confirm
                case "signin": SignInFields(session: session, c: c)
                default: EmptyView()
                }
            }.padding(16).disabled(busy).opacity(busy ? 0.6 : 1)
        }
        .animation(.smooth(duration: 0.3), value: compact)
        .sheet(isPresented: $whole) { WholeSheet(session: session, c: c) { a in whole = false; answer(a) }.environment(\.p, p) }
        .onChange(of: c.id.str) { busy = false; whole = false }
    }
    private func head(_ t: String, sub: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 3) { if let w = c.waiting.string { Text(w).font(.ui(13)).foregroundStyle(p.fg3) }; Text(t).font(.ui(17, .semibold)).foregroundStyle(p.fg).fixedSize(horizontal: false, vertical: true); if let sub, !compact { Text(sub).font(.ui(14)).foregroundStyle(p.fg3) } }
    }
    /// Two answers side by side; at accessibility text sizes under each other, so neither is cut off.
    private func pair(@ViewBuilder _ c: () -> some View) -> some View { (type.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))) { c() } }

    private var permission: some View { Halves(on: !compact) { asked } answers: { if !compact { choices } } }
    @ViewBuilder private var asked: some View {
        let d = c.diff, lines = d.lines.list
        VStack(alignment: .leading, spacing: 4) {
            if let w = c.waiting.string { Text(w).font(.ui(13)).foregroundStyle(p.fg3) }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                (Text(c.before.str + (c.code.exists ? " " : "")).font(.ui(17, .semibold)) + Text(c.code.str).font(.code(14.5, .medium)) + Text("?").font(.ui(17, .semibold))).foregroundStyle(p.fg).lineLimit(compact ? 1 : nil).fixedSize(horizontal: false, vertical: !compact)
                Spacer(minLength: 4); if d.exists { Counts(add: d.add.int ?? 0, del: d.del.int ?? 0, size: 13.5) }
            }
            if let a = c.asker.name.string { HStack(spacing: 7) { AgentMark(agent: c.asker.provider.str, size: 13); Text(a).lineLimit(1) }.font(.ui(14)).foregroundStyle(p.fg3) } else if let s = c.sub.string { Text(s).font(.ui(14)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle) }
        }
        if let t = c.danger.string { Label(t, systemImage: "exclamationmark.triangle.fill").font(.ui(14.5, .medium)).foregroundStyle(p.danger) }
        if !compact {
            if let t = c.plain.string { VStack(alignment: .leading, spacing: 2) { Text(c.plainLabel.str).font(.ui(12.5)).foregroundStyle(p.fg3); Text(t).font(.ui(15)).foregroundStyle(p.fg2) } }
            if d.exists, lines.isEmpty { if let n = d.note.string { Text(n).font(.ui(14.5)).foregroundStyle(p.warn) } } else if d.exists {
                Button { whole = true } label: {
                    DiffLines(lines: Array(lines.prefix(9)), path: d.path.str, size: 12).fixedSize(horizontal: false, vertical: true).frame(maxHeight: lines.count > 7 ? 176 : nil, alignment: .top).clipShape(.rect(cornerRadius: 13, style: .continuous))
                        .overlay(alignment: .bottom) { if lines.count > 7 { LinearGradient(stops: [.init(color: p.card.opacity(0), location: 0), .init(color: p.card.opacity(0.96), location: 0.6)], startPoint: .top, endPoint: .bottom).frame(height: 64).overlay(alignment: .bottom) { Text(d.cut.bool ? "First \(lines.count) lines" : "All \(lines.count) lines").font(.ui(14, .medium)).foregroundStyle(p.fg2).padding(.bottom, 6) }.clipShape(.rect(cornerRadius: 13, style: .continuous)) } }
                }.buttonStyle(.plain).accessibilityLabel("Show all of \(d.path.str)")
                if d.cut.bool { Text("The rest of this diff is too long to show here.").font(.ui(14.5)).foregroundStyle(p.warn) }
            } else if let t = c.command.string ?? c.body.string {
                Upto(190, over: p.well) { Text(t).font(.code(14)).foregroundStyle(p.fg).textSelection(.enabled).padding(.horizontal, 14).padding(.vertical, 12).frame(maxWidth: .infinity, alignment: .leading) }
                    .background(p.well).clipShape(.rect(cornerRadius: 13, style: .continuous))
            }
            ForEach(Array(c.lines.strings.enumerated()), id: \.offset) { _, l in Text(ticked(l)).font(.ui(14.5)).foregroundStyle(p.fg2) }
            if let n = c.note.string { Text(n).font(.ui(13.5)).foregroundStyle(p.fg3) }
        }
    }
    @ViewBuilder private var choices: some View {
        let all = c.choices.list, yes = all.first { $0.id.str == "yes" } ?? all.first ?? J(), rest = all.filter { $0.id.str != yes.id.str }.sorted { $0.id.str == "no" && $1.id.str != "no" }
        VStack(spacing: 8) {
            Button(yes.label.str) { answer(["choice": yes.id.str]) }.buttonStyle(Press(kind: .ink, height: 50))
            // What's allowed is never cut short: a long one has a line of its own, and No comes last.
            if rest.contains(where: { $0.label.str.count > 17 }) { ForEach(rest.reversed(), id: \.id.str) { choice($0, lines: 3) } }
            else { ForEach(Array(stride(from: 0, to: rest.count, by: 2)), id: \.self) { i in pair { ForEach(rest[i..<min(i + 2, rest.count)], id: \.id.str) { choice($0) } } } }
        }
    }

    private func choice(_ o: J, lines: Int = 1) -> some View {
        Button { answer(["choice": o.id.str]) } label: { Text(ticked(lines > 1 ? o.full.string ?? o.label.str : o.label.str, 14.5)) }.buttonStyle(Press(kind: o.id.str == "no" ? .danger : .quiet, height: 46, lines: lines)).accessibilityLabel(o.full.str)
    }

    @ViewBuilder private var question: some View {
        let some = !c.options.list.isEmpty
        // On its side, the choices have the taller half: a long question would leave none of them in sight.
        if !compact, some, height == .compact {
            HStack(alignment: .top, spacing: 18) {
                VStack(alignment: .leading, spacing: 13) { Upto(133, over: p.card) { head(c.title.str).frame(maxWidth: .infinity, alignment: .leading) }; skips }.frame(width: 290)
                Upto(192, over: p.card) { options }.sensoryFeedback(.selection, trigger: picked)
            }
        } else {
            head(c.title.str)
            if !compact { if some { Upto(330, over: p.card) { options }.sensoryFeedback(.selection, trigger: picked) }; skips }
        }
    }
    private var skips: some View {
        HStack(spacing: 8) { Button("Skip") { answer([:]) }.buttonStyle(Press(kind: .quiet, height: 46)); if !picked.isEmpty { Button("Answer") { busy = true; Task { if await store.run("submit", ["id": session, "ask": c.id.str]).how.str != "sent" { busy = false } } }.buttonStyle(Press(kind: .ink, height: 46)) } }
    }
    private var options: some View {
        VStack(spacing: 6) { ForEach(Array(c.options.list.enumerated()), id: \.offset) { _, o in
                    let on = picked.contains(o.label.str)
                    Button { store.act("pickAnswer", ["id": session, "it": c.id.str, "label": o.label.str]) } label: {
                        HStack(spacing: 12) { VStack(alignment: .leading, spacing: 2) { Text(o.label.str).font(.ui(16, .medium)).foregroundStyle(p.fg); if let d = o.detail.string, !d.isEmpty { Text(d).font(.ui(14)).foregroundStyle(p.fg3) } }.multilineTextAlignment(.leading); Spacer(minLength: 0)
                            if c.multi.bool || on { Image(systemName: on ? "checkmark" : "circle").font(.system(size: 14, weight: on ? .bold : .regular)).foregroundStyle(on ? p.fg : p.fg4) } }
                        .padding(.horizontal, 14).padding(.vertical, 10).background(on ? p.fill : p.well, in: .rect(cornerRadius: 14, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(on ? p.fg3 : .clear, lineWidth: 1) }.contentShape(.rect)
                    }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
                } }
    }

    private var plan: some View { Halves(on: !compact) {
        Button { whole = true } label: { VStack(alignment: .leading, spacing: 6) { head(c.plan.string ?? c.title.str, sub: c.sub.str); if !compact { Prose(md: J(Array(c.md.list.prefix(2)).map { $0.v ?? NSNull() }), size: 15).equatable().frame(maxHeight: 84, alignment: .top).clipped().allowsHitTesting(false) } }.contentShape(.rect) }.buttonStyle(.plain)
    } answers: {
        if !compact { VStack(spacing: 8) { Button("Read the plan") { whole = true }.buttonStyle(Press(kind: .ink)); pair { Button("Keep planning") { answer(["approved": false]) }.buttonStyle(Press(kind: .quiet, height: 46)); if let first = c.choices.list.first { Button("Approve") { answer(["approved": true, "mode": first.mode.str]) }.buttonStyle(Press(kind: .quiet, height: 46)) } } } }
    } }

    private var confirm: some View { Halves(on: !compact) {
        head(c.title.str)
        if !compact {
            VStack(spacing: 7) { ForEach(Array(c.facts.list.enumerated()), id: \.offset) { _, f in HStack(alignment: .firstTextBaseline) { Text(f[0].str).foregroundStyle(p.fg3); Spacer(minLength: 16); Text(f[1].str).foregroundStyle(p.fg).multilineTextAlignment(.trailing).textSelection(.enabled) }.font(.ui(15)) } }
            if !c.commands.strings.isEmpty { Text(c.commands.strings.joined(separator: "\n")).font(.code(13)).foregroundStyle(p.fg2).padding(12).frame(maxWidth: .infinity, alignment: .leading).background(p.well, in: .rect(cornerRadius: 13, style: .continuous)) }
        }
    } answers: {
        if !compact {
            VStack(spacing: 8) { Button(c.yes.string ?? "Yes") { answer(["choice": "yes"]) }.buttonStyle(Press(kind: .ink, height: 50)); pair { Button(c.no.string ?? "No") { answer(["choice": "no"]) }.buttonStyle(Press(kind: .quiet, height: 46)); if let o = c.other.string { Button(o) { answer(["choice": "other"]) }.buttonStyle(Press(kind: .quiet, height: 46)) } } }
        }
    } }
}

/// What's asked, and its answers under it; beside it with the phone on its side, where one over the other doesn't fit.
private struct Halves<Asked: View, Answers: View>: View {
    var on = true
    @ViewBuilder var asked: Asked
    @ViewBuilder var answers: Answers
    @Environment(\.p) private var p
    @Environment(\.verticalSizeClass) private var height
    var body: some View {
        if on, height == .compact {
            HStack(alignment: .top, spacing: 18) {
                Upto(192, over: p.card) { VStack(alignment: .leading, spacing: 13) { asked }.frame(maxWidth: .infinity, alignment: .leading).environment(\.whole, true) }
                VStack(spacing: 8) { answers }.frame(width: 290)
            }
        } else { VStack(alignment: .leading, spacing: 13) { asked; answers } }
    }
}
extension EnvironmentValues { @Entry fileprivate var whole = false }
/// As tall as what's in it, up to a height it scrolls from. There's more of what's being allowed: said, so none of it is allowed unseen.
private struct Upto<C: View>: View {
    var most: CGFloat; var over: Color?; @ViewBuilder var content: C
    @Environment(\.p) private var p
    @Environment(\.whole) private var whole
    @State private var more = false
    init(_ most: CGFloat, over: Color? = nil, @ViewBuilder content: () -> C) { self.most = most; self.over = over; self.content = content() }
    var body: some View {
        // In one that scrolls already, it's that one's to do.
        if whole { content } else {
            ScrollView { content }.frame(maxHeight: most).fixedSize(horizontal: false, vertical: true).scrollBounceBehavior(.basedOnSize)
                .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.containerSize.height < $0.contentSize.height - 4 } action: { _, m in more = m }
                .overlay(alignment: .bottom) { if more, let over { LinearGradient(colors: [over.opacity(0), over], startPoint: .top, endPoint: .bottom).frame(height: 52).overlay(alignment: .bottom) { Image(systemName: "chevron.compact.down").font(.system(size: 18, weight: .semibold)).foregroundStyle(p.fg2).padding(.bottom, 5) }.allowsHitTesting(false) } }
        }
    }
}

/// The whole edit, or the whole plan, with its answers still at the bottom.
struct WholeSheet: View {
    var session: String; var c: J; var answer: ([String: Any]) -> Void
    @Environment(\.p) private var p
    @Environment(\.dismiss) private var dismiss
    @Environment(\.verticalSizeClass) private var height
    var body: some View {
        NavigationStack {
            ScrollView { Group {
                if c.kind.str == "plan" { VStack(alignment: .leading, spacing: 14) { if let t = c.plan.string { Text(t).font(.ui(27, .semibold)).tracking(-0.6).foregroundStyle(p.fg) }; Prose(md: c.md, size: 17).equatable() }.padding(.horizontal, 22).padding(.vertical, 8) }
                else { DiffLines(lines: c.diff.lines.list, path: c.diff.path.str, size: 12.5); if c.diff.cut.bool { Text("The rest of this diff is too long to show here.").font(.ui(15)).foregroundStyle(p.warn).padding(20) } }
            }.padding(.bottom, 24) }
            .background(p.card)
            .safeAreaBar(edge: .bottom) { Group {
                if c.kind.str == "plan" { (height == .compact ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(VStackLayout(spacing: 8))) {
                    ForEach(Array(c.choices.list.enumerated()), id: \.offset) { i, choice in
                        Button(choice.label.str) { answer(["approved": true, "mode": choice.mode.str]) }
                            .buttonStyle(Press(kind: i == 0 ? .ink : .quiet, height: i == 0 ? 50 : 46))
                    }
                } }
                else { HStack(spacing: 8) { Button("Deny") { answer(["choice": "no"]) }.buttonStyle(Press(kind: .danger, height: 50)); Button("Allow once") { answer(["choice": "yes"]) }.buttonStyle(Press(kind: .ink, height: 50)) } }
            }.padding(.horizontal, 16).padding(.bottom, 4) }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { dismiss() } }
                if c.kind.str == "plan" { ToolbarItem(placement: .topBarTrailing) { Menu { Button("Implement in a new worktree…", icon: "git.branch") { other("worktree") }; Button("Save plan…", systemImage: "square.and.arrow.down") { other("save") } } label: { Image(systemName: "ellipsis") }.accessibilityLabel("Plan actions") } }
                ToolbarItem(placement: .principal) { if c.diff.exists { Text(c.diff.path.str).font(.code(14, .medium)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.head) } } }
        }.presentationDragIndicator(.hidden).tint(p.fg)
    }
    private func other(_ kind: String) {
        let plan = c.tool.str
        dismiss()
        Task {
            try? await Task.sleep(for: .seconds(0.4))
            guard !Task.isCancelled, Store.shared.current == session else { return }
            Store.shared.sheet("plan", ["id": session, "plan": plan, "kind": kind])
        }
    }
}

/// A credential, typed into a masked field: it goes to the session's memory and nowhere else.
private struct SecretFields: View {
    var c: J; var compact: Bool; var done: (String?) -> Void
    @Environment(\.p) private var p
    @Environment(\.tight) private var tight
    @State private var value = ""
    @State private var shown = false
    private func hand() { if value.count >= 8 { done(value) } }
    var body: some View {
        VStack(alignment: .leading, spacing: 3) { (Text("Provide ").font(.ui(17, .semibold)) + Text(c.title.str).font(.code(15, .medium)) + Text("?").font(.ui(17, .semibold))).foregroundStyle(p.fg); if !tight { Text(c.sub.str).font(.ui(14)).foregroundStyle(p.fg3) } }
        if !tight { Text(c.text.str).font(.ui(15)).foregroundStyle(p.fg2) }
        HStack(spacing: 4) {
            Group { if shown { TextField("Value", text: $value) } else { SecureField("Value", text: $value) } }.submitLabel(.go).onSubmit(hand).font(.code(15)).textInputAutocapitalization(.never).autocorrectionDisabled().tint(p.accent).padding(.leading, 16)
            Button { shown.toggle() } label: { Image(systemName: shown ? "eye.slash" : "eye").foregroundStyle(p.fg3).frame(width: 44, height: 46) }.buttonStyle(.plain).accessibilityLabel(shown ? "Hide the value" : "Show the value")
        }.background(p.fill, in: .capsule)
        if !tight, !value.isEmpty, value.count < 8 { Text("At least 8 characters").font(.ui(13.5)).foregroundStyle(p.fg3) }
        HStack(spacing: 8) { Button("Decline") { value = ""; done(nil) }.buttonStyle(Press(kind: .quiet, height: 46)); Button("Provide", action: hand).buttonStyle(Press(kind: .ink, height: 46)).disabled(value.count < 8) }
    }
}

/// A sign-in the agent needs, step by step.
private struct SignInFields: View {
    var session: String; var c: J
    @Environment(\.p) private var p
    @Environment(\.tight) private var tight
    @Environment(\.verticalSizeClass) private var height
    @State private var value = ""
    private func send(_ a: String, _ more: [String: Any] = [:]) { Store.shared.act("signin", ["id": session, "it": c.id.str, "do": more.merging(["action": a]) { x, _ in x }]) }
    private func open() { if let u = c.url.string { Store.shared.act("open", ["url": u]) } }
    @State private var sending = false
    private var typed: String { value.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func hand() { let v = typed; guard !v.isEmpty, !sending, !c.busy.bool else { return }; sending = true
        // Not taken: it's still there to send again.
        Task { if await Store.shared.run("signin", ["id": session, "it": c.id.str, "do": ["action": "submit", "value": v]]).bool, typed == v { value = "" }; sending = false }
    }
    private var site: String { c.site.str.isEmpty ? "the page" : String(c.site.str.split(separator: "/").first ?? "") }
    private func ink(_ t: String, _ f: @escaping () -> Void) -> some View { Button(t, action: f).buttonStyle(Press(kind: .ink, height: 48)) }
    private func quiet(_ t: String, _ f: @escaping () -> Void) -> some View { Button(t, action: f).buttonStyle(Press(kind: .quiet, height: 46)) }
    /// Side by side, or one above the other where its words need the room.
    @ViewBuilder private func beside(_ t: String, _ f: @escaping () -> Void) -> some View { if t.count > 17, height != .compact { VStack(spacing: 8) { ink(t, f); later } } else { HStack(spacing: 8) { later; ink(t, f) } } }
    private func wait(_ t: String) -> some View { Text(t).font(.ui(15)).foregroundStyle(p.fg2).shine() }
    private var later: some View { quiet(c.back.bool && !["list", "token"].contains(c.step.str) ? "Back" : "Later") { send("later") } }
    var body: some View {
        let step = c.step.str
        VStack(alignment: .leading, spacing: 3) { if tight, let e = c.error.string { Text(e).font(.ui(14.5)).foregroundStyle(p.danger).lineLimit(1) } else { Text("Sign in\(step != "list" && c.name.exists ? " to \(c.name.str)" : "")\(c.on.exists ? " on \(c.on.str)" : "")?").font(.ui(17, .semibold)).foregroundStyle(p.fg) } }
            // Typed for one step, it isn't another's.
            .onChange(of: "\(c.id.str) \(c.name.str) \(step)") { value = "" }
        if step == "ask", let w = c.warning.string { Text(w).font(.ui(14.5)).foregroundStyle(p.warn) }
        if !tight, let e = c.error.string { Text(e).font(.ui(14.5)).foregroundStyle(p.danger).textSelection(.enabled) }
        if step == "list" {
            Upto(height == .compact ? 124 : 380, over: p.card) { VStack(spacing: 6) { ForEach(c.rows.list, id: \.target.str) { r in let isIn = r.state.str == "in"; Button { send("pick", ["target": r.target.str]) } label: { HStack { Text(r.name.str).font(.ui(16, .medium)).foregroundStyle(p.fg); Spacer(); Text(isIn ? r.who.string ?? "Signed in" : "Sign in").font(.ui(14)).foregroundStyle(isIn ? p.fg3 : p.accentText) }.padding(.horizontal, 14).frame(height: 46).background(p.well, in: .rect(cornerRadius: 14, style: .continuous)) }.buttonStyle(.plain).disabled(isIn) } } }
            later
        } else if c.ended.bool {
            if step == "typed", let t = c.term.string { Text(t).font(.code(12)).foregroundStyle(p.fg2).lineLimit(8) }
            HStack(spacing: 8) { later; ink("Try again") { send("retry") } }
        } else {
            switch step {
            case "ask": if c.busy.bool { wait("Starting"); later } else { VStack(spacing: 8) { ink("Sign in") { send("start") }; HStack(spacing: 8) { later; if c.canToken.bool { quiet("Use a token") { send("token") } } } } }
            case "browser": wait(c.busy.bool ? "Starting" : "Finish in the page"); if c.url.exists, !c.busy.bool { beside(c.open.bool ? "Open \(site)" : "Open again", open) } else { later }
            case "code":
                if c.expired.bool { Text("This code expired").font(.ui(15)).foregroundStyle(p.fg2); HStack(spacing: 8) { later; ink("New code") { send("retry") } } }
                else {
                    Button { UIPasteboard.general.string = c.code.str } label: { HStack(spacing: 10) { Text(c.code.str).font(.code(25, .medium)).tracking(2).foregroundStyle(p.fg); Image(systemName: "square.on.square").foregroundStyle(p.fg3) }.frame(maxWidth: .infinity).frame(height: 60).background(p.well, in: .rect(cornerRadius: 14, style: .continuous)) }.buttonStyle(.plain).accessibilityHint("Copies the code")
                    beside("Copy and open \(site)") { UIPasteboard.general.string = c.code.str; open() }
                }
            case "paste", "token":
                Group { if step == "token" { SecureField("Token", text: $value) } else { TextField("Paste the code from the page", text: $value) } }.submitLabel(.go).onSubmit(hand).font(.code(15)).textInputAutocapitalization(.never).autocorrectionDisabled().tint(p.accent).padding(.horizontal, 16).frame(height: 46).background(p.fill, in: .capsule)
                (tight ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(VStackLayout(spacing: 8))) { ink(sending || c.busy.bool ? "Signing in" : step == "token" ? "Sign in" : "Continue", hand).disabled(typed.isEmpty || sending || c.busy.bool)
                    HStack(spacing: 8) { later; if step == "paste" { quiet("Open page", open) } else if let u = c.tokenUrl.string { quiet("New token") { Store.shared.act("open", ["url": u]) } }; if step == "token", c.back.bool { quiet("Back") { send("back") } } } }
            case "typed":
                ScrollView { Text(c.term.str).font(.code(12)).foregroundStyle(p.fg2).frame(maxWidth: .infinity, alignment: .leading).padding(12) }.defaultScrollAnchor(.bottom).frame(maxHeight: height == .compact ? 56 : 170).background(p.well, in: .rect(cornerRadius: 13, style: .continuous))
                HStack(spacing: 8) { TextField("Type, then return", text: $value).font(.code(15)).textInputAutocapitalization(.never).autocorrectionDisabled().tint(p.accent).padding(.horizontal, 16).frame(height: 46).background(p.fill, in: .capsule).onSubmit { send("keys", ["value": value + "\r"]); value = "" }; Button("↑") { send("keys", ["value": "\u{1b}[A"]) }.buttonStyle(Press(kind: .quiet, height: 46, wide: false)); Button("↓") { send("keys", ["value": "\u{1b}[B"]) }.buttonStyle(Press(kind: .quiet, height: 46, wide: false)) }
                if !tight { later }
            case "command":
                Text(c.command.str).font(.code(13.5)).foregroundStyle(p.fg).padding(12).frame(maxWidth: .infinity, alignment: .leading).background(p.well, in: .rect(cornerRadius: 13, style: .continuous))
                if c.ran.bool { VStack(spacing: 8) { ink("Done") { send("done") }; HStack(spacing: 8) { later; if c.canSave.bool { quiet("Done, and remember") { send("done", ["save": true]) } } } } }
                else { HStack(spacing: 8) { later; ink("Open in terminal") { Store.shared.act("signInTerminal", ["id": session, "it": c.id.str]) } } }
            default: wait("Signing in")
            }
        }
    }
}
