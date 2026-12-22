import SwiftUI

enum Agent: String, CaseIterable { case claude = "claude-code", codex, grok, opencode, antigravity
    var name: String { switch self { case .claude: "Claude"; case .codex: "ChatGPT"; case .grok: "Grok"; case .opencode: "OpenCode"; case .antigravity: "Antigravity" } }
    var mono: Bool { self == .codex || self == .grok || self == .opencode }
}
struct Model: Hashable, Identifiable { let agent: Agent, name: String; var fast = false; var id: String { agent.rawValue + name }
    static let all: [Model] = [
        .init(agent: .claude, name: "Opus 5.6", fast: true), .init(agent: .claude, name: "Fable 5.2"), .init(agent: .claude, name: "Sonnet 5.6"), .init(agent: .claude, name: "Haiku 5.5"),
        .init(agent: .codex, name: "GPT-6.3 Astra"), .init(agent: .codex, name: "GPT-6.2 Sol", fast: true), .init(agent: .codex, name: "GPT-6 Luna"),
        .init(agent: .grok, name: "Grok 4.7"), .init(agent: .grok, name: "Grok 4.6"), .init(agent: .antigravity, name: "Gemini 3.5 Pro"), .init(agent: .opencode, name: "DeepSeek V4"),
    ]
}
let efforts = ["Low", "Medium", "High", "Extra high", "Max"]

enum Mode: String, CaseIterable { case manual = "Manual", edits = "Accept edits", plan = "Plan mode", auto = "Auto", bypass = "Bypass"
    var hint: String { switch self { case .manual: "Asks before edits and commands"; case .edits: "Asks before commands"; case .plan: "Changes nothing until you approve"; case .auto: "Asks only when it's risky"; case .bypass: "Never asks" } }
    var icon: String { switch self { case .manual: "hand.raised"; case .edits: "square.and.pencil"; case .plan: "map"; case .auto: "checkmark.shield"; case .bypass: "exclamationmark.shield" } }
}

struct DiffLine: Hashable, Identifiable { enum Kind { case same, add, del }; let id: Int; let kind: Kind; let no: Int; let text: String }
struct DiffFile: Hashable, Identifiable {
    let path: String; var new = false; let lines: [DiffLine]
    var id: String { path }
    var added: Int { lines.count { $0.kind == .add } }
    var removed: Int { lines.count { $0.kind == .del } }
    var name: String { String(path.split(separator: "/").last ?? "") }
    var folder: String { String(path.dropLast(name.count)) }
    /// Each line starts with " ", "+" or "-".
    init(_ path: String, new: Bool = false, from start: Int = 1, _ body: String) {
        self.path = path; self.new = new
        var o = start, n = start
        lines = body.split(separator: "\n", omittingEmptySubsequences: false).enumerated().map { i, l in
            let t = String(l.dropFirst())
            switch l.first {
            case "+": defer { n += 1 }; return .init(id: i, kind: .add, no: n, text: t)
            case "-": defer { o += 1 }; return .init(id: i, kind: .del, no: o, text: t)
            default: defer { o += 1; n += 1 }; return .init(id: i, kind: .same, no: n, text: t)
            }
        }
    }
}

struct Step: Hashable { enum Kind { case read, search, edit, create, run, web }
    let kind: Kind; let arg: String; var out: String? = nil; var file: DiffFile? = nil
    var doing: String { switch kind { case .read: "Reading"; case .search: "Searching"; case .edit: "Editing"; case .create: "Writing"; case .run: "Running"; case .web: "Searching the web" } }
    var did: String { switch kind { case .read: "Read"; case .search: "Searched"; case .edit: "Edited"; case .create: "Created"; case .run: "Ran"; case .web: "Searched the web" } }
}
/// What a run of steps came to: counted, never named, unless it's one step alone.
func summary(_ s: [Step]) -> String {
    if s.count == 1 { return "\(s[0].did) \(s[0].arg)" }
    func n(_ k: Step.Kind) -> Int { s.count { $0.kind == k } }
    func files(_ v: Int) -> String { v == 1 ? "1 file" : "\(v) files" }
    var parts: [String] = []
    if n(.read) > 0 { parts.append("read \(files(n(.read)))") }
    if n(.search) > 0 { parts.append(n(.search) == 1 ? "searched once" : n(.search) == 2 ? "searched twice" : "searched \(n(.search)) times") }
    if n(.web) > 0 { parts.append("searched the web") }
    if n(.create) > 0 { parts.append("created \(files(n(.create)))") }
    if n(.edit) > 0 { parts.append("edited \(files(n(.edit)))") }
    if n(.run) > 0 { parts.append(n(.run) == 1 ? "ran 1 command" : "ran \(n(.run)) commands") }
    let t = parts.count > 1 ? parts.dropLast().joined(separator: ", ") + " and " + parts.last! : parts[0]
    return t.prefix(1).uppercased() + t.dropFirst()
}

struct SubAgent: Hashable, Identifiable { let name: String; let agent: Agent; var doing: String; var done = false; var stopped = false; var id: String { name } }
struct Block: Identifiable { let id = UUID(); var kind: Kind
    enum Kind { case text(String), thought(String, Int), steps([Step]), steer(String, read: Bool), agents([SubAgent]), note(String) }
}
struct Turn: Identifiable { let id = UUID(); var prompt: String; var images: [UIImage] = []; var blocks: [Block] = []; var started = Date(); var took: Int?; var files: [DiffFile] = []; var stopped = false }

struct Question { let text: String; let options: [(String, String)] }
struct Plan { let title: String; let body: String }
struct Request: Identifiable { let id = UUID(); let kind: Kind; let since = Date()
    enum Kind { case edit(DiffFile), run(String, why: String), question(Question), plan(Plan) }
    /// What it asks, in a line.
    var line: String { switch kind { case .edit(let f): "\(f.new ? "Create" : "Edit") \(f.name)?"; case .run(let c, _): "Run \(c)?"; case .question(let q): q.text; case .plan: "Plan ready for review" } }
    var live: String { switch kind { case .edit, .run: "Waiting for approval"; case .question: "Waiting for your answer"; case .plan: "Waiting for plan review" } }
    var allows: Bool { switch kind { case .edit, .run: true; default: false } }
}
enum Reply { case allow, allowAll, deny, answer(String), approve(Mode), keepPlanning, instead(String), stopped }

struct Live: Equatable { var label: String; var detail = ""; var since = Date() }
struct Queued: Identifiable, Equatable { let id = UUID(); let text: String }
struct Comment: Identifiable, Equatable { let id = UUID(); let path: String; let line: Int; let text: String }

struct Machine: Identifiable, Hashable { let name: String; let icon: String; var state: String; var up = true; var id: String { name } }
struct Limit: Identifiable { let agent: Agent; let plan: String; let window: String; let used: Double; let resets: String; var id: String { plan + window } }

@MainActor @Observable final class Session: Identifiable, Hashable {
    enum Status { case new, working, needs, done, stopped, idle }
    let id = UUID()
    var title: String; var project: String; var machine: String; var branch: String
    var model: Model; var effort = 2; var fast = false; var mode: Mode
    var status: Status = .idle; var turns: [Turn] = []; var live: Live?; var request: Request?
    var queue: [Queued] = []; var steers: [String] = []; var comments: [Comment] = []
    var updated: Date; var pinned = false; var context = 4; var allowRuns = false
    /// What the last commit did, and how many edits it held: a later edit makes "Commit" come back.
    var commit: (did: String, edits: Int)?
    var edits: Int { turns.reduce(0) { $0 + $1.files.count } }
    var landed: String? { commit?.edits == edits ? commit?.did : nil }
    @ObservationIgnored var reply: CheckedContinuation<Reply, Never>?
    @ObservationIgnored var task: Task<Void, Never>?
    init(_ title: String, _ project: String, on machine: String, branch: String = "main", _ model: Model, _ mode: Mode = .manual, ago: TimeInterval = 0) {
        self.title = title; self.project = project; self.machine = machine; self.branch = branch; self.model = model; self.mode = mode; updated = Date().addingTimeInterval(-ago)
    }
    var files: [DiffFile] { var out: [DiffFile] = []; for f in turns.flatMap(\.files) { if let i = out.firstIndex(where: { $0.path == f.path }) { out[i] = f } else { out.append(f) } }; return out }
    var added: Int { files.reduce(0) { $0 + $1.added } }
    var removed: Int { files.reduce(0) { $0 + $1.removed } }
    var running: Bool { status == .working || status == .needs }
    nonisolated static func == (a: Session, b: Session) -> Bool { a === b }
    nonisolated func hash(into h: inout Hasher) { h.combine(ObjectIdentifier(self)) }
}

enum Route: Hashable { case session(Session), changes(Session, String?), settings, appearance }

@MainActor @Observable final class Store {
    static let shared = Store()
    var sessions: [Session] = []
    var path: [Route] = []
    var ready = false
    var machine: String?
    var machines: [Machine] = [.init(name: "MacBook Pro", icon: "laptopcomputer", state: "Connected"), .init(name: "studio-mini", icon: "macmini", state: "Connected"), .init(name: "fra-1", icon: "server.rack", state: "Connected"), .init(name: "gpu-box", icon: "server.rack", state: "Off", up: false)]
    var limits: [Limit] = [
        .init(agent: .claude, plan: "Claude Max", window: "5 hours", used: 0.62, resets: "1h 40m"), .init(agent: .claude, plan: "Claude Max", window: "Week", used: 0.38, resets: "Thu"),
        .init(agent: .codex, plan: "ChatGPT Pro", window: "5 hours", used: 0.91, resets: "26m"), .init(agent: .codex, plan: "ChatGPT Pro", window: "Week", used: 0.54, resets: "Sun"),
    ]
    var theme: Theme { didSet { UserDefaults.standard.set(theme.id, forKey: "theme") } }
    var scheme: ColorScheme? = nil { didSet { UserDefaults.standard.set(scheme == nil ? "" : scheme == .dark ? "dark" : "light", forKey: "scheme") } }
    var notifyNeeds = true; var notifyDone = true; var island = true
    var defaultModel = Model.all[0]; var defaultMode = Mode.manual; var favorites: Set<String> = [Model.all[0].id, Model.all[1].id, Model.all[5].id]
    var toast: Toast?
    struct Toast: Equatable { let id = UUID(); let text: String; var undo: (() -> Void)?; static func == (a: Toast, b: Toast) -> Bool { a.id == b.id } }

    init() {
        let args = UserDefaults.standard
        theme = Theme.all.first { $0.id == args.string(forKey: "theme") } ?? Theme.all[1]
        scheme = args.string(forKey: "scheme") == "dark" ? .dark : args.string(forKey: "scheme") == "light" ? .light : nil
    }
    var shown: [Session] { sessions.filter { machine == nil || $0.machine == machine } }
    var needs: [Session] { shown.filter { $0.status == .needs }.sorted { ($0.request?.since ?? .now) < ($1.request?.since ?? .now) } }
    var working: [Session] { shown.filter { $0.status == .working }.sorted { $0.updated > $1.updated } }
    /// How busy the agents are, 0 to 1: what the scene goes by.
    var busy: Double { min(1, Double(sessions.count { $0.status == .working }) / 3) }

    func say(_ text: String, undo: (() -> Void)? = nil) {
        let t = Toast(text: text, undo: undo); withAnimation(.snappy) { toast = t }
        Task { try? await Task.sleep(for: .seconds(undo == nil ? 3.5 : 8)); if toast == t { withAnimation(.snappy) { toast = nil } } }
    }
    func newSession() { let s = Session("New session", "acme-platform", on: machine.flatMap { m in machines.first { $0.name == m && $0.up }?.name } ?? "MacBook Pro", branch: "", defaultModel, defaultMode); s.status = .new; path.append(.session(s)) }
    func archive(_ s: Session) {
        guard let i = sessions.firstIndex(of: s) else { return }
        withAnimation(.snappy) { _ = sessions.remove(at: i) }
        say("Archived") { [weak self] in withAnimation(.snappy) { self?.sessions.insert(s, at: min(i, self?.sessions.count ?? 0)); self?.toast = nil } }
    }
}
