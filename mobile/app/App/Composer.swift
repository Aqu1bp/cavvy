import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The message box: a session's, or a new one's. Its text is the field's; the draft, what's attached and what's sent
/// are the core's (mobile/core/src/composer.ts).
struct Composer: View {
    /// No session: a new one's.
    var id: String?
    /// The session's view, or Home's: its model, its mode, whether it's working.
    var v: J
    var box: J
    @FocusState.Binding var typing: Bool
    var open = false
    var offline = false
    var sent: (() -> Void)?
    @Environment(\.p) private var p
    @State private var text = ""
    @State private var spot: TextSelection?
    @State private var rev = -1
    /// What the core put here: not something typed, nor a paste.
    @State private var given: String?
    /// What was selected before the text last changed: what a paste takes the place of.
    @State private var held: Range<Int>?
    /// The text as of the last change looked at.
    @State private var heard = ""
    private struct Query: Equatable { let draft: String; let text: String; let cursor: Int }
    @State private var suggestions: Live?
    @State private var query: Query?
    @State private var asked = 0
    @State private var photos: [PhotosPickerItem] = []
    @State private var choosing = false
    @State private var files = false
    @State private var camera = false
    private struct Place: Identifiable {
        let id = UUID()
        let draft: String
        let folder: String
        let original: String
        let range: Range<Int>
    }
    @State private var dictating: Place?
    /// Where the text is, once there's more of it than shows.
    @State private var long = CGRect.zero
    private var store: Store { .shared }
    private var at: [String: Any] { id.map { ["id": $0] } ?? [:] }
    private var full: Bool { typing || open || !text.isEmpty || !box.attachments.list.isEmpty }
    private var busy: Bool { v.busy.bool }
    private var carded: Bool { box.answering.exists }
    private var ready: Bool {
        let written = box.answering.formText.bool ? !text.isEmpty : !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return written || !box.attachments.list.isEmpty || !box.comments.list.isEmpty || (carded && !box.picked.list.isEmpty)
    }
    /// A new one with no machine yet: it can be written, not sent or given files.
    private var nowhere: Bool { id == nil && (!v.on.exists || v.going.bool) }
    private var hint: String { offline ? "Write a note" : box.placeholder.string ?? (id == nil ? "Describe the work" : "Reply") }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !picks.isEmpty { menu }
            if let problem = choices.error.string { Text(problem).font(.ui(13)).foregroundStyle(p.warn) }
            if !box.attachments.list.isEmpty || !box.comments.list.isEmpty || box.blocked.exists { attached }
            if let reason = v.compareBlocked.string, reason != v.several.string {
                Text(reason).font(.ui(13.5)).foregroundStyle(p.warn).padding(.horizontal, 18).padding(.top, 8)
            }
            HStack(alignment: .center, spacing: 4) {
                if !full { plus }
                TextField(hint, text: $text, selection: $spot, prompt: Text(hint).foregroundStyle(p.fg3), axis: .vertical).font(.ui(17)).foregroundStyle(p.fg).lineLimit(1...7).focused($typing).tint(p.accent)
                    .padding(.leading, full ? 18 : 2).padding(.vertical, 14).tapsToType { typing = true }
                    .onGeometryChange(for: CGRect.self) { $0.size.height > 172 ? $0.frame(in: .named("box")) : .zero } action: { long = $0 }
                if !full { microphone; send }
            }.padding(.trailing, full ? 16 : 7).padding(.leading, full ? 0 : 5)
            if full {
                HStack(spacing: 2) {
                    if !offline { plus }
                    if !carded && !offline {
                        Button { store.sheet("models", at) } label: { HStack(spacing: 6) { AgentMark(agent: v.model.provider.str, size: 15); if !(busy && ready && !carded && box.other.exists) { Text(v.several.string ?? v.model.name.str).foregroundStyle(p.fg) } }.chip() }.accessibilityLabel(v.several.string ?? v.model.name.str).opacity(nowhere ? 0 : 1).disabled(nowhere)
                        modes.opacity(nowhere ? 0 : 1).disabled(nowhere)
                    }
                    if offline { microphone }
                    Spacer(minLength: 0)
                    if offline { copy } else { microphone; send }
                }.padding(.leading, 5).padding(.trailing, 7).padding(.bottom, 7).transition(.opacity)
            }
        }
        .buttonStyle(.plain)
        // Never .interactive(), here or on anything else a menu opens over: that glass takes the menu's touches.
        .pane(27).coordinateSpace(.named("box")).swipesAway($typing, but: long)
        .animation(.smooth(duration: 0.28), value: full).animation(.smooth(duration: 0.22), value: picks.count).animation(.smooth(duration: 0.22), value: box.attachments)
        .photosPicker(isPresented: $choosing, selection: $photos, maxSelectionCount: 8, matching: .images)
        .fileImporter(isPresented: $files, allowedContentTypes: [.item], allowsMultipleSelection: true) { r in let to = box.draft.str; Task { for u in (try? r.get()) ?? [] { attach(await Picked.file(u), u.lastPathComponent, to) } } }
        .sheet(item: $dictating) { place in
            Dictation { speech in await insert(speech, at: place) }
        }
        .fullScreenCover(isPresented: $camera) { Camera { im in let to = box.draft.str; Task { attach(await Picked.taken(im), "that picture", to) } }.ignoresSafeArea() }
        .onChange(of: photos) { _, items in guard !items.isEmpty else { return }; photos = []; let to = box.draft.str; Task { for i in items { let d = try? await i.loadTransferable(type: Data.self); attach(d == nil ? nil : await Picked.photo(d!), "that picture", to) } } }
        .onChange(of: box.rev.int, initial: true) { _, n in if let n, n != rev { rev = n; if box.text.str != text { given = box.text.str; text = box.text.str; spot = .init(insertionPoint: text.endIndex) } } }
        .onChange(of: text) { was, now in changed(was, now) }
        .task(id: text) { caughtUp() }
        .onDisappear { dictating = nil; caughtUp() }
        .onChange(of: spot) { held = marked; look() }
        // Another machine's box: what's offered is the one before it's.
        .onChange(of: box.draft.str) { dictating = nil; look() }
        .onChange(of: v.cwd.str) { dictating = nil }
        .onChange(of: typing) { look() }
    }

    private var copy: some View {
        Button {
            copyNote(text)
            store.act("say", ["text": "Copied", "level": "info"])
        } label: {
            Label("Copy", systemImage: "doc.on.doc").font(.ui(15, .medium)).chip()
        }.disabled(!ready).opacity(ready ? 1 : 0.45)
    }

    @ViewBuilder private var microphone: some View {
        if !carded {
            Button {
                caughtUp()
                let end = text.utf16.count
                dictating = Place(draft: box.draft.str, folder: v.cwd.str, original: text, range: marked ?? end..<end)
                typing = false
            } label: {
                Image(systemName: "mic").font(.system(size: 18, weight: .medium))
                    .foregroundStyle(p.fg2).frame(width: 40, height: 42).contentShape(.circle)
            }.accessibilityLabel("Dictate").disabled(box.sending.bool)
        }
    }

    private func insert(_ speech: String, at place: Place) async -> Bool {
        func stillHere() -> Bool {
            dictating?.id == place.id && place.draft == box.draft.str && place.folder == v.cwd.str &&
                place.original == text && !carded && !box.sending.bool
        }
        guard stillHere() else { return false }
        var request = at
        request["draft"] = place.draft
        request["text"] = place.original
        request["speech"] = speech
        request["start"] = place.range.lowerBound
        request["end"] = place.range.upperBound
        let result = await store.run("insertSpeech", request)
        guard stillHere(), let next = result.text.string,
              let cursor = result.cursor.int else { return false }
        // A long transcript is reviewed text, never a pasted file.
        given = next
        heard = next
        text = next
        spot = .init(insertionPoint: String.Index(utf16Offset: cursor, in: next))
        store.tell("typed", says(next))
        return true
    }

    // MARK: Typing

    /// What the box is for: the card on screen, or nothing in particular; and which draft it shows.
    private func says(_ t: String) -> [String: Any] { at.merging(["text": t, "ask": box.answering.id.str, "draft": box.draft.str]) { a, _ in a } }
    /// SwiftUI drops a change that comes in the same frame as another: the draft catches up.
    private func caughtUp() { if text != heard { heard = text; store.tell("typed", says(text)) } }
    private func changed(_ was: String, _ now: String) {
        heard = now
        if now == given { given = nil; return look() }
        given = nil
        // A paste long enough to be a file is one, if the core says so.
        // By what came in, not by how much longer it got: it can take the place of as much.
        let (head, tail) = now.utf16.count > 80 ? around(was, now) : (0, 0), u = now.utf16
        let added = u.count > 80 ? String(now[u.index(u.startIndex, offsetBy: head)..<u.index(u.endIndex, offsetBy: -tail)]) : ""
        if added.count > 1000 || added.count { $0.isNewline } > 79 {
            Task {
                // What it took the place of is gone, as with any paste; what was typed since stays.
                if await store.run("pasted", at.merging(["text": added]) { a, _ in a }).bool, let r = text.range(of: added, range: text.utf16.index(text.startIndex, offsetBy: min(head, text.utf16.count))..<text.endIndex) ?? text.range(of: added) { text.removeSubrange(r) } else { store.tell("typed", says(text)) }
            }
            return
        }
        store.tell("typed", says(now))
        look()
    }
    /// How much of the text before and after a paste was there already (UTF-16), by what was selected; else by what's the same.
    private func around(_ was: String, _ now: String) -> (Int, Int) {
        let a = was.utf16, b = now.utf16
        if let h = held, h.upperBound <= a.count, b.count >= h.lowerBound + a.count - h.upperBound, b.starts(with: a.prefix(h.lowerBound)), b.suffix(a.count - h.upperBound).elementsEqual(a.suffix(a.count - h.upperBound)) { return (h.lowerBound, a.count - h.upperBound) }
        let same = zip(was, now).prefix { $0 == $1 }.count
        return (was.prefix(same).utf16.count, String(zip(was.dropFirst(same).reversed(), now.dropFirst(same).reversed()).prefix { $0 == $1 }.map(\.0)).utf16.count)
    }
    private var marked: Range<Int>? {
        guard let s = spot, case .selection(let r) = s.indices, r.upperBound <= text.endIndex else { return nil }
        let u = text.utf16
        return u.distance(from: u.startIndex, to: r.lowerBound)..<u.distance(from: u.startIndex, to: r.upperBound)
    }
    private var cursor: Int {
        if let s = spot, case .selection(let r) = s.indices, r.lowerBound <= text.endIndex { return text.utf16.distance(from: text.startIndex, to: min(r.upperBound, text.endIndex)) }
        return text.utf16.count
    }
    private var choices: J { query?.draft == box.draft.str ? (suggestions?.v ?? J()) : J() }
    private var picks: [J] { choices.picks.list }
    private func dismissSuggestions() { suggestions = nil; query = nil }

    /// Keep ordinary typing local. The core decides which token is at the cursor.
    private func look() {
        guard typing, !carded else { dismissSuggestions(); return }
        let position = cursor
        let head = text[..<String.Index(utf16Offset: position, in: text)]
        // A cheap prefilter only. An earlier email address or a completed
        // quoted path shouldn't send the draft across again on every edit.
        guard head.range(of: #"(^/\S*|(^|\s)([$@]\S*|@"[^"\n]*|@[^"\s./]+ [^"\n]{0,60}))$"#, options: .regularExpression) != nil else { dismissSuggestions(); return }
        let next = Query(draft: box.draft.str, text: text, cursor: position)
        guard next != query else { return }
        if query?.draft != next.draft { suggestions = Live("completions", at.merging(["draft": next.draft]) { a, _ in a }) }
        guard let suggestions else { return }
        query = next
        asked += 1
        store.tell("complete:\(suggestions.id)", ["text": text, "cursor": next.cursor, "rev": asked])
    }
    private func take(_ x: J, from menu: J) {
        // A tap can land while the next edit or project change is in flight.
        guard menu.rev.int == asked, query == Query(draft: box.draft.str, text: text, cursor: cursor),
              let start = menu.start.int, let end = menu.end.int, start <= end,
              let range = Range(NSRange(location: start, length: end - start), in: text) else { return }
        dismissSuggestions()
        text = text.replacingCharacters(in: range, with: x.insert.str)
        let u = text.utf16, i = u.index(u.startIndex, offsetBy: min(x.at.int ?? u.count, u.count)); spot = .init(insertionPoint: i)
    }
    private var menu: some View {
        let snapshot = choices
        return ScrollView { LazyVStack(spacing: 0) { ForEach(Array(snapshot.picks.list.enumerated()), id: \.offset) { _, x in
            Button { take(x, from: snapshot) } label: { HStack(spacing: 10) {
                Image(systemName: x.kind.str == "file" ? (x.name.str.hasSuffix("/") ? "folder" : "doc") : x.kind.str == "task" ? "lightbulb" : x.kind.str == "resource" ? "powerplug" : x.kind.str == "skill" ? "sparkles" : "command").font(.system(size: 13)).foregroundStyle(p.fg3).frame(width: 20)
                Text(x.name.str).font(x.kind.str == "task" ? .ui(15) : .code(14)).foregroundStyle(p.fg).lineLimit(1).truncationMode(x.kind.str == "task" ? .tail : .head).layoutPriority(1)
                if let d = x.detail.string { Text(d).font(.ui(14)).foregroundStyle(p.fg3).lineLimit(1) }
                Spacer(minLength: 0)
            }.padding(.horizontal, 16).frame(height: 40).contentShape(.rect) }
        } }.padding(.vertical, 6) }.frame(maxHeight: 206).fixedSize(horizontal: false, vertical: true).scrollBounceBehavior(.basedOnSize)
            .overlay(alignment: .bottom) { Rectangle().fill(p.line).frame(height: 1) }
    }

    // MARK: Attached

    private var attached: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) { HStack(spacing: 8) {
                ForEach(box.attachments.list, id: \.id.str) { a in
                    HStack(spacing: 8) {
                        if let t = a.thumb.string, let im = Thumbs.image(t) { Image(uiImage: im).resizable().scaledToFill().frame(width: 28, height: 28).clipShape(.rect(cornerRadius: 7)).padding(.leading, -7).accessibilityHidden(true) }
                        else { Image(systemName: a.kind.str == "image" ? "photo" : a.kind.str == "refused" ? "exclamationmark.triangle" : "doc").font(.system(size: 13)).foregroundStyle(a.kind.str == "refused" ? p.danger : p.fg2) }
                        VStack(alignment: .leading, spacing: 0) { Text(a.name.str).font(.ui(14, .medium)).lineLimit(1).truncationMode(.middle); if let w = a.meta.string { Text(w).font(.ui(12)).foregroundStyle(p.fg3) }; if let w = a.why.string { Text(w).font(.ui(12)).foregroundStyle(p.danger).lineLimit(1) } }.frame(maxWidth: 150, alignment: .leading)
                        Button { store.act("detach", at.merging(["file": a.id.str]) { x, _ in x }) } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).frame(width: 26, height: 36) }.accessibilityLabel("Remove \(a.name.str)")
                    }.contentShape(.capsule).onTapGesture { read(a) }.accessibilityAddTraits(a.kind.str == "text" ? .isButton : [])
                        .foregroundStyle(p.fg).padding(.leading, 13).padding(.trailing, 5).frame(minHeight: 38).background(p.fill, in: .capsule)
                        .contextMenu { if a.pasted.bool { Button("Put back as text", systemImage: "text.alignleft") { store.act("pastedBack", at.merging(["file": a.id.str]) { x, _ in x }) } } }
                }
                let n = box.comments.list.count
                if n > 0 { HStack(spacing: 8) { Image(systemName: "text.bubble").font(.system(size: 13)); Text(n == 1 ? "1 comment" : "\(n) comments").font(.ui(14, .medium)); Button { store.act("comment.remove", ["id": id ?? "", "comment": box.comments.list.map(\.id.str)]) } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(p.fg3).frame(width: 26, height: 36) }.accessibilityLabel("Remove comments") }.foregroundStyle(p.fg).padding(.leading, 13).padding(.trailing, 5).frame(height: 38).background(p.fill, in: .capsule) }
            }.padding(.horizontal, 12) }
            if let b = box.blocked.string { Text(b).font(.ui(13.5)).foregroundStyle(p.warn).padding(.horizontal, 18) }
        }.padding(.top, 12)
    }
    /// What a text file on the box says.
    private func read(_ a: J) {
        guard a.kind.str == "text" else { return }
        Task { let r = await store.run("attachedText", at.merging(["file": a.id.str]) { x, _ in x }); if r.exists { store.sheet("select", ["text": r.text.str, "title": r.name.str, "code": true]) } }
    }
    /// `draft`: the one it was picked for, as reading it takes a moment.
    private func attach(_ f: Picked?, _ name: String, _ draft: String) {
        guard let f else { return store.act("say", ["text": "Couldn't read \(name)", "level": "error"]) }
        store.act("attach", at.merging(f.wire) { x, _ in x }.merging(draft.isEmpty ? [:] : ["draft": draft]) { x, _ in x })
    }

    // MARK: The buttons

    private var plus: some View {
        Menu {
            if !carded || box.answering.attach.bool {
                Button("Photos", systemImage: "photo.on.rectangle") { choosing = true }
                if UIImagePickerController.isSourceTypeAvailable(.camera) { Button("Camera", systemImage: "camera") { camera = true } }
                Button("Files", systemImage: "doc") { files = true }
            }
            if !carded {
                Section {
                    if ready { Button("Stash this message", systemImage: "tray.and.arrow.down") { store.act("stash", at) } }
                    ForEach(box.stashes.list, id: \.key.int) { s in Button { store.act("unstash", at.merging(["key": s.key.int ?? 0]) { a, _ in a }) } label: { Label(s.text.str.isEmpty ? "\(s.files.int ?? 0) files" : String(s.text.str.prefix(60)), systemImage: "tray.and.arrow.up") } }
                    Button("Earlier messages", systemImage: "clock.arrow.circlepath") { store.sheet("history", at) }
                }
            }
        } label: { Image(systemName: "plus").font(.system(size: 18, weight: .medium)).foregroundStyle(p.fg2).frame(width: 42, height: 42).contentShape(.circle) }.disabled(nowhere).accessibilityLabel("Add")
    }
    private var modes: some View {
        let m = v.mode
        return Menu { ForEach(m.all.list, id: \.id.str) { o in Button { store.act("mode", at.merging(["mode": o.id.str]) { a, _ in a }) } label: { MenuLine(o.name.str, o.detail.string, o.id.str == m.id.str ? "checkmark" : modeIcon(o.id.str)) }.disabled(o.off.bool) } }
            label: { Text(m.name.str).foregroundStyle(m.id.str == "bypassPermissions" ? p.danger : m.id.str == "plan" ? p.accentText : p.fg2).chip() }.accessibilityLabel("Permission mode, \(m.name.str)")
    }
    private func submit(_ opposite: Bool = false) {
        let t = text, from = store.writingOn
        Task {
            let r = await store.run("submit", says(t).merging(["opposite": opposite]) { a, _ in a })
            // Gone elsewhere while it was being made: it's in the list.
            if r.home.bool { store.home() } else if let made = r.id.string, id == nil, store.writingOn == from, store.nav.path.last == .new { store.made(made) }
        }
        if !carded, box.blocked.string == nil { sent?() }
        if id != nil { typing = false }
    }
    private var canSend: Bool { ready && !nowhere && !v.compareBlocked.exists && !(v.several.exists && box.blocked.exists) }
    @ViewBuilder private var send: some View {
        if box.sending.bool { Image(systemName: "arrow.up").font(.system(size: 17, weight: .bold)).foregroundStyle(p.fg).shine().frame(width: 52, height: 42).accessibilityLabel("Sending") }
        else if busy, !carded, ready {
            if let o = box.other.string { Button(o == "queue" ? "Queue" : "Steer") { submit(true) }.font(.ui(15.5, .medium)).foregroundStyle(p.fg2).padding(.horizontal, 10).frame(height: 42) }
            Button { submit() } label: { Text(box.way.str == "queue" ? "Queue" : "Steer").font(.ui(15.5, .medium)).foregroundStyle(p.inkFg).padding(.horizontal, 17).frame(height: 40).background(p.ink, in: .capsule) }
        } else if v.stops.bool, !ready {
            Button { store.act("interrupt", at) } label: { RoundedRectangle(cornerRadius: 3.5).fill(p.fg).frame(width: 13, height: 13).frame(width: 40, height: 40).background(p.fill, in: .circle) }.accessibilityLabel("Stop").sensoryFeedback(.impact, trigger: busy)
        } else {
            Button { submit() } label: { Image(systemName: "arrow.up").font(.system(size: 17, weight: .bold)).foregroundStyle(canSend ? p.inkFg : p.fg3).frame(width: 40, height: 40).background(canSend ? p.ink : p.fill, in: .circle) }.disabled(!canSend).accessibilityLabel(box.answering.send.string ?? "Send")
        }
    }
}
func modeIcon(_ m: String) -> String { switch m { case "default": "hand.raised"; case "acceptEdits": "square.and.pencil"; case "plan": "map"; case "auto": "checkmark.shield"; case "bypassPermissions": "exclamationmark.shield"; default: "circle" } }
private extension View { func chip() -> some View { font(.ui(15, .medium)).lineLimit(1).padding(.horizontal, 9).frame(height: 42).contentShape(.rect) } }

private struct Camera: UIViewControllerRepresentable {
    var took: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss
    func makeCoordinator() -> C { C(self) }
    func makeUIViewController(context: Context) -> UIImagePickerController { let c = UIImagePickerController(); c.sourceType = .camera; c.delegate = context.coordinator; return c }
    func updateUIViewController(_: UIImagePickerController, context _: Context) {}
    final class C: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let p: Camera; init(_ p: Camera) { self.p = p }
        func imagePickerController(_: UIImagePickerController, didFinishPickingMediaWithInfo i: [UIImagePickerController.InfoKey: Any]) { if let im = i[.originalImage] as? UIImage { p.took(im) }; p.dismiss() }
        func imagePickerControllerDidCancel(_: UIImagePickerController) { p.dismiss() }
    }
}

/// What was picked, read and made ready away from the main thread: a large one doesn't stop the screen.
struct Picked: Sendable {
    var name: String, type: String, data: String?, size: Int, thumb: String?
    var wire: [String: Any] { (["name": name, "type": type, "size": size, "data": data, "thumb": thumb] as [String: Any?]).compactMapValues { $0 } }
    /// More than a message takes (ATTACH_LIMITS): told by its size alone. A picture is made smaller first.
    private static let most = 20 << 20, mostPicture = 100 << 20

    private init(_ name: String, _ type: String, _ d: Data) { self.name = name; self.type = type; data = d.base64EncodedString(); size = d.count; thumb = type.hasPrefix("image/") ? Thumbs.make(d) : nil }
    private init(_ name: String, _ type: String, size: Int) { self.name = name; self.type = type; self.size = size }

    static func taken(_ im: UIImage) async -> Picked? { im.jpegData(compressionQuality: 0.85).map { .init("Photo.jpg", "image/jpeg", $0) } }
    static func photo(_ d: Data) async -> Picked? { picture(d, "Photo") }
    /// As a model reads it: a JPEG unless it's one already, no larger than it looks at.
    private static func picture(_ d: Data, _ name: String) -> Picked? {
        let src = CGImageSourceCreateWithData(d as CFData, nil), t = src.flatMap(CGImageSourceGetType) as String? ?? ""
        // Where it was taken doesn't go along: one that says is drawn again.
        let placed = src.flatMap { CGImageSourceCopyPropertiesAtIndex($0, 0, nil) as? [CFString: Any] }?[kCGImagePropertyGPSDictionary] != nil
        if !placed, ["public.png", "public.jpeg", "com.compuserve.gif", "org.webmproject.webp"].contains(t), d.count < 4 << 20 { return .init("\(name).\(UTType(t)?.preferredFilenameExtension ?? "jpg")", UTType(t)?.preferredMIMEType ?? "image/jpeg", d) }
        guard let im = UIImage(data: d) else { return nil }
        let k = min(1, 2400 / max(im.size.width, im.size.height)), size = CGSize(width: im.size.width * k, height: im.size.height * k), f = UIGraphicsImageRendererFormat(); f.scale = 1
        return UIGraphicsImageRenderer(size: size, format: f).image { _ in im.draw(in: .init(origin: .zero, size: size)) }.jpegData(compressionQuality: 0.85).map { .init("\(name).jpg", "image/jpeg", $0) }
    }
    static func file(_ u: URL) async -> Picked? {
        let ok = u.startAccessingSecurityScopedResource(); defer { if ok { u.stopAccessingSecurityScopedResource() } }
        let t = UTType(filenameExtension: u.pathExtension), type = t?.preferredMIMEType ?? ""
        // A photo kept as a file is one to a model too; a drawing (SVG) is text.
        let drawn = t.map { $0.conforms(to: .image) && $0 != .svg } ?? false
        let limit = drawn ? mostPicture : most, told = try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize
        if let told, told > limit { return .init(u.lastPathComponent, drawn ? "" : type, size: told) }
        // Where it doesn't say, no more is read than is taken.
        guard let h = try? FileHandle(forReadingFrom: u) else { return nil }
        defer { try? h.close() }
        guard let d = told == 0 ? Data() : try? h.read(upToCount: limit + 1) else { return nil }
        if d.count > limit { return .init(u.lastPathComponent, drawn ? "" : type, size: d.count) }
        if drawn, let p = picture(d, u.deletingPathExtension().lastPathComponent) { return p }
        return .init(u.lastPathComponent, type, d)
    }
}

/// Queued for after this turn: each can go now, back to the box, or away.
struct UpNext: View {
    var session: String; var queue: [J]
    @Environment(\.p) private var p
    private var store: Store { .shared }
    var body: some View {
        Card { VStack(alignment: .leading, spacing: 0) {
            Text("Up next").font(.ui(13)).foregroundStyle(p.fg3).padding(.horizontal, 16).padding(.top, 10)
            ForEach(queue, id: \.id.int) { q in
                if let queueId = q.id.int { row(q, queueId) }
            }
        } }.buttonStyle(.plain).transition(.move(edge: .bottom).combined(with: .opacity))
    }

    private func row(_ q: J, _ queueId: Int) -> some View {
        HStack(spacing: 4) {
            Text(q.text.str).font(.ui(15)).foregroundStyle(p.fg).lineLimit(1); Spacer()
            if q.joining.bool { Text(q.hint.str).font(.ui(14)).foregroundStyle(p.steer) }
            else if let a = q.action.string { Button(a) { store.act("queueNow", ["id": session, "queue": queueId]) }.font(.ui(14, .medium)).foregroundStyle(p.accentText).frame(height: 44).padding(.horizontal, 8) }
            Button { store.act("queueEdit", ["id": session, "queue": queueId]) } label: { Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.fg3).frame(width: 36, height: 44) }.accessibilityLabel("Remove")
        }.padding(.leading, 16).padding(.trailing, 6).contentShape(.rect)
            .contextMenu {
                Button("Edit", systemImage: "pencil") { store.act("queueEdit", ["id": session, "queue": queueId, "edit": true]) }
                if q.up.bool { Button("Move up", systemImage: "arrow.up") { store.act("queueMove", ["id": session, "queue": queueId, "direction": "up"]) } }
                if q.down.bool { Button("Move down", systemImage: "arrow.down") { store.act("queueMove", ["id": session, "queue": queueId, "direction": "down"]) } }
            }
    }
}

/// The small picture on an attached photo's chip.
enum Thumbs {
    private static let seen = NSCache<NSString, UIImage>()
    static func make(_ d: Data) -> String? {
        guard let s = CGImageSourceCreateWithData(d as CFData, nil), let i = CGImageSourceCreateThumbnailAtIndex(s, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 120] as CFDictionary) else { return nil }
        return UIImage(cgImage: i).jpegData(compressionQuality: 0.8)?.base64EncodedString()
    }
    static func image(_ b: String) -> UIImage? {
        if let i = seen.object(forKey: b as NSString) { return i }
        guard let i = Data(base64Encoded: b).flatMap(UIImage.init(data:)) else { return nil }
        seen.setObject(i, forKey: b as NSString); return i
    }
}
