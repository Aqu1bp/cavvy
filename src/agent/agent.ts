// The agent loop: send the conversation to the model, run the tools it asks
// for (with permission checks), feed the results back, repeat until done.
//
// Invariants that keep every provider's prompt cache and Anthropic's
// preserved thinking valid:
//   - history is append-only; the system prompt and tool list are frozen
//   - mode changes and other Cavvy notes are appended as reminder text
//   - every tool call gets exactly one tool result, even when interrupted
//   - an interrupted (partial) model response is discarded, never stored

import { ApiTurn } from "./api-turn";
import { SubAgents } from "./sub-agents";
import { ServedTools, decidesOnSecrets } from "./served-tools";
import { BackendPermissions } from "./backend-permissions";
import { AgentHooks } from "./agent-hooks";
import { AskedNotes } from "./asked-notes";
import { ContextUse } from "./context-use";
import { ToolCalls } from "./tool-calls";
import { BackendRunner } from "./backend-runner";
import { SignInWatch } from "./sign-in-watch";
import { modeNote, modeMeaning, promptTextOf, reminder, peerKey, stateKind, GOAL_COMMAND, type PeerNote, type PendingNote, type StateKind } from "./turn-notes";
import { backendOwnedHooks } from "./backend-events";
import { readsOnly, SPAWNS_AGENT, MOVES, reachFrom } from "./reach";
import { errorType, isAbort, sleep } from "./request-errors";
import { ProviderError, modelRef, parseModelRef, toolCallsOf, assistantText, type AttachedPart, type AssistantMessage, type ChatRequest, type Message, type ModelInfo, type ProviderClient, type StreamEvent, type ToolCallPart, type Usage, type UserContent, type UserMessage } from "../providers/types";
import { retryWords } from "./retry-words";
import { effortFor, type Effort, type Settings } from "../config/settings";
import { claudePluginDirs, loadsPluginsNatively } from "../plugins/native";
import type { ApprovedMcpServers } from "../mcp/manager";
import { MODE_INFO, type PermissionMode } from "../permissions/modes";
import { PermissionChecker, type Decision } from "../permissions/checker";
import { AutoClassifier, type ReviewContext } from "../permissions/classifier";
import { APP_TITLE } from "../config/paths";
import type { Sampler, Tool, ToolDisplay, ToolResult, ToolState, UiBridge } from "../tools/types";
import { formatWakes, wakeDisplay, type Wake } from "./wakes";
import { toSchema } from "../tools/index";
import type { CostEstimate } from "../providers/pricing";
import { Session } from "./session";
import { withContext } from "./side-chat";
import { loadAgents, type AgentDef } from "./agents";
import { FileHistory, promptNotes, resetToolState } from "./checkpoints";
import { TurnSnapshots } from "./turn-snapshots";
import { redact } from "../util/redact";
import type { Skill } from "./skills";
import { claudeAgents } from "../backends/claude-agents";
import { isAgentBackend, type BackgroundStop, type BackendWake, type SessionEvent, type SessionHost, type TurnSink, type BackendTurn, type OrchestratorServer } from "../backends/types";
import { agentCli, baseCli, sameCli } from "../backends/defs";
import { getProvider, imageTypesOf } from "../providers/registry";
import { fitContent, imagesFor } from "../providers/images";
import { cachedListings, type ProviderListing } from "../providers/models";
import { registerTools, type Registration, type ServerTool } from "../mcp/server";
import { inputKeysOf } from "../backends/served-tools";
import { cliTools } from "./cli-tools";
import { signInAdvised } from "../backends/account-login";
import { stoppedMonitorNote } from "../tools/monitor";
import { lostNote, SessionBackground, type BackgroundTaskInfo } from "./background";
import { LspManager } from "../lsp/manager";
import { BrowserSession } from "../browser/session";
import { DELEGATION_LIMITS, MCP_SERVER_NAME, inheritedEffort, type DelegatedTask } from "./delegation";
import { trustedByUser } from "../config/trust";
import type { NoticeData, OthersIn, PlanLimits, StoppedTask } from "../server/protocol";
import type { NativeGoal } from "./goal";
import { endLeftRunning, leftNotice } from "../util/session-processes";

// ---------------------------------------------------------------------------
// Host interface (implemented by the TUI and by headless mode)

export type AgentEvent =
    | { type: "request_start"; continuation?: boolean }
    | { type: "activity"; text?: string }
    | { type: "text"; text: string }
    | { type: "thinking"; text: string }
    | { type: "tool_call_start"; id: string; name: string }
    | { type: "tool_call_delta"; id: string; partial: string }
    | { type: "server_tool"; name: string; detail: string }
    | { type: "assistant"; message: AssistantMessage; /** Full text of this answer, including linked continuations. */ answer?: string }
    | { type: "tool_start"; call: ToolCallPart; title: string; tool?: Tool<any>; autoApproved?: string; /** Every file an edit of several writes, when its input names only one (Codex's). */ files?: string[] }
    | { type: "tool_progress"; id: string; text: string }
    | { type: "tool_approved"; id: string; reason: string; sandboxed?: boolean }
    | { type: "tool_end"; call: ToolCallPart; result: ToolResult; durationMs: number; /** Its title now, when what it did was only known at its end (a backend's web search). */ title?: string }
    | { type: "notice"; level: "info" | "warn" | "error"; message: string; /** What it is, for the GUI to draw (#426); `message` stays the whole of it, as text. */ data?: NoticeData }
    | { type: "retry"; attempt: number; delayMs: number; reason: string; /** What it streamed stays while it waits to ask for the response again (`starts_over`). */ keep?: boolean }
    /** The response a retry kept comes again from its start: what streamed of it goes. */
    | { type: "starts_over" }
    | { type: "usage"; usage: Usage; cost: CostEstimate; contextTokens: number; /** Already accounted for by the backend; only updates a sub-agent's display. */ displayOnly?: boolean }
    /** An agent CLI said where it compacts by itself (compact-at.ts keeps it). */
    | { type: "compacts_at" }
    /** `idle`: compacting a conversation left idle, before its prompt cache expires. */
    | { type: "compact_start"; auto: boolean; idle?: boolean }
    /** `kept`: the message waiting for an answer went on after the summary, the same message (it moved, it wasn't sent again). */
    | { type: "compact_end"; summary: string; idle?: boolean; kept?: boolean }
    | { type: "subagent"; parentId: string; label: string; event: AgentEvent }
    /** An agent CLI reported the user's plan limits (`partial`: earlier windows it left out still stand). */
    | { type: "limits"; limits: PlanLimits; partial: boolean; full?: boolean }
    /** The commands an agent CLI says it runs itself (Claude Code's skills and built-ins). */
    | { type: "cli_commands"; provider: string; names: string[] }
    /** The goal an agent CLI keeps itself (src/agent/goal.ts NativeGoal); null when it has none. */
    | { type: "goal"; goal: NativeGoal | null }
    /**
     * The folder the agent works in now, as it reports it: Claude Code's at each turn's start and as it enters or leaves
     * a worktree (EnterWorktree, ExitWorktree), Cavvy's own after a cd or its own EnterWorktree. Not a sub-agent's.
     */
    | { type: "cwd"; cwd: string }
    /** A message from another session's agent joined the running turn (`key` names it); withdrawn if it never got to the model. */
    | { type: "peer_message"; key: string; from: { id: string; title: string }; text: string }
    | { type: "peer_withdrawn"; key: string }
    | { type: "turn_end"; reason: TurnEndReason };

export type TurnEndReason = "done" | "aborted" | "error" | "denied" | "max_turns" | "blocked";

export interface PermissionRequest {
    tool: Tool<any>;
    input: any;
    title: string;
    decision: Decision;
    preview?: ToolDisplay;
    agentLabel?: string;
    /** The tool call waiting on the answer. */
    callId?: string;
    /** Why the auto-mode reviewer escalated. */
    classifierReason?: string;
    /** One plain-English line on what it does and what makes it risky. */
    summary?: string;
    /** Ends when the request no longer matters (its sub-agent was stopped): the prompt is withdrawn. */
    signal?: AbortSignal;
    /** A background sub-agent's (BackendPermission.background): not the turn's, so its end or Esc leaves it. */
    background?: boolean;
    /** run_with_secrets: the secrets the command gets in its environment, by name. Prompts show them. */
    secrets?: string[];
}

export interface PermissionResponse {
    allow: boolean;
    /** Rules to add for "don't ask again". */
    rules?: string[];
    scope?: "session" | "local" | "project" | "user";
    setMode?: PermissionMode;
    feedback?: string;
    /** "Yes, and allow this for the session": the request's decision.grant takes effect. */
    grant?: boolean;
    /** Nobody said no: the prompt closed by itself (its turn was stopped or ended). */
    unanswered?: boolean;
}

export interface AgentHost {
    emit(e: AgentEvent): void;
    /**
     * Who else in this app wrote in each of `folders` (other sessions, their sub-agents) from `since` (Date.now()) on,
     * a path counted for the deepest of `all` (the repository's worktrees) holding it: a turn's changes card says so
     * where its own work there can't be told from theirs (TurnSnapshots.others).
     */
    othersWorkingIn?(folders: string[], since: number, all: string[], until?: number): Map<string, OthersIn>;
    /**
     * Of `places` (worktrees of the repository, each with its own Git dir), the folders of those another session made
     * (worktree-owners.ts claim): a turn counts there only the files its own edits named (TurnSnapshots.anothers).
     */
    anothersWorktrees?(places: readonly { path: string; gitDir: string }[]): Promise<Set<string>>;
    /**
     * The folders of the worktrees the session's calls made since `since` (ms), once the calls that have ended are
     * matched with them: a turn's places, whatever its calls name (TurnSnapshots.madeSince).
     */
    madeSince?(since: number): Promise<string[]>;
    /** Missing in non-interactive mode: anything that needs approval is denied. */
    askPermission?(req: PermissionRequest): Promise<PermissionResponse>;
    /** Persist "don't ask again" rules. */
    saveRules?(rules: string[], scope: "local" | "project" | "user"): void;
    ui: UiBridge;
    /**
     * Messages the user typed while the agent was busy, to steer the running turn with. `record`, when
     * given, is run once some are taken and before their turn starts, so the output before them is recorded first.
     * `admit`, when given, runs one's UserPromptSubmit hooks, while the host still has it queued: "blocked" (a
     * hook blocked it, and the user is told) means it doesn't go and goes back to the user, "stopped" (the turn
     * was interrupted, or the backend can't take it) that none go and they stay queued, "go" that it goes: the
     * host hands back what admit gave for each that goes, in order. Those handed over without it (as strings)
     * have their hooks run after; one handed over with what's attached (an Admitted that goes) had them run
     * already, or there are none. `admit` is given what's attached too: its hooks read a long paste (which
     * rides as an attachment) as part of what the user wrote, as a prompt's do.
     */
    drainQueued?(record?: () => void, admit?: (text: string, attachments?: readonly AttachedPart[]) => Promise<Admitted>, id?: number): (string | Admitted)[] | Promise<(string | Admitted)[]>;
    /**
     * For a backend's CLI that's between its turns, waiting only on its background work: the first queued
     * message that can go now, as a prompt of its own, whatever its mode, prepared as a sent one is (its
     * attachments, @mentions and $skills). Not commands or `!commands`, nor held ones. `record` runs once one
     * is taken, before its turn starts, so the output before it is recorded first; `admit` runs the prompt's
     * hooks: "blocked" (a hook blocked it) means it's dropped, "stopped" (the turn was interrupted, or the
     * backend can't send any more) that it stays queued, "go" that it goes, with nothing awaited from then
     * until it's stored and sent.
     */
    drainWaiting?(steps: { record(): void; admit(parts: UserContent[], display: string): Promise<Admission> }): Promise<{ parts: UserContent[]; display: string } | undefined>;
    /**
     * Messages drainQueued handed over (each by the `id` it was given, with its texts and attachments as handed over)
     * that the backend's turn ended before taking: called before the run is over (a backend decides first). It returns
     * the ids it handed back to the user: only those leave the history. The rest, or all without it, go with the next
     * prompt, in a note.
     */
    unsteered?(steers: { id: number; texts: string[]; attachments: AttachedPart[] }[]): number[];
    /**
     * A turn is starting or ending here, whose prompt's place in the history the host counts on: what a CLI's background
     * work asked meanwhile isn't written yet (Agent.placeAsked, which the host calls once it's over).
     */
    placingTurn?(): boolean;
    /** A backend's CLI started a turn by itself: start a wake turn that adopts it (run's `adopt`). */
    wake?(w: BackendWake): void;
    /** The session's background work changed (a delegated task started or settled, a CLI reported a task). */
    backgroundChanged?(): void;
    /** The host tells the user itself when a background task ends (the GUI's notices): the agent doesn't say it too. */
    announcesBackgroundEnds?: boolean;
}

/** How each task asked to stop went (Agent.stopBackground). */
export type BackgroundStops = Record<string, BackgroundStop>;

export interface RunOptions {
    signal: AbortSignal;
    display?: string;
    kind?: "prompt" | "command" | "wake";
    /** The prompt is a /command the agent CLI runs itself. */
    cliCommand?: boolean;
    /** A wake turn the backend's CLI started by itself (AgentHost.wake): nothing is sent; the turn takes its events until it ends. */
    adopt?: BackendWake;
    /** Its UserPromptSubmit hooks went already, when it was queued to steer, with what they added: they don't run again. */
    admitted?: { context?: string };
    /** A wake that is another session's message: who sent it (kept with the prompt, so the transcript shows it). */
    from?: { id: string; title: string };
    /** Once its UserPromptSubmit hooks have decided, before the turn goes on: the reason one blocked it, or none. */
    admission?: (blocked?: string) => void;
}

/** What a queued message's hooks, and whether it can still go, decided (AgentHost.drainWaiting). */
export type Admission = "go" | "blocked" | "stopped";

/** A message to steer with, through its hooks (AgentHost.drainQueued): whether it goes, and what they add if it does. */
export interface Admitted {
    text: string;
    admission: Admission;
    context?: string;
    /** Images and files sent with it: they go into the turn with its text, as a prompt's do. */
    attachments?: AttachedPart[];
    /**
     * For one with attachments: it's still the host's (queued, attachments and all) until what runs the turn has
     * it. `accepted` once it does (an API model's request: at once; an agent CLI: SteerMessage.settle): the host
     * takes it out of its queue and records it, and it's stored; false when the host can't any more (it's closing:
     * it stays queued, on disk). `refused` when it doesn't go: it stays queued, to go as a prompt of its own.
     */
    transaction?: SteerTransaction;
}

/** A message with attachments steering a turn: the host's until it has gone (Admitted.transaction). */
export interface SteerTransaction {
    accepted(): boolean;
    refused(): void;
}

export interface Helpers {
    /** One-shot completion on a cheap model (classifier, summaries). */
    complete?(system: string, prompt: string, signal?: AbortSignal): Promise<string>;
    webSearch?(query: string, signal: AbortSignal): Promise<string>;
    /** One completion on the session's own model (an MCP server's sampling request): its text and the model. */
    sample?: Sampler;
    /** Resolve "provider:model" into a client (custom agents with their own model). */
    resolveModel?(ref: string): Promise<{ model: ModelInfo; client: ProviderClient } | undefined>;
}

export interface ModeRef {
    get(): PermissionMode;
    set(m: PermissionMode): void;
}

export interface AgentOptions {
    session: Session;
    model: ModelInfo;
    client: ProviderClient;
    settings: () => Settings;
    /** Read the current manager at each turn (including after approval changes). */
    approvedMcpServers?: () => ApprovedMcpServers;
    checker: PermissionChecker;
    classifier?: AutoClassifier;
    /** Fixed list, or a getter (MCP tools appear once their servers connect). */
    tools: Tool<any>[] | (() => Tool<any>[]);
    mode: ModeRef;
    toolState: ToolState;
    host: AgentHost;
    helpers?: Helpers;
    isSubagent?: boolean;
    /** Current folder trust; private working-tree snapshots require it. */
    trusted?: () => boolean;
    /** The session's skills, which Claude Code and Codex are given to run themselves. */
    skills?: () => readonly Skill[];
    /** A sub-agent's type and task, for its SubagentStop hooks. */
    subagent?: { type: string; description: string; parentSessionId: string };
    /** Read-only agent (explore): edits and state-changing commands are refused. */
    readOnly?: boolean;
    /** A read-only agent on a CLI (Claude Code, Codex, OpenCode and the like): the mode of the session it works for (its own is one where the CLI asks about everything). */
    sessionMode?: () => PermissionMode;
    /** Sub-agents: the folder its memory is kept in, which isn't Cavvy configuration for it. */
    memoryDir?: string;
    maxTurns?: number;
    /**
     * This run's --append-system-prompt. Added to the session's frozen system
     * prompt on each request rather than stored in it, so it also reaches a
     * resumed session and isn't kept by later runs without the flag.
     */
    appendSystemPrompt?: string;
    /**
     * The system prompt for this run in place of the session's frozen one, not saved: a resumed session
     * the run doesn't trust, whose prompt was frozen with the project's memory files in it.
     */
    systemPrompt?: string;
    /** Use the provider's server-side web search when available. */
    nativeWebSearch?: boolean;
    /**
     * Sub-agents: what the developer asked the parent for. The child's own
     * session holds only the task the parent wrote, which authorizes nothing.
     */
    parentRequests?: () => Pick<ReviewContext, "requests" | "summary">;
    /** Sub-agents: the task the parent gave it. */
    delegatedTask?: string;
    /** Sub-agents: the parent session's speed choice, read each request (a background task follows a later change). */
    parentFastMode?: () => boolean | undefined;
    /** The model catalog as the host last listed it (local servers aren't cached); the cache by default. */
    listings?: () => ProviderListing[];
    /**
     * A side chat's (src/agent/side-chat.ts): another session's conversation, sent before this one's own messages
     * and never part of them. An agent CLI is handed it with its first prompt, as a conversation it joins.
     */
    context?: () => readonly Message[];
}

const MAX_RETRIES = 10;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** Requests that got nothing back for minutes (sse.ts) are tried this many more times. */
const MAX_STALL_RETRIES = 2;
/** After the results of tools a turn was stopped in. */
const TOOL_INTERRUPT = "[Request interrupted by user for tool use]";

/** How much of a wake's report is shown and told when the session can't take the wake over (#305). */
const WAKE_REPORT_CHARS = 4000;

/** What a wake is about, in brackets, for the line that says what it reported. */
const aboutWake = (w: BackendWake) => (w.label?.trim() ? ` (${w.label.trim()})` : "");

export class Agent {
    readonly context = new ContextUse(this);
    readonly calls = new ToolCalls(this);
    readonly asked = new AskedNotes(this);
    readonly hooks = new AgentHooks(this);
    readonly signIns = new SignInWatch(this);
    readonly backend = new BackendRunner(this);
    readonly asks = new BackendPermissions(this);
    readonly served = new ServedTools(this);
    readonly subagents = new SubAgents(this);
    readonly session: Session;
    /** The model, with the window its CLI says it has. */
    model: ModelInfo;
    /** That window, once its CLI said it: a listing doesn't replace it. */
    private reportedWindow?: number;
    /** The model as it's listed, without that: what another session's agent starts from. */
    private listedAs: ModelInfo;
    get listed(): ModelInfo { return this.listedAs; }
    client: ProviderClient;
    readonly state: ToolState;
    readonly turnSnapshots?: TurnSnapshots;
    private pendingReminders: PendingNote[] = [];
    /** Why the model call is being retried right now (shown if the user stops it meanwhile). */
    private retrying?: string;
    /** The error the turn ended on, for StopFailure hooks. */
    private turnError?: string;
    /**
     * Messages whose images the model refused this turn, sent again without
     * them: recorded on the session (Session.refuseImages) once that's
     * answered, forgotten if it isn't (the images weren't the trouble then).
     */
    private refusing?: { model: string; messages: Set<Message> };
    /** A backend turn that takes steering at once (Codex), told when a message to steer with arrives. */
    private queueListeners = new Set<() => void>();
    /** Something was queued for this run before its backend listened: told as it does. */
    private queuedEarly = false;
    running = false;
    /** The session is being let go; awaited checkpoints must not append another prompt or tool result. */
    cutOff = false;
    /** This turn's prompt is in the session. */
    private prompted = false;
    /** When the model request now answering was sent. */
    sentAt = 0;
    /** How the last turn ended: only one that finished compacts while idle. */
    lastEnd?: TurnEndReason;
    /** The account each background task of the session's own CLI runs under, by provider and task id (see sessionEvent). */
    private cliTaskAccounts = new Map<string, { provider: string; accountId: string }>();
    /** Cavvy agents this turn passed to Claude Code (--agents), by name: their permission modes apply to their asks. */
    nativeDefs = new Map<string, AgentDef>();
    private nativeNotes = new Set<string>();
    private registration?: Registration;
    /** What Cavvy MCP server offers this turn, and its instructions (read by the server on each request). */
    serverTools: ServerTool[] = [];
    /** The last run stopped on the plan's usage limit (an agent CLI said so), and when that resets if known. */
    limitStop?: { resetsAt?: number };
    /** The last run or compaction was stopped and its agent CLI didn't answer in time: it may still be at it (BackendResult.unanswered). */
    stopUnanswered = false;
    /** The turn stopped because something isn't signed in (an agent CLI, gcloud for Vertex): which, and the advice the host's card replaces. */
    signedOutStop?: { target: string; account: string; advice: string };
    private serverInstructions = "";
    disposed = false;

    constructor(readonly o: AgentOptions) {
        this.session = o.session;
        this.model = this.listedAs = o.model;
        this.client = o.client;
        this.state = o.toolState;
        // Edits are saved into this session's file history; sub-agents get their parent's.
        if (!o.isSubagent) {
            this.state.fileHistory = FileHistory.for(o.session);
            // The session's own folder's, wherever its agent works now (a worktree it moved to, kept when the session was reopened).
            this.turnSnapshots = TurnSnapshots.for(o.session, this.state.projectRoot);
            const others = o.host.othersWorkingIn?.bind(o.host);
            if (this.turnSnapshots && others) this.turnSnapshots.others = others;
            const anothers = o.host.anothersWorktrees?.bind(o.host);
            if (this.turnSnapshots && anothers) this.turnSnapshots.anothers = anothers;
            const madeSince = o.host.madeSince?.bind(o.host);
            if (this.turnSnapshots && madeSince) this.turnSnapshots.madeSince = madeSince;
            if (this.turnSnapshots) this.turnSnapshots.backgroundSince = (since) => (this.state.background ?? new SessionBackground()).ranAfter(since, { delegated: this.delegatedTasks, shells: this.state.shells });
            // Language servers start on the first edit they handle and outlive this Agent (a model switch makes a new one).
            const root = this.state.projectRoot;
            this.state.lsp ??= new LspManager({ root, settings: o.settings, trusted: () => userTrusts(root) });
            this.state.lsp.attach(o.session.meta.id, (level, message) => this.emit({ type: "notice", level, message }));
            // Its tabs in the project's browser open with its first page, and close with the session (whoever owns the tool state disposes it).
            this.state.browser ??= new BrowserSession({ root, settings: o.settings, refuse: (url, approved) => o.checker.urlRefusal(url, approved) });
        }
    }

    /** An agent of its own for a sub-agent's task (SubAgents). */
    spawn(o: AgentOptions): Agent {
        return new Agent(o);
    }

    get tools(): Tool<any>[] {
        return typeof this.o.tools === "function" ? this.o.tools() : this.o.tools;
    }

    /** The host has a message to steer the running turn with. API models take it at their next step; a backend that can, now. */
    queueChanged() {
        this.tellQueued();
        // It's read once the call running now returns: one that only waits on a task returns for it. A CLI has to have it
        // first (TurnSink.steered); a turn of Cavvy's own hands it over with the call's result (drainSteering).
        if (this.running && !this.o.isSubagent && !isAgentBackend(this.client)) this.subagents.tasks().endWaits();
    }

    tellQueued() {
        this.queuedEarly ||= !this.queueListeners.size;
        for (const l of [...this.queueListeners]) l();
    }

    onQueued(listener: () => void): () => void {
        this.queueListeners.add(listener);
        if (this.queuedEarly) listener();
        this.queuedEarly = false;
        return () => this.queueListeners.delete(listener);
    }

    noteLimit(limit: Agent["limitStop"]) {
        this.limitStop = limit;
    }

    noteStop(unanswered: boolean) {
        this.stopUnanswered = unanswered;
    }

    get busy(): boolean {
        return this.running;
    }

    get options(): AgentOptions {
        return this.o;
    }

    /** The same model, with more known of it (a listing came); returns it as it is now. */
    modelDetails(model: ModelInfo): ModelInfo {
        this.listedAs = model;
        return (this.model = this.reportedWindow ? { ...model, contextWindow: this.reportedWindow } : model);
    }

    /** Its CLI says how large the model's window is: this session's to know, not the listing's (its model is every session's). */
    windowReported(window: number) {
        this.reportedWindow = window;
        if (this.model.contextWindow !== window) this.model = { ...this.model, contextWindow: window };
    }

    /** The model refused these messages' images: they're left out of what it's sent. */
    leaveImagesOut(model: string, messages: Message[]) {
        this.refusing = { model, messages: new Set(messages) };
    }

    /** It answered without them: they stay out for this model. */
    imagesStayOut() {
        if (this.refusing) this.session.refuseImages([...this.refusing.messages], this.refusing.model);
        this.refusing = undefined;
    }

    /** It failed all the same: the images weren't the trouble. */
    forgetRefusal() {
        this.refusing = undefined;
    }

    todosAre(todos: ToolState["todos"]) {
        this.state.todos = todos;
    }

    nextSteerId(): number {
        return ++this.steerIds;
    }

    searchesNatively(on: boolean) {
        this.o.nativeWebSearch = on;
    }

    /** The model is asked with another key, whose caches aren't the earlier one's. */
    clientChanged(client: ProviderClient) {
        this.client = client;
        this.context.cacheGone();
        this.session.setModel(modelRef(this.model));
    }

    /** Returns the model as it is here: the same one picked again keeps the window its CLI said. */
    setModel(model: ModelInfo, client: ProviderClient): ModelInfo {
        if (modelRef(model) !== modelRef(this.model)) this.reportedWindow = undefined;
        this.modelDetails(model);
        this.client = client;
        // Caches are per model: the next request reads the history afresh.
        this.context.cacheGone();
        this.session.setModel(modelRef(model));
        return this.model;
    }

    /**
     * The session's account for `provider`'s CLI changed. Caches are per account too: on that CLI, the next request
     * reads the history afresh (#421). True when it's the CLI the agent is on.
     */
    accountChanged(provider: string): boolean {
        if (!sameCli(this.model.provider, provider)) return false;
        // Its alias may be another model there, with another window: as listed, until its CLI says.
        this.reportedWindow = undefined;
        this.model = this.listed;
        this.context.cacheGone();
        return true;
    }

    /** Take back a note of where the mode or model is that hasn't been sent. */
    dropStateNote(kind: StateKind) {
        this.pendingReminders = this.pendingReminders.filter((r) => r.kind !== kind);
    }

    /** Queue a note for the model, delivered with the next user message. */
    addReminder(text: string) {
        this.pendingReminders.push({ text });
    }

    /** Say which mode it's in with the next prompt, where what the model last heard isn't known. */
    noteModeNow() {
        const mode = this.o.mode.get();
        this.pendingReminders = this.pendingReminders.filter((r) => r.kind !== "mode");
        this.pendingReminders.push({ kind: "mode", from: "", text: mode === "plan" ? modeNote("", "plan", isAgentBackend(this.client)) : `The permission mode is "${MODE_INFO[mode].label}"${modeMeaning(mode, isAgentBackend(this.client))}` });
    }

    /**
     * A note of where the mode or model is now, replacing one of the same kind
     * not sent yet: the model hears the current state once, not each step on
     * the way (and nothing if it's back where the model last heard it was).
     */
    private noteState(kind: StateKind, from: string, to: string, text: (from: string) => string) {
        const origin = this.pendingReminders.find((r) => r.kind === kind)?.from ?? from;
        this.pendingReminders = this.pendingReminders.filter((r) => r.kind !== kind);
        if (origin !== to) this.pendingReminders.push({ kind, from: origin, text: text(origin) });
    }

    noteModeChange(from: PermissionMode, to: PermissionMode) {
        if (from === to) return;
        // A backend turn in progress takes the new mode now (where the backend can), and so do
        // sub-agents running on Claude Code or Codex, each in its own mode (a read-only one stays read-only).
        const running = this.running && isAgentBackend(this.client) ? this.client : undefined;
        running?.setMode(to);
        // So does a CLI kept with no turn of ours: it can start one by itself (a background command ended), also after
        // the session switched to another model.
        this.backend.idleMode(running);
        // Each in the mode it works out under the new one: a read-only one stays read-only, one whose definition sets a mode keeps it (childMode).
        for (const c of this.subagents.children) if (isAgentBackend(c.client)) c.client.setMode(c.o.mode.get());
        this.noteState("mode", from, to, (origin) => modeNote(origin, to, isAgentBackend(this.client)));
    }

    /** The user picked another model (`from` is the one before, provider:id). */
    noteModelChange(from: string, to: ModelInfo) {
        const ref = modelRef(to);
        this.noteState("model", from, ref, () => `The user switched the model to ${to.name ?? to.id} (${ref}). You are now running as this model.`);
    }

    /** The system prompt as sent: the session's, plus --append-system-prompt. */
    systemPrompt(): string {
        const base = this.o.systemPrompt ?? this.session.meta.system ?? "";
        const append = this.o.appendSystemPrompt;
        // Sessions frozen by older versions may end with it already, as its own paragraph.
        if (!append || base === append || base.endsWith(`\n\n${append}`)) return base;
        return base ? `${base}\n\n${append}` : append;
    }

    private toolSchemas() {
        return this.tools.map(toSchema);
    }

    /** Fast mode as chosen for this session (a sub-agent's is the speed its parent runs at). */
    private fastModeChoice(): boolean | undefined {
        return this.o.parentFastMode ? this.o.parentFastMode() : (this.session.fastMode ?? this.o.settings().fastMode);
    }

    /** The speed this agent runs at: as chosen, where its model has fast mode. */
    fastMode(): boolean {
        return Boolean(this.fastModeChoice() && this.model.supportsFastMode);
    }

    /** The conversation with its images as this model may be sent them (src/providers/images.ts). */
    sendable(messages: Message[]): Promise<Message[]> {
        const model = modelRef(this.model);
        const refusing = this.refusing?.model === model ? this.refusing.messages : undefined;
        const def = getProvider(this.model.provider);
        return imagesFor(messages, { readsImages: this.model.supportsImages !== false, types: imageTypesOf(def), maxBase64: def?.imageBase64PerRequest, refused: (m) => Boolean(refusing?.has(m) || (m.role === "user" && m.meta?.imagesRefused?.includes(model))) });
    }

    request(messages: Message[], signal: AbortSignal, extra: Partial<ChatRequest> = {}): ChatRequest {
        const s = this.o.settings();
        return {
            model: this.model,
            system: this.systemPrompt(),
            messages,
            tools: this.toolSchemas(),
            maxTokens: s.maxOutputTokens,
            effort: s.effort === "persistent" ? undefined : s.effort,
            fastMode: this.fastMode(),
            showThinking: s.showThinking,
            signal,
            webSearch: this.o.nativeWebSearch,
            // The tools and instructions are the same in each session (and sub-agent of a type) in the project: cached once for all of them.
            cacheSystem: true,
            cacheKey: this.session.meta.id,
            ...extra,
        };
    }

    // -----------------------------------------------------------------------

    /** Run one user turn to completion. */
    /** `admitted`: its UserPromptSubmit hooks went already (when it was queued to steer), with what they added. */
    /** `adopt`: a wake turn its backend's CLI started by itself (AgentHost.wake): nothing is sent, its events are taken. */
    async run(content: UserContent[], opts: RunOptions): Promise<TurnEndReason> {
        if (this.running) throw new Error("Agent is already running");
        this.running = true;
        // A wake's own are the turn's to store.
        if (opts.kind !== "wake") this.session.takenReports.clear();
        const thisRun: { over: boolean } = (this.thisRun = { over: false });
        this.prompted = false;
        this.queuedEarly = false;
        this.limitStop = undefined;
        this.stopUnanswered = false;
        this.signedOutStop = undefined;
        this.signIns.newRun();
        // Interrupting a turn stops the delegated tasks it waits on. Those in the background (started on this
        // turn or an earlier one) run on: only an explicit stop ends them (#228, stopBackground).
        const onAbort = () => this.subagents.cancelTasks();
        opts.signal.addEventListener("abort", onAbort, { once: true });
        this.hooks.hookStop = undefined;
        this.lastEnd = undefined;
        this.turnError = undefined;
        this.backend.backendSaid = undefined;
        this.context.autoCompactBlocked = false;
        // A turn is work: the session goes up the sidebar (Session.worked), wherever it runs (the app, the terminal, cavvy run).
        if (!this.o.isSubagent) this.session.worked(Date.now(), true);
        try {
            if (!this.o.isSubagent) {
                // SessionStart hooks still running (a first prompt sent at once): their context and watch paths come first.
                if (this.session.hooksStarting) await Promise.race([this.session.hooksStarting, new Promise((r) => opts.signal.addEventListener("abort", r, { once: true }))]);
                this.hooks.watchFiles();
                // Taken once: later turns leave the watch list as hooks have changed it since.
                const paths = this.session.hookWatchPaths;
                this.session.hookWatchPaths = undefined;
                if (paths) this.hooks.watchFiles()?.setDynamic(paths);
            }
            const reason = (this.lastEnd = await this.runInner(content, opts));
            if (reason === "error" && !this.o.isSubagent) {
                const message = this.turnError ?? "The turn ended on an error";
                void this.hooks.run("StopFailure", { error: errorType(message), error_details: message, last_assistant_message: this.lastAssistantText() });
            }
            return reason;
        } finally {
            thisRun.over = true;
            // A refusal is kept only once the retry is answered. A turn that ends first (stopped, max turns, an error) keeps
            // nothing out: a compaction or another request after it sends the images again.
            this.refusing = undefined;
            // The turn's closing snapshot goes on after it (what reads it waits for it, TurnSnapshots.settled): a turn
            // that changed thousands of files is done when its agent is.
            void this.turnSnapshots?.end().catch(() => undefined);
            opts.signal.removeEventListener("abort", onAbort);
            this.running = false;
            this.prompted = false;
            // Reports a turn took and never stored (the session closed first) are still the session's to give.
            this.session.takenReports.clear();
            this.subagents.delegations?.messagesRead();
            this.asked.placeAsked();
            if (!this.o.isSubagent) {
                this.session.worked(Date.now(), true);
                this.state.computer?.letGo();
            }
        }
    }

    private async runInner(content: UserContent[], opts: RunOptions): Promise<TurnEndReason> {
        const prompt = await this.startPrompt(content, opts);
        if (typeof prompt === "string") return prompt;
        // Claude Code, Codex: the backend runs the whole turn with its own tools (the prompt as stored: redacted).
        if (isAgentBackend(this.client)) return this.backend.runBackend(this.client, prompt.content, opts.signal, opts.kind === "wake", opts.adopt);
        this.refusing = undefined;
        return new ApiTurn(this, opts.signal).run();
    }

    /** The prompt in the session, with what goes with it; or how the turn ended before one was. */
    private async startPrompt(content: UserContent[], opts: RunOptions): Promise<UserMessage | TurnEndReason> {
        const { signal } = opts;
        const promptText = promptTextOf(content);
        const checkpoint = await this.checkpoint(opts.display ?? promptText);
        if (this.cutOff) return "aborted";

        // A wake isn't something the user typed. One whose hooks went when it was queued to steer: what they added.
        if (opts.admitted) {
            if (opts.admitted.context) this.addReminder(opts.admitted.context);
        } else if (opts.kind !== "wake") {
            const h = await this.hooks.promptHooks(promptText, signal);
            if (h.blocked) {
                opts.admission?.(h.blocked);
                this.emit({ type: "turn_end", reason: "blocked" });
                return "blocked";
            }
            if (h.context) this.addReminder(h.context);
        }
        opts.admission?.();
        // A turn its CLI started by itself (adopt) is sent nothing: Cavvy's notes, results and context all wait
        // for the next prompt that is sent, as they do for a /goal.
        const adopting = Boolean(opts.adopt);
        // SessionStart hooks' context goes with the first prompt after them.
        for (const c of this.o.isSubagent || adopting ? [] : this.session.takeHookContext()) this.addReminder(c);

        // Its images fitted to what providers take, before they're stored (and resent every turn). Claude Code and Codex take them as they came.
        const parts: UserContent[] = [...(isAgentBackend(this.client) ? content : await fitContent(content))];
        // A /goal to Claude Code or Codex is their own command, sent as typed: Cavvy's notes wait for the next prompt.
        const goalCommand = isAgentBackend(this.client) && GOAL_COMMAND.test(promptText);
        const keepNotes = goalCommand || adopting;
        // Reports of delegated tasks the agent hasn't been given go with this prompt.
        if (!keepNotes) {
            this.subagents.deliverTasks(false);
            this.subagents.deliverHeld();
        }
        // Background tasks that stopped when Cavvy quit (the session was open with them running): said once, with
        // a prompt that takes the reminders now (it's stored just below). Taking them writes them stopped in the
        // log, so not for a /goal, which leaves its reminders for the next prompt (kept in memory only).
        const lost = this.o.isSubagent || keepNotes ? [] : (this.state.background?.takeLost() ?? []);
        // With the kill switch off (liveSessions), only written stopped, as before: the agent isn't told.
        if (lost.length && this.liveSessions) this.addReminder(lostNote(lost));
        for (const r of keepNotes ? [] : this.pendingReminders.splice(0)) parts.push(reminder(r.text));
        // Codex's edits are checked too: what came after their wait goes with this prompt (after a /goal, with the next).
        const late = keepNotes ? undefined : this.calls.lateDiagnostics();
        if (late) parts.push(late);
        // A CLI's own turn that this model can't take over: nothing answers its row, which isn't a turn cut off (`ended`).
        const unadopted = opts.adopt && !(isAgentBackend(this.client) && this.client.adoptsTurns && opts.adopt.provider === this.model.provider) ? opts.adopt : undefined;
        const prompt = this.session.push({ role: "user", content: parts, meta: { kind: opts.kind ?? "prompt", display: opts.display, checkpoint, ...(opts.cliCommand ? { cliCommand: true as const } : {}), ...(opts.from ? { from: opts.from } : {}), ...(opts.kind === "wake" && opts.adopt ? { background: true as const } : {}), ...(unadopted ? { ended: true as const } : {}) } });
        this.session.reportsStored();
        this.prompted = true;
        if (unadopted) return this.cannotAdopt(unadopted);
        return prompt;
    }

    /** What the model said last, for Stop and StopFailure hooks. */
    lastAssistantText(): string {
        const last = assistantText(this.session.messages);
        // Nothing since the user's last message: what a backend said before it isn't an answer to it.
        return last && (this.backend.backendSaid ?? last);
    }

    /**
     * Wakes that may join the running turn, as one reminder. Events are noted in the transcript; a message from another
     * session is shown there whole, from whom (peer_message), and kept with what's stored (meta.peers, joinedPeers).
     */
    /** `save`: its line is kept with the session's notices, for a reopened session to show where it joined. */
    takeWakes(save: boolean): { text: string; wakes: Wake[]; peers?: PeerNote[] } | undefined {
        if (this.o.isSubagent) return undefined;
        const wakes = this.state.wakes?.drainRunning() ?? [];
        if (!wakes.length) return undefined;
        const events = wakes.filter((w) => !w.from);
        // The terminal marks it with ↻; the GUI draws its own icon for a wake, over the text without the mark.
        if (events.length) {
            const said = wakeDisplay(events);
            this.emit({ type: "notice", level: "info", message: `↻ ${said}`, data: { wake: true, text: said } });
            if (save) this.session.recordNotice("info", said, { wake: true });
        }
        const peers = wakes.filter((w) => w.from).map((w) => ({ from: w.from!, text: w.message ?? w.text }));
        for (const w of wakes) if (w.from) this.emit({ type: "peer_message", key: peerKey(w), from: w.from, text: w.message ?? w.text });
        return { text: formatWakes(wakes), wakes, ...(peers.length ? { peers } : {}) };
    }

    /**
     * Messages the user sent to steer the running turn (AgentHost.drainQueued), each through its
     * UserPromptSubmit hooks as a prompt sent on its own is (runInner): one a hook blocks doesn't join the
     * turn, and what they add goes with them. `live`: whether the backend can still take them.
     */
    async drainSteering(signal: AbortSignal, record?: () => void, live?: () => boolean, defer = false, id?: number): Promise<{ texts: string[]; context: string[]; attachments: AttachedPart[]; transaction?: SteerTransaction }> {
        const hooked = !this.o.isSubagent && Boolean(this.hooks.settings().hooks?.UserPromptSubmit?.length);
        const stopped = () => this.cutOff || signal.aborted || live?.() === false;
        const admit = async (text: string, attachments?: readonly AttachedPart[]): Promise<Admitted> => {
            // As a prompt's (runInner): its words, then what it pasted.
            const h = await this.hooks.promptHooks(promptTextOf([{ type: "text", text }, ...(attachments ?? [])]), signal);
            if (stopped()) return { text, admission: "stopped" };
            return h.blocked ? { text, admission: "blocked" } : { text, admission: "go", context: h.context };
        };
        const drained = (await this.o.host.drainQueued?.(record, hooked ? admit : undefined, id)) ?? [];
        const texts: string[] = [];
        const context: string[] = [];
        const attachments: AttachedPart[] = [];
        const lost: string[] = [];
        let transaction: SteerTransaction | undefined;
        for (const d of drained) {
            if (typeof d !== "string") {
                if (d.admission !== "go") {
                    d.transaction?.refused();
                    continue;
                }
                // One with attachments goes once the turn has it: an API model's request takes it now; a CLI's
                // backend says when (`defer`, SteerMessage.settle).
                if (d.transaction) {
                    if (defer) transaction = d.transaction;
                    else if (!d.transaction.accepted()) continue;
                }
                texts.push(d.text);
                if (d.context) context.push(d.context);
                if (d.attachments) attachments.push(...d.attachments);
                continue;
            }
            // From a host that hands them over without running them (a script's steering): they run now. Those
            // stopped meanwhile can't go back to it, nor go unchecked: the user is told.
            if (!hooked) {
                texts.push(d);
                continue;
            }
            const h = lost.length ? undefined : await this.hooks.promptHooks(d, signal);
            if (!h || stopped()) lost.push(d);
            else if (!h.blocked) {
                texts.push(d);
                if (h.context) context.push(h.context);
            }
        }
        if (lost.length) this.emit({ type: "notice", level: "warn", message: `Not sent (stopped while its UserPromptSubmit hooks ran): ${lost.join("\n\n")}` });
        return { texts, context, attachments, ...(transaction ? { transaction } : {}) };
    }

    /** The folder's first snapshot taken now, ahead of the first prompt, which would wait for it (TurnSnapshots.warm). */
    warmSnapshots() {
        if (!this.o.isSubagent && this.o.trusted?.()) void this.turnSnapshots?.warm()?.catch(() => undefined);
    }

    async checkpoint(prompt: string, snapshotOnly = false, record?: (checkpoint: number | undefined) => void): Promise<number | undefined> {
        // Steering inside tool results isn't a /rewind target: keep its edit copies with the original prompt.
        const history = this.o.isSubagent ? undefined : this.state.fileHistory;
        const cp = snapshotOnly ? history?.nextId() : history?.begin();
        // Once drained, queued text must be on disk before a capture can yield to session shutdown.
        record?.(cp);
        if (cp !== undefined && this.o.trusted?.()) await this.turnSnapshots?.begin(cp, redact(prompt));
        return cp;
    }

    /**
     * Drop the history from message `index` (a prompt) on, for /rewind, with
     * what came from it: the context estimate, read state, todos, the approved
     * plan and the auto-mode reviewer's verdicts. Notes that went out with that
     * prompt were pending just before it, so they're queued again.
     */
    rewind(index: number) {
        if (this.running) throw new Error("Agent is already running");
        const dropped = this.session.messages.slice(index);
        const prompt = dropped[0];
        this.session.rewind(index);
        this.context.contextTokens = 0;
        this.context.lastUsageTotal = 0;
        resetToolState(this.state, this.session.messages);
        this.o.classifier?.clearCache();
        // Notes about the mode or model aren't queued again as they were: what's current is said instead.
        const notes = prompt?.role === "user" ? promptNotes(prompt) : [];
        this.pendingReminders.unshift(...notes.filter((n) => !stateKind(n)).map((text) => ({ text })));
        // The mode may have changed in the dropped turns: say what it is now.
        this.noteModeNow();
        // So may the model, if a dropped prompt told it of a switch (a switch since is still queued).
        const switched = dropped.some((m) => m.role === "user" && promptNotes(m).some((n) => stateKind(n) === "model"));
        if (switched && !this.pendingReminders.some((r) => r.kind === "model")) {
            this.pendingReminders.push({ kind: "model", from: "", text: `You are running as ${this.model.name ?? this.model.id} (${modelRef(this.model)}).` });
        }
    }

    interrupted(_duringTools: boolean): TurnEndReason {
        // Stopped while waiting to try again: what it was waiting on is why nothing came back.
        if (this.retrying) this.session.recordNotice("warn", `Stopped while retrying: ${this.retrying}`);
        this.retrying = undefined;
        this.session.push({ role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }], meta: { kind: "interrupt" } });
        this.emit({ type: "turn_end", reason: "aborted" });
        return "aborted";
    }

    /**
     * Its session is being closed while this turn is still stopping (a CLI
     * backend gets seconds to answer an interrupt; a tool may not stop at
     * once): note the interrupt now, as the turn would have. The caller lets
     * the file go right after, so what the turn still writes is dropped, not
     * recorded after this.
     */
    noteStopped(): Promise<void> {
        const stopping = this.noteInterrupt();
        this.asked.placeAsked(true);
        return stopping;
    }

    private noteInterrupt(): Promise<void> {
        this.cutOff = true;
        const stopping = this.turnSnapshots?.stop() ?? Promise.resolve();
        // Not running, or its prompt isn't in yet (then nothing of the turn is).
        if (!this.running || !this.prompted) return stopping;
        const last = this.session.lastMessage;
        if (last?.role === "user" && (last.meta?.kind === "interrupt" || last.content.some((p) => p.type === "text" && p.text === TOOL_INTERRUPT))) return stopping;
        const calls = last?.role === "assistant" ? toolCallsOf(last) : [];
        if (!calls.length) {
            this.interrupted(false);
            return stopping;
        }
        // Tools still running: their calls get results, or the next request is refused.
        this.session.push({
            role: "user",
            content: [...calls.map((c) => ({ type: "tool_result" as const, toolCallId: c.id, toolName: c.name, content: "Interrupted by user", isError: true })), { type: "text", text: TOOL_INTERRUPT }],
            meta: { kind: "tool_results" },
        });
        this.emit({ type: "turn_end", reason: "aborted" });
        return stopping;
    }

    /**
     * A notice that says how the turn ended: shown now, and kept in the
     * session file, so a reopened session shows why the turn stopped (it's
     * never sent to a model).
     */
    endNotice(level: "warn" | "error", message: string, data?: NoticeData) {
        // It stopped on something signed out, and there's someone to ask: the host shows the sign-in in place of the advice to run it by hand.
        const out = level === "error" && !this.o.isSubagent && this.o.host.ui.requestSignIn ? signInAdvised(message) : undefined;
        if (out) {
            this.signedOutStop = { target: out.target, account: out.account, advice: out.advice };
            message = message.replace(out.advice, "").replace(/[\s:.]+$/, "") + ".";
        }
        if (level === "error") this.turnError = message;
        this.session.recordNotice(level, message, data);
        this.emit({ type: "notice", level, message, ...(data ? { data } : {}) });
    }

    emit(e: AgentEvent) {
        this.noteReach(e);
        try {
            this.o.host.emit(e);
        } catch {
            // UI errors must not break the loop
        }
    }

    /** Where the agent works now, as it last said (AgentEvent cwd): an agent CLI's can differ from the folder it started in. */
    private workingAt?: string;

    /**
     * Where the open turn reaches, for its snapshot to tell the worktrees it worked in from ones that only changed
     * meanwhile (TurnSnapshots.reach): the folder the agent works in, and what its tool calls name (a relative path
     * from that folder), its sub-agents' too.
     */
    noteReach(e: AgentEvent) {
        const snapshots = this.turnSnapshots;
        if (!snapshots) return;
        if (e.type === "cwd") {
            // Working there isn't changing it: only what its writing calls do there is (a CLI says where it works at
            // each turn's start, and moves for a read-only `cd`).
            this.workingAt = e.cwd;
        } else if (e.type === "tool_start") {
            const here = this.workingAt ?? this.state.cwd;
            // A sub-agent's launch writes nothing itself (its own steps say where it worked), nor does moving to a worktree.
            if (!readsOnly(e) && !SPAWNS_AGENT.has(e.call.name) && !MOVES.has(e.call.name)) reachFrom(snapshots, e, here);
        } else if (e.type === "subagent") {
            // Its own folder (as it says, or as it was started in): where its commands run.
            let inner = e.event, id = e.parentId;
            // Without one said, it works where the agent that started it does (the nearest that said).
            let at = this.subagents.subCwd.get(id) ?? this.workingAt ?? this.state.cwd;
            while (inner.type === "subagent") {
                id = inner.parentId;
                inner = inner.event;
                at = this.subagents.subCwd.get(id) ?? at;
            }
            if (inner.type === "cwd") this.subagents.subCwd.set(id, inner.cwd);
            else if (inner.type === "tool_start" && !readsOnly(inner) && !SPAWNS_AGENT.has(inner.call.name) && !MOVES.has(inner.call.name)) reachFrom(snapshots, inner, at);
        }
    }

    // -----------------------------------------------------------------------
    // Hooks (src/agent/hooks.ts)

    /**
     * A turn request's max output: as set, unless the window cut the reserve
     * short. Then it's what fits beside the context (an estimate, with a margin),
     * never less than the reserve.
     */
    private turnMaxTokens(): number | undefined {
        const asked = this.o.settings().maxOutputTokens;
        const window = this.model.contextWindow;
        // With no known output limit, a guessed one could exceed what the model allows.
        const most = Math.min(asked ?? Infinity, this.model.maxOutput ?? Infinity);
        if (!window || !Number.isFinite(most)) return asked;
        const reserve = this.context.outputReserve(window);
        if (most <= reserve || reserve === Math.min(this.model.maxOutput ?? 32_000, 32_000)) return asked;
        return Math.min(most, Math.max(reserve, window - Math.ceil(this.context.estimatedContext() * 1.2)));
    }

    // -----------------------------------------------------------------------
    // Model calls with retries

    callModel(signal: AbortSignal, extra: Partial<ChatRequest> = {}, messages?: Message[]): Promise<AssistantMessage> {
        return this.withRetries(signal, async () => {
            const last = (messages ?? this.session.messages).at(-1);
            this.emit({ type: "request_start", ...(last?.role === "user" && last.meta?.kind === "continuation" ? { continuation: true } : {}) });
            const sendable = await this.sendable(messages ?? withContext(this.o.context?.(), this.session.messages));
            // After any retries: the cache dates from the request that was answered.
            this.sentAt = Date.now();
            this.context.requested();
            return this.client.stream(this.request(sendable, signal, { maxTokens: this.turnMaxTokens(), ...extra }), (e: StreamEvent) => this.forward(e));
        });
    }

    /** A request (a turn's, a compaction's), sent again after a transient error: with backoff, or when the provider says to. */
    async withRetries(signal: AbortSignal, send: () => Promise<AssistantMessage>): Promise<AssistantMessage> {
        let stalls = 0;
        this.retrying = undefined;
        try {
            for (let attempt = 1; ; attempt++) {
                try {
                    return await send();
                } catch (e) {
                    if (isAbort(e, signal)) throw new ProviderError("aborted");
                    const pe = e instanceof ProviderError ? e : new ProviderError((e as Error)?.message ?? String(e), undefined, false);
                    // Each stall waits minutes for a byte: after a few, the provider is down, and the turn says so.
                    if (pe.stalled && ++stalls > MAX_STALL_RETRIES) throw pe;
                    if (!pe.retryable) throw pe;
                    if (pe.retryAfterMs !== undefined && pe.retryAfterMs > MAX_RETRY_AFTER_MS) {
                        throw new ProviderError(`${pe.message}. Provider requested retry after ${Math.ceil(pe.retryAfterMs / 1000)}s; automatic retries stop above ${MAX_RETRY_AFTER_MS / 1000}s. Try again after that wait.`, pe.status, false, pe.retryAfterMs, pe.body);
                    }
                    if (attempt >= MAX_RETRIES) throw pe;
                    const base = Math.min(32_000, 1000 * 2 ** (attempt - 1));
                    const delay = pe.retryAfterMs ?? Math.round(base * (0.75 + Math.random() * 0.5));
                    const reason = redact(pe.message);
                    this.retrying = `${retryWords(reason)} (attempt ${attempt})`;
                    this.emit({ type: "retry", attempt, delayMs: delay, reason });
                    await sleep(delay, signal);
                }
            }
        } finally {
            // Interrupted while waiting, the reason is still there for interrupted().
            if (!signal.aborted) this.retrying = undefined;
        }
    }

    private forward(e: StreamEvent) {
        switch (e.type) {
            case "text":
            case "thinking":
            case "tool_call_start":
            case "tool_call_delta":
            case "server_tool":
                this.emit(e);
                break;
            case "notice":
                // Sent again by the provider itself: the cache dates from now.
                if (e.resent) this.sentAt = Date.now();
                this.emit({ type: "notice", level: "info", message: e.message });
                break;
            case "retry":
                this.emit(e);
                break;
        }
    }

    // -----------------------------------------------------------------------
    // Agent backends (src/backends): Claude Code and Codex run the turn

    /** Approvals as they stand for each CLI launch (a Stop-hook continuation or a resume retry starts another), never more than the turn began with. */
    freshApprovals(base: { approvedMcpServers?: ApprovedMcpServers }): ApprovedMcpServers | undefined {
        if (!base.approvedMcpServers) return undefined;
        try {
            return this.o.approvedMcpServers?.();
        } catch {
            return undefined;
        }
    }

    /** Claude Code runs this turn with the plugins loaded itself (src/plugins/native.ts). */
    pluginsNative(): boolean {
        return isAgentBackend(this.client) && !this.o.readOnly && loadsPluginsNatively(this.model.provider);
    }

    backendTurn(signal: AbortSignal, session: SessionHost, sink: TurnSink): Omit<BackendTurn, "prompt" | "images" | "resumeId"> {
        const s = this.o.settings();
        let trusted = false;
        let approvedMcpServers: ApprovedMcpServers | undefined;
        try {
            trusted = this.cliProjectTrusted();
            approvedMcpServers = this.o.approvedMcpServers?.();
        } catch {
            trusted = false;
            sink.emit({ type: "notice", level: "warn", message: "Could not check folder trust or approved MCP servers; this turn runs without project configuration or MCP servers." });
        }
        return {
            cwd: this.state.cwd,
            accountId: this.session.accountId(this.model.provider),
            model: this.model,
            mode: this.o.mode.get(),
            effort: effortFor(this.model, s.effort),
            fastMode: this.fastMode(),
            appendSystemPrompt: this.o.appendSystemPrompt,
            backgroundWaitSec: s.claudeCode?.backgroundWaitSec,
            liveSessions: s.agentCli?.liveSessions !== false,
            wakeOnBackgroundCommand: s.codex?.wakeOnBackgroundCommand !== false,
            // Nothing adopts the CLI's report turns after this one (-p, the SDK runner, a sub-agent): it waits for them.
            untilQuiet: !this.o.host.wake,
            additionalDirectories: s.permissions?.additionalDirectories ?? [],
            trusted,
            // The backend registers a project's own only where the user trusted it (the list may come from implicit trust).
            skills: this.o.skills?.() ?? [],
            ...(this.pluginsNative() ? { pluginDirs: claudePluginDirs(this.state.cwd, trusted) } : {}),
            approvedMcpServers,
            rules: { deny: s.permissions?.deny ?? [], ask: s.permissions?.ask ?? [], root: this.state.projectRoot },
            maxTurns: this.o.maxTurns,
            // Claude Code runs some of them itself; Codex only says what it does, so it hears of all of them.
            // Claude Code runs the plugins' hooks with the plugins (--plugin-dir), so only Cavvy's own are registered with it.
            hooks: baseCli(this.model.provider) === "claude-code" ? backendOwnedHooks(this.hooks.settings()) : s.hooks,
            orchestrator: this.orchestrator(),
            readOnly: this.o.readOnly,
            agents: this.nativeAgents(trusted),
            signal,
            sessionKey: this.session.meta.id,
            processMark: this.state.session,
            session,
            sink,
        };
    }

    /** On Claude Code, Cavvy's agents run on its own Agent tool; none for sub-agents, which can't start more. */
    private nativeAgents(trusted: boolean): BackendTurn["agents"] {
        this.nativeDefs.clear();
        if (!agentCli(this.model.provider)?.caps.nativeAgents || this.o.isSubagent || this.o.readOnly) return undefined;
        try {
            const defs = loadAgents(this.state.projectRoot);
            const notes: string[] = [];
            const agents = claudeAgents(defs, { mode: this.o.mode.get(), trusted, cwd: this.state.cwd, projectRoot: this.state.projectRoot, settings: this.o.settings(), notes });
            for (const d of defs) if (Object.hasOwn(agents, d.name)) this.nativeDefs.set(d.name, d);
            // Said once a session, not every turn.
            for (const n of notes) if (!this.nativeNotes.has(n)) {
                this.nativeNotes.add(n);
                this.emit({ type: "notice", level: "warn", message: n });
            }
            return agents;
        } catch {
            return undefined;
        }
    }

    // -----------------------------------------------------------------------
    // Delegation (src/agent/delegation.ts): a backend main agent hands tasks
    // to other providers' models through Cavvy's MCP tools.

    /** Whether the turn's CLI was given one of Cavvy's tools, by its served name. */
    serves(tool: string): boolean {
        return this.serverTools.some((t) => t.name === tool);
    }

    /**
     * The MCP server for this turn; none for sub-agents. Delegation tools when it's on and there's another provider to
     * delegate to; secret tools when there's someone to ask.
     */
    private orchestrator(): OrchestratorServer | undefined {
        if (this.o.isSubagent || this.disposed) return undefined;
        const cli = baseCli(this.model.provider);
        const given = cliTools({
            provider: () => this.model.provider,
            oneShot: this.oneShot,
            state: this.state,
            settings: this.o.settings(),
            ui: this.o.host.ui,
            served: this.served,
            toolContext: (signal) => this.calls.toolContext("", signal),
            delegation: {
                listings: () => this.listings(),
                projectTrusted: () => this.projectTrusted(),
                checkModel: (ref) => this.checkModel(ref),
                claimCall: (args, meta) => this.backend.stream.claimDelegateCall(args, meta),
                tasks: this.subagents.tasks(),
                reportsBack: this.subagents.reportsBack,
            },
        });
        if (!given) return undefined;
        const { tools } = given;
        this.serverTools = tools;
        this.serverInstructions = given.instructions.join("\n\n");
        // Codex gets them as developer instructions, and Claude Code in its appended system prompt: it keeps only about
        // the first 4,000 characters of a server's instructions (measured on 2.1.325), and none of an appended prompt is cut.
        this.registration ??= registerTools(
            () => this.serverTools,
            () => (baseCli(this.model.provider) === "codex" || baseCli(this.model.provider) === "claude-code" ? undefined : this.serverInstructions),
        );
        return {
            name: MCP_SERVER_NAME,
            // Which CLI calls, for what that one decides (runWithSecrets): its background work can go on after a switch to another.
            url: decidesOnSecrets(cli) ? `${this.registration.url}?cli=${cli}` : this.registration.url,
            authorization: this.registration.authorization,
            tools: tools.map((t) => t.name),
            inputKeys: Object.fromEntries(tools.map((t) => [t.name, inputKeysOf(t.inputSchema)])),
            checksItself: given.checksItself,
            readOnly: tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
            cliDecides: decidesOnSecrets(cli) ? tools.filter((t) => t.name === "run_with_secrets").map((t) => t.name) : [],
            instructions: this.serverInstructions,
            // Above the longest wait, so Cavvy's own timeout is what ends a long call.
            toolTimeoutSec: DELEGATION_LIMITS.maxWaitMs / 1000 + 5 * 60,
        };
    }

    private listings(): ProviderListing[] {
        return this.o.listings?.() ?? cachedListings();
    }

    /**
     * The host's decision about the folder (whether this run uses the project's memory files, agents and
     * skills), or undefined when it made none and the folder's own trust decides.
     */
    projectTrusted(): boolean | undefined {
        return this.o.trusted?.();
    }

    /**
     * Whether an agent CLI's turn here reads the project's own configuration (its settings, hooks, MCP servers).
     * Implicit session trust does not authorize it, and a run told not to trust the folder (the SDK's trusted:
     * false) keeps it off even where the user trusted it. Throws when trust can't be checked.
     */
    cliProjectTrusted(): boolean {
        return this.projectTrusted() !== false && trustedByUser(this.state.cwd);
    }

    /** The folder an agent CLI's turn runs in: where shell commands have moved to, not always where the session began. */
    get cliCwd(): string {
        return this.state.cwd;
    }

    /** A non-interactive run (-p): it ends with this turn, and tasks still running end with it. */
    get oneShot(): boolean {
        return !this.o.host.askPermission;
    }

    /**
     * The agentCli.liveSessions kill switch (on unless it's false). Off, the session-level background behaviour
     * of #219 PR 2 falls back to what it was: Esc stops every delegated task (cancelTasks), a delegated task's end
     * is a transcript line again rather than the window's notice (deliverTasks; the runtime and the TUI send no
     * background notices), and the agent isn't told of tasks that stopped when Cavvy quit. The Background list,
     * its log lines and the user's explicit Stop stay: they only add a view and an action the user takes.
     */
    get liveSessions(): boolean {
        return this.o.settings().agentCli?.liveSessions !== false;
    }

    /**
     * A wake turn to adopt, on a model that can't take one (another provider's now, or one that runs no CLI). Nothing
     * went wrong: the background work ended, as the turn's own row says, and the model hears of it with the next prompt.
     */
    private cannotAdopt(w: BackendWake): TurnEndReason {
        const name = getProvider(w.provider)?.name ?? w.provider;
        const report = this.tellUnadopted(w, name, "which this session ran on earlier");
        this.keptNotice(report ? `The model gets this with your next message:\n${report}` : `${name} is following up on it.`);
        this.emit({ type: "turn_end", reason: "done" });
        return "done";
    }

    /**
     * A turn its CLI started by itself, waiting to be taken over in the process releaseAccountProcess lets go of for
     * an account change (#408): it isn't taken over. What it reported is shown and told to the model, as cannotAdopt
     * does (#305). Called before the release, so what a turn without a report says is still collected, as it ends with it.
     */
    dropAdopt(w: BackendWake) {
        const name = getProvider(w.provider)?.name ?? w.provider;
        const report = this.tellUnadopted(w, name, "on the account this session used before");
        this.endNotice("warn", `${name} started a turn of its own, but it ran on the account this session used before, whose process stops for the account change.${report ? ` What it reported${aboutWake(w)}:\n${report}` : ""}`);
    }

    /** A wake turn not taken over: what its background work reported isn't lost with it (#305). Told to the model with the next prompt, and returned to be shown. */
    private tellUnadopted(w: BackendWake, name: string, whose: string): string | undefined {
        const said = w.report?.trim() ? redact(w.report.trim()) : undefined;
        const report = said && said.length > WAKE_REPORT_CHARS ? `${said.slice(0, WAKE_REPORT_CHARS)}…` : said;
        if (report) this.addReminder(`${name}, ${whose}, reported on background work it was doing${aboutWake(w)}:\n${report}`);
        else void this.laterReport(w, name, whose);
        return report;
    }

    /** An info line that's kept with the session, for a reopened one to show too. */
    keptNotice(message: string) {
        this.session.recordNotice("info", message);
        this.emit({ type: "notice", level: "info", message });
    }

    /**
     * A wake not taken over that carried no report (a Claude Code monitor's event: only the turn it started saw its
     * output): what that turn said, once it ends, is shown and told to the model, as a report is (#305).
     */
    private async laterReport(w: BackendWake, name: string, whose: string) {
        // Every backend is asked now, not once the one before has answered: a process about to be let go of (an
        // account change) still has the turn now, and gives what it says until the turn ends with the process.
        const asks = this.backend.wakeReports(w);
        for (const ask of asks) {
            const said = await ask;
            if (said === undefined) continue;
            const text = redact(said.trim());
            if (!text || this.disposed) return;
            const report = text.length > WAKE_REPORT_CHARS ? `${text.slice(0, WAKE_REPORT_CHARS)}…` : text;
            this.keptNotice(`What ${name}'s turn said${aboutWake(w)}:\n${report}`);
            this.addReminder(`${name}, ${whose}, took a turn of its own on background work it was doing${aboutWake(w)}, and said:\n${report}`);
            return;
        }
    }

    /** Session-level news from a backend: its background tasks, a notice outside any turn. */
    sessionEvent(e: SessionEvent, hostAccount: string) {
        // Disposed: the session is let go, or another took its place (the TUI's /new rebinds the background list
        // first), and what its CLI reports now (its tasks stopping with the process, say) is no longer this one's.
        if (this.disposed) return;
        if (e.type === "notice") return this.emit(e);
        if (e.type === "event") return this.backend.stream.emit(e.event);
        // The account its process signed in with, as the backend says; else the one the reporting turn ran on.
        // Never the session's selection now: an old process can report new work after a switch.
        const key = `${e.task.provider}\0${e.task.id}`;
        if (e.task.status !== "running") this.cliTaskAccounts.delete(key);
        else if (e.accountId !== undefined || !this.cliTaskAccounts.has(key)) this.cliTaskAccounts.set(key, { provider: e.task.provider, accountId: e.accountId ?? hostAccount });
        this.state.background?.report(e.task);
        this.o.host.backgroundChanged?.();
    }

    /** The session's background work, as one list (src/agent/background.ts): running and ended. */
    backgroundTasks(): BackgroundTaskInfo[] {
        return (this.state.background ?? new SessionBackground()).list({ delegated: this.delegatedTasks, shells: this.state.shells });
    }

    /** Restart the session's live CLI process (it didn't answer a stop): what it runs in the background stops. */
    async restartBackend(): Promise<boolean> {
        if (!isAgentBackend(this.client) || !this.client.restart) return false;
        await this.client.restart(this.session.meta.id);
        return true;
    }

    /**
     * Stop background work: these tasks, or every one running. A delegated task and a shell of Cavvy's
     * own stop here; one an agent CLI runs is asked of its backend (none can while its CLI isn't running).
     * `left`: also what the session's commands left running that no task shows (every one running: yes).
     */
    async stopBackground(ids?: string[], left = !ids): Promise<BackgroundStops> {
        // Every one: a background Task still being set up doesn't start either (#259). Not the delegations' generation:
        // a delegate the turn waits on, being set up or running, goes on.
        if (!ids) this.subagents.backgroundStops++;
        const all = this.backgroundTasks();
        const targets = ids ?? all.filter((t) => t.status === "running").map((t) => t.id);
        const out: BackgroundStops = {};
        const cli: string[] = [];
        await Promise.all(
            targets.map(async (id) => {
                // One that had already ended (the list the user stopped from was a moment old) keeps its own
                // outcome: the stop counts as theirs only when it's what ended the task.
                const task = this.subagents.delegations?.get(id);
                if (task) {
                    if (task.status === "running") this.subagents.delegations!.cancel(id, true);
                    out[id] = task.status === "running" ? "stopped" : "ended";
                    return;
                }
                const shell = this.state.shells.get(id);
                if (shell) {
                    if (shell.exitCode !== null) {
                        out[id] = "ended";
                        return;
                    }
                    // Its process already gone (its exit not taken in yet): it ended on its own.
                    if ((await shell.kill()) === "gone") {
                        out[id] = "ended";
                        return;
                    }
                    // The agent may be counting on a monitor to wake it: it hears it was stopped with the next message.
                    if (shell.monitor) this.addReminder(stoppedMonitorNote(shell));
                    out[id] = "stopped";
                    return;
                }
                const t = all.find((x) => x.id === id);
                if (!t) out[id] = "unknown";
                else if (t.status !== "running") out[id] = "ended";
                else if (!t.stoppable) out[id] = "not_stoppable";
                else cli.push(id);
            }),
        );
        if (cli.length) {
            const backend = isAgentBackend(this.client) ? this.client : undefined;
            // The CLI asked: the model can change while it answers.
            const provider = this.model.provider;
            const mine = cli.filter((id) => all.find((t) => t.id === id)?.provider === provider);
            for (const id of cli) if (!mine.includes(id) || !backend?.stopBackground) out[id] = "not_stoppable";
            if (mine.length && backend?.stopBackground) Object.assign(out, await backend.stopBackground(this.session.meta.id, mine).catch(() => Object.fromEntries(mine.map((id) => [id, "failed" as const]))));
            // Its CLI doesn't know it (the run it was in is over, without a word of its end): it isn't running.
            for (const id of mine) {
                if (out[id] !== "unknown") continue;
                this.cliTaskAccounts.delete(`${provider}\0${id}`);
                const t = this.state.background?.get(id);
                // Not another CLI's task of the same id that the list (keyed by id alone) now shows.
                if (t?.status !== "running" || t.provider !== provider) continue;
                this.state.background!.report({ ...t, status: "stopped", endedAt: Date.now(), withProcess: true });
                out[id] = "stopped";
            }
        }
        // Everything, the user said: also what the session's commands left running where no task shows it (a server
        // started with nohup, something that outlived the shell that started it).
        if (left && this.state.session) {
            const ended = await endLeftRunning(this.state.session).catch(() => []);
            if (ended.length) this.emit({ type: "notice", level: "info", message: redact(leftNotice(ended)) });
        }
        this.o.host.backgroundChanged?.();
        return out;
    }

    /** Tasks delegated in this session (/tasks). */
    get delegatedTasks(): DelegatedTask[] {
        return this.subagents.delegations?.list() ?? [];
    }

    /**
     * The session's own CLI background work still running (idle between turns too), with the account it runs under:
     * as its CLIs report it, by provider and id. Not the Background list, which keys tasks by id alone, so one CLI's
     * task ending there can hide another's of the same id still running.
     */
    runningCliTasks(): { provider: string; accountId: string }[] {
        return [...this.cliTaskAccounts.values()];
    }

    /** The user stops one delegated task, or all of them; how many were running. */
    stopDelegated(id?: string): number {
        if (!this.subagents.delegations) return 0;
        return id ? Number(this.subagents.delegations.cancel(id, true)) : this.subagents.delegations.cancelAll(true);
    }

    /** Aborted when the agent is disposed: what a backend asks between turns, and a background sub-agent's prompt (BackendPermission.background), waits until then. */
    lifetime = new AbortController();

    /**
     * The session is done with this agent: stop its delegated tasks (waiting a moment for them), let go of the
     * CLI processes its backends keep for the session (releaseBackends), and revoke its MCP token.
     */
    async dispose(graceMs = 3000): Promise<void> {
        this.disposed = true;
        this.lifetime.abort();
        const released = this.releaseBackends();
        this.hooks.dispose();
        this.registration?.close();
        this.registration = undefined;
        const running = this.subagents.close();
        if (running.length) await Promise.race([Promise.all(running.map((t) => t.settled)), Bun.sleep(graceMs)]);
        await released;
    }

    /**
     * Let go of the CLI processes the backends this agent used keep for its session: what runs in them stops.
     * Called when it's disposed, and when a sub-agent's run is over.
     */
    async releaseBackends(): Promise<void> {
        await this.backend.release();
    }

    /**
     * The session's account for an agent CLI changed (#377): let go of the process its backend keeps for the session,
     * signed in as the earlier account, at once, with what runs in it. Nothing it does after (a background task
     * ending, a turn it starts to report one) can then run on the earlier account under this session's new one. The
     * next turn starts one on the new account (resuming the native session where it shares its history). Returns how
     * many of its background tasks were running and stopped with it.
     */
    async releaseAccountProcess(provider: string): Promise<StoppedTask[]> {
        if (!this.backend.ranOn(provider)) return [];
        const running = new Set(this.backgroundTasks().filter((t) => sameCli(t.provider, provider) && t.status === "running").map((t) => t.id));
        await this.backend.release(provider);
        // Each by its label (Claude Code's description, Codex's command cut short), the whole command for the tooltip.
        return this.backgroundTasks()
            .filter((t) => running.has(t.id) && t.status !== "running")
            .map((t) => ({ label: t.label, ...(t.command && t.command !== t.label ? { command: t.command } : {}) }));
    }

    /**
     * The session switched away from an agent CLI (#412): its own goal, if it's going on, pauses in the process its
     * backend keeps for the session (AgentBackendClient.pauseGoal), with that process's background work left running.
     * Returns the goal as paused, or undefined with none going on. Throws when the CLI didn't take the pause.
     */
    async pauseNativeGoal(provider: string): Promise<NativeGoal | undefined> {
        return this.backend.pauseGoal(provider);
    }

    /** Whether a model can run a delegated task: its provider is set up, and the model exists there. */
    private async checkModel(ref: string): Promise<string | { effortLevels?: Effort[]; effort?: Effort }> {
        const p = parseModelRef(ref);
        if (!p) return `"${ref}" isn't a model reference (provider:model).`;
        const r = await this.o.helpers?.resolveModel?.(ref);
        if (!r) return `${getProvider(p.provider)?.name ?? p.provider} isn't set up in ${APP_TITLE}, so ${ref} can't run here. Call models to see what can.`;
        const listed = this.listings().find((l) => l.provider.id === p.provider)?.models;
        if (listed?.length && !listed.some((m) => m.id === p.id)) return `${p.provider} has no model "${p.id}". Call models (with provider "${p.provider}") to see its models.`;
        return { effortLevels: r.model.effortLevels, effort: inheritedEffort(r.model, this.o.settings().effort) };
    }

    /** The last SteerMessage.id given. */
    private steerIds = 0;
    /** The run under way (or the last): over once its run() ends, for good (what its callbacks capture). */
    thisRun: { over: boolean } = { over: true };

    // -----------------------------------------------------------------------
    // Tools

    findTool(name: string): Tool<any> | undefined {
        return this.tools.find((t) => t.name === name);
    }

}

/** Whether the user trusted the folder themselves (not for the session only); no when that can't be read. */
function userTrusts(dir: string): boolean {
    try {
        return trustedByUser(dir);
    } catch {
        return false;
    }
}
