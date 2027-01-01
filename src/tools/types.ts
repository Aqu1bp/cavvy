import type { AskQuestion } from "../agent/question";
import type { ToolCategory } from "../permissions/approval-info";
import type { ThemeEntry } from "../themes/format";
import type { ThemeReplaced, ThemeReport } from "../server/protocol";
import type { SecretStore } from "../agent/secrets";
import type { AttachedPart, ImagePart, TodoItem } from "../providers/types";
import type { Settings } from "../config/settings";
import type { PermissionMode } from "../permissions/modes";
import type { Sandbox } from "../permissions/sandbox";
import type { FileHistory } from "../agent/checkpoints";
import type { Scheduler } from "../agent/schedule";
import type { WakeQueue } from "../agent/wakes";
import type { SessionBackground } from "../agent/background";
import type { LspManager } from "../lsp/manager";
import type { DiagnosticReport } from "../lsp/diagnostics";
import type { AnsweredQuestion } from "../server/protocol";
import type { BrowserSession } from "../browser/session";
import type { SimulatorSession } from "../simulator/session";
import type { ComputerSession } from "../computer/session";
import type { Lends } from "./lent";
import type { SessionPeers } from "../agent/peers";
import type { SuggestHost } from "../agent/suggestions";
import type { NotesHost } from "../agent/suggestion-notes";
import type { OrchestrateHost } from "./orchestrate-tools";
import type { ServerSetup } from "./server-tools";
import type { SignInAnswer, SignInRequest } from "../agent/sign-ins";
import type { ConfirmInteraction } from "../server/protocol";

/** What a confirm card asks: the interaction without what the session adds. */
export type ConfirmRequest = Omit<ConfirmInteraction, "kind" | "id" | "toolId">;


/** One completion on the session's own model for an MCP server's sampling request: at most `maxTokens`, with why it stopped. */
export type Sampler = (system: string, prompt: string, signal: AbortSignal, maxTokens?: number) => Promise<{ text: string; model: string; stopReason?: string }>;
export type JsonSchema = Record<string, unknown>;

export type { ToolCategory } from "../permissions/approval-info";

export interface ToolDisplay {
    /** One-line result summary shown under the call, e.g. "Read 120 lines". */
    summary?: string;
    /** Optional preview body (dimmed, truncated by the UI). */
    body?: string;
    /** File change to render as a colored diff. */
    diff?: { path: string; before: string; after: string };
    /** What the language server found after an edit (src/lsp). */
    diagnostics?: DiagnosticReport;
    /** What the user answered, when the call asked them (AskUserQuestion): a row for each in the chat. */
    answers?: AnsweredQuestion[];
}

export interface ToolResult {
    /** Text sent back to the model. */
    content: string;
    images?: ImagePart[];
    isError?: boolean;
    /** A CLI can report the same error for a refusal and for Stop. Set only on an answered call. */
    declined?: boolean;
    display?: ToolDisplay;
}

export interface FileState {
    mtimeMs: number;
    size: number;
    /** True when only a slice of the file was read (offset/limit). */
    partial: boolean;
}

// Defined beside the transcript types, which carry todos across compaction.
export type { TodoItem } from "../providers/types";

export interface BackgroundShell {
    id: string;
    command: string;
    startedAt: number;
    output: string;
    readOffset: number;
    exitCode: number | null;
    /** Started in the auto-mode sandbox. */
    sandboxed?: boolean;
    /** The message for the model when it failed in there (refused hosts, what the sandbox blocks). */
    sandboxHint?: () => string | undefined;
    /** Take in what its command has printed so far now, not at the next poll of its output. */
    drain?: () => void;
    /** SIGTERM, then SIGKILL after the grace period if anything in the group is still running. */
    kill: (graceMs?: number) => Promise<"gone" | "stopped" | "killed">;
    /** Started by Monitor: its stdout lines wake the agent. */
    monitor?: { description: string; events: number; expiresAt: number };
}

/** Shared, mutable state that tools read and write during a session. */
export interface ToolState {
    cwd: string;
    readonly projectRoot: string;
    /** The session's id, which its commands are started with in their environment (util/session-processes.ts): what it left running can be found by it. */
    session?: string;
    fileState: Map<string, FileState>;
    todos: TodoItem[];
    shells: Map<string, BackgroundShell>;
    /** Plan text submitted via ExitPlanMode and approved. */
    approvedPlan?: string;
    /** Saves files before edit tools change them, for /rewind (see writeTracked). */
    fileHistory?: FileHistory;
    /** Secrets the user gave this session (RequestSecret), for its Bash processes. */
    secrets?: SecretStore;
    /** The session's schedules (CronCreate, /loop); interactive sessions only. */
    scheduler?: Scheduler;
    /** The project's language servers, for diagnostics after edits; shared with sub-agents, outliving any one Agent. */
    lsp?: LspManager;
    /** The session's tabs in the project's browser (src/browser); made when the session starts, closed with it, shared with its sub-agents. */
    browser?: BrowserSession;
    /** The session's use of Xcode's simulators (src/simulator); made when it's first needed, closed with the session, shared with its sub-agents. */
    simulator?: SimulatorSession;
    /** The session's use of the apps on the user's Mac (src/computer); made when it's first needed, closed with the session, shared with its sub-agents. */
    computer?: ComputerSession;
    /** The way to a machine that lends this one tools (the user's Mac: simulators and browser: src/tools/lent.ts). */
    lends?: Lends;
    /**
     * On a server: whether this session's pages are on the user's Mac now, the last known address, and what the
     * page's elements were called in what the Mac last sent back (`<tab>:<ref>` → `button "Save"`) and the tab it
     * reported last, for the approval card.
     */
    lentBrowser?: { active: boolean; lastUrl?: string; names?: Map<string, string>; tab?: number };
    /** On a server: the tab an approval card named an element of, by the call it asked about (lentPinKey), for when it runs. */
    lentPins?: Map<string, number>;
    /** On a server: set when the Mac went away while this session had pages there, until a new BrowserNavigate opens locally. */
    lentBrowserLost?: string;
    /** This session runs tools for a session on another of the user's machines (Runtime.guestOf): nothing is kept here for it, and what's refused doesn't describe this machine. */
    forAnother?: boolean;
    /** Events that wake the session's agent (watched pull requests, monitors); the host starts a turn for them when idle. */
    wakes?: WakeQueue;
    /** Things watching in the background for this session, by id; the host stops them when the session closes. */
    watchers?: Map<string, Watcher>;
    /** The session's background work as one list: what agent CLIs report, beside its delegated tasks and shells (src/agent/background.ts). */
    background?: SessionBackground;
    /** The user's other sessions, as this one's main agent may reach them (src/agent/peers.ts); not given to sub-agents. */
    peers?: SessionPeers;
    /** The user's servers, for ServerKey, ServerAdd and ServerRemove: on their own machine, in a session that stays open. */
    servers?: ServerSetup;
    /** Where a suggested task goes as a card (SuggestTask): the app's sessions; not given to sub-agents, one-shot runs or the terminal. */
    suggest?: SuggestHost;
    /** Its part in orchestrated work (src/tools/orchestrate-tools.ts); not given to sub-agents. */
    orchestrate?: OrchestrateHost;
    /** What this session's agent may say of tasks already suggested (ReadSuggestions, NoteSuggestions). */
    notes?: NotesHost;
}

/** Something a tool left running that raises wakes (a pull request watch, a monitor). */
export interface Watcher {
    id: string;
    /** "pull-request", "monitor". */
    kind: string;
    /** One line for listings: "PR #12 in owner/repo". */
    label: string;
    /** Where it is on the web. */
    url?: string;
    /** How it stands now: "checks pending", "2 checks failing". */
    detail?: string;
    /** Stops it and drops its wakes still pending. */
    stop(): void;
    /** Set by the list it's in: called when url or detail change. */
    onChange?: () => void;
}

export interface UiBridge {
    /** Whether the session is on screen in a window (undefined: no window says, so taken as on screen). */
    onScreen?(): boolean;
    /** Ask the user a multiple-choice question (AskUserQuestion tool). */
    askQuestion?: AskQuestion;
    /** A run nobody watches (-p, the SDK): its askQuestion never gets an answer. */
    unattended?: boolean;
    /**
     * The same, while the agent goes on working: `whileWorking` aborts once only the answer is waited for. Missing
     * where nobody can answer, or not beside the work (the terminal): the question is then said as text.
     */
    askWhileWorking?(question: string, options: { label: string; description?: string }[], whileWorking: AbortSignal): Promise<string[] | undefined>;
    /**
     * The same, where the user can attach images and files to the answer (`answers` can then be empty): as content
     * for the model (`content`), or, for an answer that's text only, saved and named (`paths`: each a text or saved
     * file). Missing where nothing can be attached: askQuestion then.
     */
    askQuestionAttaching?(question: string, options: { label: string; description?: string }[], multi: boolean, as: "content" | "paths", withdrawn?: AbortSignal): Promise<{ answers: string[]; attached: AttachedPart[] } | undefined>;
    /**
     * Present a plan for approval (ExitPlanMode). Returns the chosen next mode or undefined if rejected.
     * `handoff`: not approved here because the user is carrying it out in another session; `feedback` says where.
     */
    approvePlan?(plan: string): Promise<{ approved: boolean; mode?: PermissionMode; feedback?: string; handoff?: boolean; /** Nobody was there to ask: the feedback is Cavvy's. */ unattended?: boolean; /** It closed without an answer (the turn stopped, Cavvy quit). */ unanswered?: boolean }>;
    /** Ask the user to type in a secret (RequestSecret): the value, or undefined if they declined. `purpose` is already safe to show. */
    requestSecret?(name: string, purpose: string, signal: AbortSignal): Promise<string | undefined>;
    /** Ask the user to sign in to something (RequestSignIn): Cavvy runs the sign-in, and this answers with what the model is told. */
    requestSignIn?(req: SignInRequest, signal: AbortSignal): Promise<SignInAnswer>;
    /**
     * Ask before something that spends money or can't be taken back (the confirm card): "no" when they cancel or
     * the turn is interrupted. Missing where there's no one to ask: what needs it doesn't happen.
     */
    confirm?(req: ConfirmRequest, signal: AbortSignal): Promise<"yes" | "other" | "no">;
    /**
     * The same card for something that runs outside a turn (a pull request's watch that found GitHub signed out):
     * "later" when the user put it off, and `then` runs if they sign in after all.
     */
    askSignIn?(req: SignInRequest, then?: (signedIn: boolean) => void): Promise<"signed-in" | "later" | "cannot">;
    /**
     * Shows a theme (null: none) in the windows on the user's own computer (ThemeSet), and says how it came out.
     * Missing where there are none to show it in (a server's session, the terminal): no theme tools are offered then.
     */
    showTheme?(id: string | null, entry?: ThemeEntry, replaced?: ThemeReplaced): Promise<{ sent: number; report?: ThemeReport }>;
    /** How many of this machine's windows would show a theme now. */
    themeWindows?(): number;
    /** The theme those windows show (null: none) and in which scheme, where known; undefined with no window. */
    themeShowing?(): { id: string | null; scheme?: "light" | "dark" } | undefined;
}

export interface ToolContext {
    state: ToolState;
    settings: Settings;
    /** As they are by now, for a tool that can wait before it runs. */
    settingsNow?: () => Settings;
    signal: AbortSignal;
    mode: () => PermissionMode;
    setMode: (m: PermissionMode) => void;
    /** Streams live progress text (e.g. command output) to the UI. */
    /** This call's own id, where it has one: what it shows is on that call's row, not on another of the same tool. */
    callId?: string;
    /** For a call of a tool another machine lends: that machine's mode it was decided under here (Agent.prepare), sent with it. */
    lentAs?: PermissionMode;
    /** An agent CLI's own mode decided on this call (Claude Code's, Codex's): Cavvy puts no limit of its own on top. */
    cliDecided?: boolean;
    onProgress?: (text: string) => void;
    ui: UiBridge;
    /** Runs a sub-agent (Task tool), on `model` (provider:model) when given. */
    runSubagent?: (opts: { description: string; prompt: string; agentType?: string; model?: string; background?: boolean }, signal: AbortSignal) => Promise<{ report: string; isError?: boolean; model?: string; background?: boolean }>;
    /** A background sub-agent's result or state, or all of them (TaskStatus tool), waiting up to `waitMs` for it to finish. */
    taskStatus?: (taskId: string | undefined, waitMs: number, signal: AbortSignal) => Promise<{ text: string; isError?: boolean }>;
    /** The agent types and models a sub-agent can run on (ListModels tool). */
    listModels?: (opts: { provider?: string; query?: string }, signal: AbortSignal) => Promise<string>;
    /** Model-facing web search (WebSearch tool). */
    webSearch?: (query: string, signal: AbortSignal) => Promise<string>;
    /** One completion on the session's model, for an MCP server's sampling request (after the user allowed it). */
    sample?: Sampler;
    /** Small-model helper for WebFetch prompts. */
    summarize?: (content: string, prompt: string, signal: AbortSignal) => Promise<string>;
    /**
     * Files a search (Grep/Glob/LS) must leave out of its results: denied or
     * ask-gated for reading, the credential store, credential files. The
     * permission check only sees the search root, not every file under it.
     */
    hidden?: (toolName: string, absPath: string) => HiddenReason | undefined;
    /** Auto mode approved this shell command on the condition that it runs in this sandbox. */
    sandbox?: Sandbox;
    /** The sign-in tool this agent can call, by the name it knows it by: a failed command that says something isn't signed in points to it. */
    signInTool?: "RequestSignIn" | "request_sign_in";
    /** Wake the session's agent later (the main agent only; missing for sub-agents and one-shot runs). */
    wakes?: WakeQueue;
}

export interface Tool<I = Record<string, unknown>> {
    name: string;
    description: string;
    parameters: JsonSchema;
    category: ToolCategory;
    /** Safe to run concurrently with other read-only calls. */
    readOnly: boolean | ((input: I) => boolean);
    /** Short label shown in the transcript: Read(src/index.ts). */
    title(input: I): string;
    /** Return an error string to reject bad input before permission checks. */
    validate?(input: I, ctx: ToolContext): string | undefined | Promise<string | undefined>;
    /** Preview for the permission prompt (diff for edits, command for bash). */
    preview?(input: I, ctx: ToolContext): Promise<ToolDisplay | undefined>;
    run(input: I, ctx: ToolContext): Promise<ToolResult>;
    /** Only offered when this returns true (e.g. WebSearch needs a backend). */
    enabled?(ctx: { settings: Settings }): boolean;
}

/**
 * Why a search leaves a file out. "deny" and "protected" are absolute;
 * "sensitive" and `ask:<rules>` (every ask rule that matched) are lifted for
 * files under a root the user approved for exactly the same reason.
 */
export type HiddenReason = "deny" | "protected" | "sensitive" | `ask:${string}`;

/** Tools that run a shell command: permission rules, the sandbox and the reviewer treat them alike. */
export function isShellTool(name: string): boolean {
    return name === "Bash" || name === "Monitor";
}

/** The tools that drive the browser (src/tools/browser-tools.ts). */
const BROWSER_TOOL_NAMES = new Set(["BrowserNavigate", "BrowserSnapshot", "BrowserAct", "BrowserScreenshot", "BrowserEval", "BrowserLogs"]);

export function isBrowserTool(name: string): boolean {
    return BROWSER_TOOL_NAMES.has(name);
}

/** The tools that drive the simulator (src/tools/simulator-tools.ts). */
const SIMULATOR_TOOL_NAMES = new Set(["SimulatorControl", "SimulatorSnapshot", "SimulatorAct", "SimulatorScreenshot"]);

export function isSimulatorTool(name: string): boolean {
    return SIMULATOR_TOOL_NAMES.has(name);
}

/** The tools that use the apps on the user's Mac (src/tools/computer-tools.ts). */
export function isComputerTool(name: string): boolean {
    return name === "ComputerSnapshot" || name === "ComputerAct";
}

/** A browser call that only moves the pointer over the page: it goes unasked, though not in plan mode (a page's hover handlers run). */
export function isQuietBrowserCall(name: string, input: any): boolean {
    return name === "BrowserAct" && input?.action === "hover";
}

export function isReadOnly(tool: Tool<any>, input: any): boolean {
    return typeof tool.readOnly === "function" ? tool.readOnly(input) : tool.readOnly;
}
