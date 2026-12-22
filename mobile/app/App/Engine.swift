import SwiftUI

/// A stand-in for real agents: plays a script into a session, asking when the mode says to ask.
indirect enum Beat {
    case think(String, Double), say(String), step(Step, Double), edit(DiffFile), run(String, why: String, out: String, Double)
    case ask(Question, (String) -> [Beat]), plan(Plan, [Beat]), agents([SubAgent], [[String]], Double)
    /// Goes round these for as long as the session runs.
    case cycle([Step])
}

@MainActor enum Engine {
    /// While the seeded sessions are put in place: what would take a moment has already happened.
    static var instant = false
    static func send(_ text: String, images: [UIImage] = [], to s: Session, beats: [Beat]? = nil) {
        let store = Store.shared
        if s.status == .new {
            let words = text.split(whereSeparator: \.isWhitespace).prefix(6).joined(separator: " ")
            s.title = words.isEmpty ? "New session" : String(words.prefix(1).uppercased() + words.dropFirst())
            if s.branch.isEmpty { s.branch = "cavvy/" + words.lowercased().filter { $0.isLetter || $0 == " " }.split(separator: " ").prefix(3).joined(separator: "-") }
            store.sessions.insert(s, at: 0)
        }
        withAnimation(.smooth(duration: 0.35)) { s.turns.append(Turn(prompt: text, images: images)); s.status = .working; s.live = Live(label: "Thinking"); s.updated = .now }
        let script = beats ?? (s.mode == .plan ? Scripts.planning : s.turns.count > 1 ? Scripts.followUp : Scripts.work)
        s.task = Task { await play(script, s); if !Task.isCancelled { finish(s) } }
        Island.sync()
    }

    static func answer(_ s: Session, _ r: Reply) {
        guard let c = s.reply else { return }
        s.reply = nil
        withAnimation(.smooth(duration: 0.3)) { s.request = nil; s.status = .working; s.live = Live(label: "Working"); s.updated = .now }
        Island.sync(); c.resume(returning: r)
    }

    static func stop(_ s: Session) {
        s.task?.cancel()
        let c = s.reply; s.reply = nil
        withAnimation(.smooth(duration: 0.3)) {
            s.request = nil; s.live = nil; s.status = .stopped; s.updated = .now
            if let i = s.turns.indices.last { s.turns[i].took = max(1, Int(-s.turns[i].started.timeIntervalSinceNow)); s.turns[i].stopped = true
                for b in s.turns[i].blocks.indices { if case .agents(let a) = s.turns[i].blocks[b].kind { s.turns[i].blocks[b].kind = .agents(a.map { var x = $0; x.stopped = !x.done; return x }) } } }
        }
        c?.resume(returning: .stopped); Island.sync()
    }

    static func steer(_ text: String, _ s: Session) { s.steers.append(text); add(.steer(text, read: false), s) }

    // MARK: playing

    private static func finish(_ s: Session) {
        withAnimation(.smooth(duration: 0.4)) {
            if let i = s.turns.indices.last { s.turns[i].took = max(1, Int(-s.turns[i].started.timeIntervalSinceNow)) }
            s.live = nil; s.request = nil; s.updated = .now
            s.status = Store.shared.path.contains(.session(s)) ? .idle : .done
            s.context += 3
        }
        Island.sync()
        if !s.queue.isEmpty { let q = s.queue.removeFirst(); send(q.text, to: s) }
    }
    static func add(_ k: Block.Kind, _ s: Session) { guard let i = s.turns.indices.last else { return }; withAnimation(.smooth(duration: 0.3)) { s.turns[i].blocks.append(Block(kind: k)) } }
    static func did(_ st: Step, _ s: Session) {
        guard let i = s.turns.indices.last else { return }
        withAnimation(.smooth(duration: 0.25)) {
            if let b = s.turns[i].blocks.indices.last, case .steps(var l) = s.turns[i].blocks[b].kind { l.append(st); s.turns[i].blocks[b].kind = .steps(l) } else { s.turns[i].blocks.append(Block(kind: .steps([st]))) }
            if let f = st.file { s.turns[i].files.removeAll { $0.path == f.path }; s.turns[i].files.append(f) }
        }
    }
    static func live(_ s: Session, _ label: String, _ detail: String = "") { withAnimation(.smooth(duration: 0.28)) { s.live = Live(label: label, detail: detail) }; Island.sync() }
    private static func wait(_ t: Double) async { if instant, t < 2 { return }; try? await Task.sleep(for: .seconds(t)) }

    private static func ask(_ k: Request.Kind, _ s: Session) async -> Reply {
        await withCheckedContinuation { c in
            s.reply = c
            withAnimation(.smooth(duration: 0.35)) { s.request = Request(kind: k); s.status = .needs; s.updated = .now; s.live = Live(label: s.request!.live) }
            Island.sync()
        }
    }

    /// False: the turn ends here.
    @discardableResult private static func play(_ beats: [Beat], _ s: Session) async -> Bool {
        for b in beats {
            if Task.isCancelled { return false }
            if !s.steers.isEmpty {
                s.steers = []
                if let i = s.turns.indices.last { for j in s.turns[i].blocks.indices { if case .steer(let t, _) = s.turns[i].blocks[j].kind { s.turns[i].blocks[j].kind = .steer(t, read: true) } } }
                await type("Got it, I'll work that in as I go.", s)
            }
            switch b {
            case .think(let t, let secs): live(s, "Thinking"); await wait(secs); if Task.isCancelled { return false }; add(.thought(t, Int(secs.rounded(.up))), s)
            case .say(let t): live(s, "Working"); await type(t, s)
            case .step(let st, let secs): live(s, st.doing, st.arg); await wait(secs); if Task.isCancelled { return false }; did(st, s)
            case .edit(let f):
                let st = Step(kind: f.new ? .create : .edit, arg: f.path, file: f)
                live(s, st.doing, f.path); await wait(1.1); if Task.isCancelled { return false }
                if s.mode == .manual || s.mode == .plan {
                    let r = await ask(.edit(f), s)
                    if case .allowAll = r { withAnimation { s.mode = .edits } } else if await !passed(r, s) { return false }
                }
                did(st, s)
            case .run(let c, let why, let out, let secs):
                if s.mode != .auto, s.mode != .bypass, !s.allowRuns {
                    let r = await ask(.run(c, why: why), s)
                    if case .allowAll = r { s.allowRuns = true } else if await !passed(r, s) { return false }
                }
                live(s, "Running", c); await wait(secs); if Task.isCancelled { return false }; did(Step(kind: .run, arg: c, out: out), s)
            case .ask(let q, let then):
                guard case .answer(let a) = await ask(.question(q), s) else { if Task.isCancelled { return false }; await type("Skipped. I'll go with the simplest option and note it in the summary.", s); return await play(then(q.options[0].0), s) }
                add(.note("\(q.text)\n\(a)"), s)
                return await play(then(a), s)
            case .plan(let p, let then):
                switch await ask(.plan(p), s) {
                case .approve(let m): withAnimation { s.mode = m }; add(.note("Plan approved"), s); return await play(then, s)
                case .instead(let t): add(.steer(t, read: true), s); await type("I'll rework the plan with that in mind.", s); live(s, "Planning"); await wait(3); return await play([b], s)
                case .stopped: return false
                default: await type("Still planning. Tell me what you'd like to change.", s); return true
                }
            case .agents(let a, let doing, let secs):
                add(.agents(a), s); live(s, "Agents working")
                guard let t = s.turns.indices.last, let k = s.turns[t].blocks.indices.last else { return false }
                var list = a; let rounds = doing.map(\.count).max() ?? 1
                for r in 0..<rounds { await wait(secs); if Task.isCancelled { return false }
                    for i in list.indices { if r + 1 < doing[i].count { list[i].doing = doing[i][r + 1] } else { list[i].done = true } }
                    withAnimation(.smooth) { s.turns[t].blocks[k].kind = .agents(list) } }
            case .cycle(let steps):
                var i = 0
                while !Task.isCancelled { let st = steps[i % steps.count]; live(s, st.doing, st.arg); await wait(2.4 + Double(i % 3)); if !Task.isCancelled, i < 24 { did(st, s) }; i += 1 }
                return false
            }
        }
        return true
    }
    /// Whether an approval lets the work go on; if not, says what happens instead.
    private static func passed(_ r: Reply, _ s: Session) async -> Bool {
        switch r {
        case .allow: return true
        case .instead(let t): add(.steer(t, read: true), s); await type("Understood. I'll hold off and do that instead.", s); return await play([.think("Rethinking the approach.", 1.4), .say("Done. Nothing else was changed.")], s) && false
        case .deny: await type("Okay, I've left that alone. What should I do instead?", s); return false
        default: return false
        }
    }
    private static func type(_ t: String, _ s: Session) async {
        guard let i = s.turns.indices.last else { return }
        withAnimation(.smooth(duration: 0.25)) { s.turns[i].blocks.append(Block(kind: .text(""))) }
        let b = s.turns[i].blocks.count - 1
        var shown = ""
        for w in t.split(separator: " ", omittingEmptySubsequences: false) {
            if Task.isCancelled { return }
            shown += (shown.isEmpty ? "" : " ") + w
            s.turns[i].blocks[b].kind = .text(shown)
            try? await Task.sleep(for: .milliseconds(26))
        }
    }
}
