import SwiftUI

// Pull requests and issues, as the core says them (mobile/core/src/views/github.ts): the lists here, one of them in
// GithubItem.swift, its files, checks and guide in GithubFiles.swift.

extension Palette {
    var merged: Color { dark ? .init(hex: 0xA58BFF) : .init(hex: 0x6D47D9) }
    func tone(_ t: String) -> Color { switch t { case "good": ok; case "danger": danger; case "warning": warn; case "accent": accentText; default: fg3 } }
    func state(_ s: String) -> Color { switch s { case "open": ok; case "merged", "done": merged; case "closed": danger; default: fg3 } }
}
/// Under a bar at the top: what scrolls by there doesn't show through it.
struct TopFade: View {
    @Environment(\.p) private var p
    var body: some View { LinearGradient(stops: [.init(color: p.ground.opacity(0.96), location: 0), .init(color: p.ground.opacity(0.94), location: 0.88), .init(color: p.ground.opacity(0), location: 1)], startPoint: .top, endPoint: .bottom).padding(.bottom, -10).ignoresSafeArea().allowsHitTesting(false) }
}
extension Nav {
    /// To one of them; back to it when it's among the screens already open.
    func item(_ at: [String: Any]) { let r = Route.item(jsonText(at)); if let i = path.firstIndex(of: r) { path.removeLast(path.count - 1 - i) } else { go(r) } }
}
func stateIcon(_ s: String, pull: Bool) -> String { switch s { case "merged": "git.merge"; case "done": "checkmark.circle"; case "dropped": "slash.circle"; case "closed": pull ? "git.closed" : "xmark"; case "draft": "git.draft"; default: pull ? "git.request" : "smallcircle.filled.circle" } }

/// Someone's picture, asked for once by whichever machine the project is on.
struct Face: View {
    var who: J; var on: String; var size: CGFloat = 22
    @Environment(\.p) private var p
    @State private var im: UIImage?
    @MainActor private static let kept = NSCache<NSString, UIImage>()
    @MainActor private static var asking: [String: Task<UIImage?, Never>] = [:]
    private var login: String { who.login.str }
    var body: some View {
        Group { if let i = im ?? Self.kept.object(forKey: login as NSString) { Image(uiImage: i).resizable().scaledToFill() } else { Image(systemName: who.team.bool ? "person.2.fill" : who.bot.bool ? "gearshape.fill" : "person.fill").font(.system(size: size * 0.44)).foregroundStyle(p.fg3) } }
            .frame(width: size, height: size).background(p.fill).clipShape(.circle).accessibilityHidden(true)
            .task(id: login) {
                im = Self.kept.object(forKey: login as NSString)
                guard im == nil, !who.team.bool, !login.isEmpty else { return }
                let l = login, m = on
                let t = Self.asking[l] ?? Task { (try? await Store.engine.call("gh.face", ["on": m, "login": l])).flatMap(picture) }
                Self.asking[l] = t
                let got = await t.value
                Self.asking[l] = nil
                if let got { Self.kept.setObject(got, forKey: l as NSString); if l == login { im = got } }
            }
    }
}

/// How its checks went, each its share of the ring.
struct CheckRing: View {
    var counts: J; var size: CGFloat = 16; var line: CGFloat = 2; var mark = true
    @Environment(\.p) private var p
    var body: some View {
        let ok = counts.passed.double ?? 0, bad = counts.failed.double ?? 0, all = max(1, ok + bad + (counts.pending.double ?? 0)), gap = ok == all || bad == all ? 0 : 0.03
        ZStack {
            Circle().stroke(p.lineStrong, lineWidth: line)
            if ok > 0 { Circle().trim(from: 0, to: max(0.02, ok / all - gap)).stroke(p.ok, style: .init(lineWidth: line, lineCap: .round)).rotationEffect(.degrees(-90)) }
            if bad > 0 { Circle().trim(from: 0, to: max(0.02, bad / all - gap)).stroke(p.danger, style: .init(lineWidth: line, lineCap: .round)).rotationEffect(.degrees(-90 + 360 * ok / all)) }
            if mark, bad > 0 { Image(systemName: "xmark").font(.system(size: size * 0.42, weight: .bold)).foregroundStyle(p.danger) } else if mark, ok == all { Image(systemName: "checkmark").font(.system(size: size * 0.42, weight: .bold)).foregroundStyle(p.ok) }
        }.padding(line / 2).frame(width: size, height: size).accessibilityElement(children: .ignore).accessibilityLabel(bad > 0 ? "Checks failed" : ok == all ? "Checks passed" : "Checks running")
    }
}

struct Chip: View {
    var l: J
    @Environment(\.p) private var p
    var body: some View {
        HStack(spacing: 5) { Circle().fill(Color(hex: UInt32(l.color.str, radix: 16) ?? 0x888888)).frame(width: 8, height: 8); Text(l["name"].str).font(.ui(12.5, .medium)).foregroundStyle(p.fg2).lineLimit(1) }
            .padding(.horizontal, 8).frame(height: 22).background(p.fill, in: .capsule)
    }
}
/// One after another, on as many lines as they need.
struct Flow: Layout {
    var gap: CGFloat = 6
    private func place(_ w: CGFloat, _ s: Subviews) -> (CGSize, [CGPoint]) {
        var at: [CGPoint] = [], x: CGFloat = 0, y: CGFloat = 0, tall: CGFloat = 0, wide: CGFloat = 0
        for v in s { let z = v.sizeThatFits(.init(width: w, height: nil)); if x > 0, x + z.width > w { x = 0; y += tall + gap; tall = 0 }; at.append(.init(x: x, y: y)); x += z.width + gap; wide = max(wide, x - gap); tall = max(tall, z.height) }
        return (.init(width: wide, height: y + tall), at)
    }
    func sizeThatFits(proposal q: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize { place(q.width ?? .infinity, subviews).0 }
    func placeSubviews(in r: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) { for (v, o) in zip(subviews, place(r.width, subviews).1) { v.place(at: .init(x: r.minX + o.x, y: r.minY + o.y), proposal: .init(width: r.width, height: nil)) } }
}

/// What went wrong reading, with the way on.
struct Trouble: View {
    var t: J; var at: [String: Any]; var again: () -> Void
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    private var store: Store { .shared }
    var body: some View {
        VStack(spacing: 14) {
            Text(t.text.str).font(.ui(17)).foregroundStyle(p.fg2).multilineTextAlignment(.center).textSelection(.enabled)
            if t.signIn.exists {
                if let s = t.signIn.session.string { Button("Sign in to GitHub") { store.perform(J(["gh.signIn", ["session": s]]), in: nav) }.buttonStyle(Press(kind: .ink, height: 44, wide: false)) }
                else { Text("Run `gh auth login` there.".ticks).font(.ui(15)).foregroundStyle(p.fg3); Button("Open a terminal") { nav.go(.terminal(jsonText(["on": at["on"] ?? "", "cwd": at["cwd"] ?? ""]))) }.buttonStyle(Press(kind: .ink, height: 44, wide: false)) }
            }
            if t.code.str == "needs_trust" { Button("Trust folder…") { var q = at; q["folder"] = t.folder.string; store.act("gh.trust", q) }.buttonStyle(Press(kind: .ink, height: 44, wide: false)) }
            else { if t.code.str == "gh_missing" { Button("Get GitHub CLI") { store.act("open", ["url": "https://cli.github.com"]) }.buttonStyle(Press(kind: .ink, height: 44, wide: false)); Button("Open a terminal") { nav.go(.terminal(jsonText(["on": at["on"] ?? "", "cwd": at["cwd"] ?? ""]))) }.buttonStyle(Press(kind: .quiet, height: 44, wide: false)) }; Button("Try again", action: again).buttonStyle(Press(kind: .quiet, height: 44, wide: false)) }
        }.padding(.horizontal, 36).padding(.vertical, 70).frame(maxWidth: .infinity)
    }
}
extension String { var ticks: AttributedString { ticked(self, 14) } }
/// Read again without success: what's shown is from before.
struct Old: View {
    var text: String; var act = "Try again"; var go: () -> Void
    @Environment(\.p) private var p
    var body: some View { HStack(spacing: 12) { Text(text).font(.ui(14.5)).foregroundStyle(p.fg2).fixedSize(horizontal: false, vertical: true); Spacer(minLength: 0); Button(act, action: go).font(.ui(14.5, .medium)).foregroundStyle(p.accentText).buttonStyle(.plain) }.padding(.horizontal, 14).padding(.vertical, 11).background(p.fill, in: .rect(cornerRadius: 14, style: .continuous)) }
}

struct GithubScreen: View {
    @State var kind: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    /// The other one's list is there on the way back to it.
    @State private var been: Set<String> = []
    var body: some View {
        ZStack { ForEach(["pr", "issue"], id: \.self) { k in if k == kind || been.contains(k) { GithubList(kind: k, on: $kind).opacity(k == kind ? 1 : 0).allowsHitTesting(k == kind).accessibilityHidden(k != kind) } } }
            .onChange(of: kind, initial: true) { been.insert(kind) }
            .background { Floor() }.navigationBarTitleDisplayMode(.inline)
    }
}

private struct GithubList: View {
    let kind: String; @Binding var on: String
    @Environment(Store.self) private var store
    @Environment(\.p) private var p
    @Environment(\.nav) private var nav
    @State private var text = ""
    @State private var naming = false
    @State private var name = ""
    @FocusState private var finding: Bool
    var body: some View {
        Watch(name: "gh-list", params: ["kind": kind]) { v in
            let machine = v.at.on.str
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    Picker("", selection: $on.animation(.smooth(duration: 0.2))) { Text("Pull requests").tag("pr"); Text("Issues").tag("issue") }.pickerStyle(.segmented).labelsHidden().padding(.horizontal, 16).padding(.top, 6)
                    HStack(spacing: 9) {
                        Image(systemName: "magnifyingglass").foregroundStyle(p.fg3)
                        TextField("Search", text: $text.said { store.tell("gh.find", ["kind": kind, "text": $0]) }).font(.ui(16)).tint(p.accent).autocorrectionDisabled().textInputAutocapitalization(.never).submitLabel(.search).focused($finding).onSubmit { store.act("gh.find", ["kind": kind, "text": text, "now": true]) }
                        if v.save.bool { Button("Save view") { name = ""; naming = true }.font(.ui(14.5, .medium)).foregroundStyle(p.accentText).buttonStyle(.plain) }
                    }.padding(.horizontal, 16).frame(height: 44).background(p.fill, in: .capsule).padding(.horizontal, 16).padding(.top, 12)
                    ScrollView(.horizontal) { HStack(spacing: 7) { ForEach(v.views.list, id: \.query.str) { x in chip(x) } }.padding(.horizontal, 16) }.scrollIndicators(.hidden).padding(.vertical, 12)
                    if let o = v.old.string { Old(text: o) { again() }.padding(.horizontal, 16).padding(.bottom, 8) }
                    if v.trouble.exists { Trouble(t: v.trouble, at: (v.at.v as? [String: Any] ?? [:]).merging(["kind": kind]) { a, _ in a }) { again() } }
                    ForEach(Array(v.groups.list.enumerated()), id: \.offset) { i, g in
                        if let t = g.title.string { HStack(spacing: 6) { Text(t); Text("\(g.rows.list.count)").foregroundStyle(p.fg4) }.font(.ui(14, .medium)).foregroundStyle(p.fg3).padding(.horizontal, 18).padding(.top, i == 0 ? 4 : 20).padding(.bottom, 4).accessibilityAddTraits(.isHeader) }
                        ForEach(g.rows.list, id: \.n.int) { r in Button { open(v.at, r) } label: { GithubRow(r: r, pull: kind == "pr", on: machine).equatable() }.buttonStyle(RowPress()).padding(.horizontal, 8) }
                    }
                    if let m = v.more.string { Button { store.act("gh.more", ["kind": kind]) } label: { HStack(spacing: 8) { Text("Show more").shine(v.paging.bool); Text(m).foregroundStyle(p.fg3) } }.buttonStyle(Press(kind: .quiet, height: 44)).disabled(v.paging.bool).padding(16) }
                    if let e = v.empty.string { Text(e).font(.ui(16)).foregroundStyle(p.fg3).frame(maxWidth: .infinity).padding(.top, 110) }
                    if v.loading.bool || !v.exists { Late { Waiting() }.frame(maxWidth: .infinity).padding(.top, 110) }
                    else if !v.at.exists { VStack(spacing: 16) { Text("Which project?").font(.ui(17)).foregroundStyle(p.fg2); Button("Choose a project") { store.sheet("gh-projects") }.buttonStyle(Press(kind: .ink, height: 46, wide: false)) }.frame(maxWidth: .infinity).padding(.top, 110) }
                }.padding(.bottom, 30)
            }
            .scrollDismissesKeyboard(.interactively).scrollEdgeEffectStyle(.soft, for: .all)
            .refreshable { await store.run("gh.again:\(kind)") }
            .onAppear { store.act("gh.seen", ["kind": kind]) }
            .onChange(of: v.query.str, initial: true) { _, q in if !finding || q != text { text = q } }
            .alert("Save view", isPresented: $naming) { TextField("Name", text: $name); Button("Cancel", role: .cancel) {}; Button("Save") { store.act("gh.save", ["kind": kind, "name": name]) } }
            .safeAreaBar(edge: .top) { Color.clear.frame(height: 1).background { TopFade() } }
            .safeAreaBar(edge: .bottom) { VStack(spacing: 10) { ToastView(); if kind == "issue", on == kind, v.at.exists, !v.trouble.exists { Button { store.sheet("gh-new", ["on": machine, "cwd": v.at.cwd.str]) } label: { Label("New issue", systemImage: "plus") }.buttonStyle(Press(kind: .ink, height: 50)) } }.frame(maxWidth: .infinity).padding(.horizontal, 16).padding(.bottom, 4).background { Fade() } }
            .toolbar { if on == kind { ToolbarItem(placement: .principal) { Button { store.sheet("gh-projects") } label: { VStack(spacing: 1) { HStack(spacing: 5) { Text(v.project.string ?? "Project").font(.ui(16, .semibold)).foregroundStyle(p.fg).lineLimit(1).truncationMode(.middle); Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(p.fg3) }; if let m = v.machine.string { Text(m).font(.ui(12.5)).foregroundStyle(p.fg3).lineLimit(1) } }.frame(maxWidth: 230) }.accessibilityHint("Another project") } } }
        }
    }
    private func again() { store.act("gh.again:\(kind)") }
    private func open(_ at: J, _ r: J) { nav.item(["on": at.on.str, "cwd": at.cwd.str, "kind": kind, "number": r.n.int ?? 0]) }
    private func chip(_ x: J) -> some View {
        let is_ = x.on.bool
        return Button { finding = false; store.act("gh.view", ["kind": kind, "query": x.query.str]) } label: { Text(x["name"].str).font(.ui(14.5, .medium)).foregroundStyle(is_ ? p.inkFg : p.fg).padding(.horizontal, 13).frame(height: 34).background(is_ ? p.ink : p.fill, in: .capsule).contentShape(.capsule) }.buttonStyle(.plain).accessibilityAddTraits(is_ ? .isSelected : [])
            .contextMenu { if let i = x.id.string { Button("Remove view", systemImage: "trash", role: .destructive) { store.act("gh.unsave", ["kind": kind, "id": i]) } } }
    }
}

/// Whose it is, ringed by how its checks went; what it is; and what it waits for.
private struct GithubRow: View, Equatable {
    var r: J; var pull: Bool; var on: String
    @Environment(\.p) private var p
    nonisolated static func == (a: GithubRow, b: GithubRow) -> Bool { a.r == b.r && a.pull == b.pull && a.on == b.on }
    var body: some View {
        HStack(alignment: .top, spacing: 13) {
            Face(who: r.who, on: on, size: 34).padding(5).overlay { if r.checks.exists { CheckRing(counts: r.checks, size: 44, line: 1.75, mark: false).accessibilityHidden(true) } }
                .overlay(alignment: .bottomTrailing) { if r.state.str != "open" { Image(icon: stateIcon(r.state.str, pull: pull)).accessibilityHidden(true).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(p.state(r.state.str)).frame(width: 20, height: 20).background(p.card, in: .circle).overlay { Circle().strokeBorder(p.cardStroke) } } }
            VStack(alignment: .leading, spacing: 5) {
                Text(r.title.str).font(.ui(16.5, .medium)).foregroundStyle(r.state.str == "draft" ? p.fg2 : p.fg).lineLimit(2).multilineTextAlignment(.leading)
                HStack(spacing: 8) {
                    Text("#\(String(r.n.int ?? 0)) · \(r.at.date.map { ago($0) } ?? "")").monospacedDigit().fixedSize()
                    ForEach(Array(r.flags.list.enumerated()), id: \.offset) { _, f in Text(f[0].str).foregroundStyle(p.tone(f[1].str)).lineLimit(1) }
                    ForEach(r.pulls.list, id: \.n.int) { x in HStack(spacing: 3) { Image(icon: stateIcon(x.state.str, pull: true)).font(.system(size: 11)).foregroundStyle(p.state(x.state.str)); Text("#\(String(x.n.int ?? 0))") }.fixedSize().accessibilityElement(children: .ignore).accessibilityLabel("Pull request \(String(x.n.int ?? 0)), \(x.state.str)") }
                    Spacer(minLength: 0)
                    if let n = r.stack.int { HStack(spacing: 3) { Image(systemName: "square.3.layers.3d").font(.system(size: 11)); Text("\(n)") }.fixedSize().accessibilityElement(children: .ignore).accessibilityLabel("Stack of \(n)") }
                    if let n = r.comments.int { HStack(spacing: 3) { Image(systemName: "bubble").font(.system(size: 11)); Text("\(n)") }.fixedSize().accessibilityElement(children: .ignore).accessibilityLabel("\(n) comments") }
                    if pull { Counts(add: r.add.int ?? 0, del: r.del.int ?? 0, size: 12.5).fixedSize() }
                    ForEach(r.people.list, id: \.login.str) { Face(who: $0, on: on, size: 18) }
                }.font(.ui(14)).foregroundStyle(p.fg3)
                if let i = r["into"].string { Text("into \(i)").font(.code(12.5)).foregroundStyle(p.fg3).lineLimit(1).truncationMode(.middle) }
                if !r.labels.list.isEmpty { Flow { ForEach(r.labels.list, id: \.name.str) { Chip(l: $0) } } }
            }.padding(.top, 2)
        }.padding(.horizontal, 8).padding(.vertical, 11).frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
            // The line that joins a stack, from one to the next.
            .background(alignment: .topLeading) { VStack(spacing: 48) { Rectangle().fill(r.above.bool ? p.lineStrong : .clear).frame(height: 9); Rectangle().fill(r.below.bool ? p.lineStrong : .clear) }.frame(width: 1.5).padding(.leading, 29.25) }
            .accessibilityElement(children: .combine).accessibilityValue([r.state.str == "open" ? nil : r.state.str, r.said.string].compactMap { $0 }.joined(separator: ", "))
    }
}
