// The agent loop: send the conversation to the model, run the tools it asks
// for (with permission checks), feed the results back, repeat until done.
//
// Invariants that keep every provider's prompt cache and Anthropic's
// preserved thinking valid:
//   - history is append-only; the system prompt and tool list are frozen
//   - mode changes and other Cavvy notes are appended as reminder text
//   - every tool call gets exactly one tool result, even when interrupted
//   - an interrupted (partial) model response is discarded, never stored

import type { TurnEndReason } from "./turn-end";
import { randomUUID } from "crypto";
import type {
    AttachedPart,
    AssistantMessage,
    ChatRequest,
    ImagePart,
    Message,
    ModelInfo,
    PdfPart,
    ProviderClient,
    StreamEvent,
    TextPart,
    TodoItem,
    ToolCallPart,
    ToolResultPart,
    Usage,
    UserContent,
    UserMessage,
} from "../providers/types";
import { retryWords } from "./retry-words";
import { ProviderError, modelRef, parseModelRef, textOf, toolCallsOf, assistantText } from "../providers/types";
import { effortFor, type Effort, type Settings } from "../config/settings";
import { claudePluginDirs, loadsPluginsNatively, withoutPluginHooks } from "../plugins/native";
import type { ApprovedMcpServers } from "../mcp/manager";
import type { PermissionMode } from "../permissions/modes";
import { MODE_INFO } from "../permissions/modes";
import { toolRefusal } from "../permissions/outcome";
import type { Decision } from "../permissions/checker";
import { PermissionChecker } from "../permissions/checker";
import { oneOff } from "./helper-requests";
import { AutoClassifier, needsSummary, summaryFits, type ReviewContext } from "../permissions/classifier";
import { sandboxKind, sandboxPolicy, type Sandbox } from "../permissions/sandbox";
import { APP_TITLE, cavvyHome } from "../config/paths";
import type { Sampler, Tool, ToolContext, ToolDisplay, ToolResult, ToolState, UiBridge } from "../tools/types";
import { formatWakes, wakeDisplay, type Wake } from "./wakes";
import { ComputerSession } from "../computer/session";
import { isComputerTool, isReadOnly, isShellTool } from "../tools/types";
import { searchMode, WebSearchTool } from "../tools/web-tools";
import { coerceInput, validateInput, EXPLORE_TOOLS, toSchema } from "../tools/index";
import { answeredQuestion } from "../tools/meta-tools";
import { isReadOnlyCommand, notReadOnly } from "../permissions/bash-safety";
import { mcpToolMatches, workingBashRules } from "../permissions/rules";
import { toolNameFor } from "../mcp/manager";
import { costOf, promptTokens, type CostEstimate } from "../providers/pricing";
import { redactMessage, reportKey, Session } from "./session";
import { liveDebug } from "../backends/live/debug";
import { hookApplies, isAsync, matcherFn, runHandler, runHooks, runInBackground, type HookEvent, type HookOutcome, type HookServices } from "./hooks";
import { FileWatchHooks, type FileEvent } from "./file-watch-hooks";
import { instructionsLoadedHooks, sessionStartHooks } from "./session-hooks";
import { askedCall, askedPlan, askedQuestions, type AskedQuestion } from "./asked";
import { compactRequestMessage, estimateTokens, summaryMessage, transcriptCompactRequest, compactTranscriptText, handoffTranscript } from "./compact";
import { withContext } from "./side-chat";
import { cacheTtl, idleCompactPlan, type CacheWindow, type IdleCompactPlan } from "./idle-compact";
import { agentMemoryDir, agentMemoryPrompt, DEFAULT_MAX_TURNS, findSkill, loadAgents, readAgentMemory, type AgentDef } from "./agents";
import { childMode, createAgentWorktree, finishAgentWorktree, fromServers, keepLocal, startAgentServers, withAgentHooks, worktreeNote, type AgentServers, type AgentWorktree, type WorktreeOutcome } from "./subagent-setup";
import { buildSystemPrompt, EXPLORE_APPEND, SUBAGENT_CORE } from "./system-prompt";
import { FileHistory, promptNotes, resetToolState } from "./checkpoints";
import { TurnSnapshots, type TurnCapture } from "./turn-snapshots";
import { redact, redactedLine } from "../util/redact";
import type { Skill } from "./skills";
import { limitNotice } from "../backends/limits";
import { claudeAgents } from "../backends/claude-agents";
import { isAgentBackend, type AgentBackendClient, type BackendPermission, type BackgroundStop, type BackendWake, type SessionEvent, type SessionHost, type TurnSink, type BackendResult, type BackendTurn, type OrchestratorServer, type PermissionAnswer, type SteerMessage } from "../backends/types";
import { agentCli, baseCli } from "../backends/defs";
import { getProvider, imageTypesOf } from "../providers/registry";
import { ACCOUNT_PROVIDERS, accountPlace, type AccountPlace } from "../providers/accounts";
import { attachedAsText, forBackend, pastedTexts, readsPdf } from "../providers/files";
import { fitContent, fitToolImages, hasImages, imagesFor } from "../providers/images";
import { cachedListings, type ProviderListing } from "../providers/models";
import { loadAgentSecrets } from "../providers/agent-env";
import { registerTools, type Registration, type ServedRun, type ServerTool, type ServerToolResult } from "../mcp/server";
import { allowedAhead, ApprovedCalls, Callers, cliDecidedName, cliDecidedTool, decidesItself, leftToCli, UNNAMED_CALL } from "./cli-decides";
import { inputKeysOf } from "../backends/served-tools";
import { CRON_TOOL_NAMES, SCHEDULE_INSTRUCTIONS, scheduleServerTools } from "./schedule-tools";
import { THEME_INSTRUCTIONS, THEME_TOOL_NAMES, servedThemeName, themeServerTools } from "../themes/tools";
import { WATCH_INSTRUCTIONS, watchServerTools } from "../tools/git-tools";
import { SIGN_IN_INSTRUCTIONS, signInServerTools, signInToolTitle } from "../tools/sign-in-tools";
import { nativeServerCall, SERVER_INSTRUCTIONS, SERVER_TOOL_NAMES, SERVERS_ELSEWHERE_INSTRUCTIONS, servedServerName, serverServerTools } from "../tools/server-tools";
import { findRecipe, signedOutIn, signInRecipes, type SignInRecipe } from "./sign-in-recipes";
import { signInAdvised } from "../backends/account-login";
import { MONITOR_INSTRUCTIONS, monitorServerTools, nativeMonitorCall, stoppedMonitorNote } from "../tools/monitor";
import { BROWSER_INSTRUCTIONS, BrowserNavigateTool, browserServerTools, nativeBrowserCall, servedBrowserName } from "../tools/browser-tools";
import { lentAs, lentMode } from "../tools/lent";
import { narrowerMode } from "./peers";
import { STEERING, steeredTexts } from "./history-digest";
import { COMPUTER_INSTRUCTIONS, ComputerActTool, computerServerTools, nativeComputerCall, servedComputerName } from "../tools/computer-tools";
import { SIMULATOR_INSTRUCTIONS, SimulatorControlTool, nativeSimulatorCall, servedSimulatorName, simulatorServerTools } from "../tools/simulator-tools";
import { githubServerTools, nativeGithubCall, servedGithubName } from "../tools/github-tools";
import { nativeWorktreeCall, servedWorktreeFor, WORKTREE_INSTRUCTIONS, worktreeServerTools } from "../tools/worktree-tools";
import { onServer } from "../servers/role";
import { nativeSessionCall, servedSessionName, servedSessionTool, SESSION_TOOL_NAMES, sessionInstructions, sessionServerTools } from "../tools/session-tools";
import { nativeNoteCall, NOTE_TOOL_NAMES, noteServerTools, servedNoteName } from "../tools/suggestion-note-tools";
import { nativeSuggestCall, SERVED_SUGGEST_NAME, servedSuggestName, servedSuggestTool, SUGGEST_INSTRUCTIONS, SUGGEST_TOOL_NAMES, suggestServerTools, SuggestTaskTool } from "../tools/suggest-tools";
import { offered } from "../tools/index";
import { canDriveSessions, canSuggest } from "./tool-list";
import { delegatedInfo, endedText, lostNote, SessionBackground, type BackgroundTaskInfo } from "./background";
import { SECRET_INSTRUCTIONS, secretCallError, secretTools, secretToolTitle } from "./secret-tools";
import { readFile } from "fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "path";
import { homedir } from "os";
import { shellWords, toolPaths } from "../server/worktree-agents";
import { BashTool } from "../tools/bash";
import { LspManager, DIAGNOSED_TOOLS, MAX_FILE_CHARS } from "../lsp/manager";
import { BrowserSession } from "../browser/session";
import { formatForModel, redactedReport, summaryLine } from "../lsp/diagnostics";
import {
    DELEGATE_TOOL,
    DELEGATION_LIMITS,
    MCP_SERVER_NAME,
    Delegations,
    catalog,
    delegationAvailable,
    inheritedEffort,
    orchestrationInstructions,
    orchestratorTitle,
    orchestratorTools,
    WAIT_ENDED,
    taskReport,
    taskStatusText,
    wasStopped,
    type ChildRequest,
    type ChildResult,
    type DelegatedTask,
    type TaskDoing,
} from "./delegation";
import { isTrusted, trustedByUser } from "../config/trust";
import { deniedWithin } from "../permissions/rules";
import { canonical, expandPath, isInside } from "../util/files";
import type { AnsweredQuestion, NoticeData, OthersIn, PlanLimits, StoppedTask } from "../server/protocol";
import type { NativeGoal } from "./goal";
import { cavvyCompactAt, noteCompactAt, outputReserve } from "../backends/compact-at";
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

export type { TurnEndReason } from "./turn-end";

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
    /** A user's prompt joined this run. For a steer the CLI can refuse, only once it has taken it. */
    tookMessage?(): void;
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
    /** A sub-agent can inherit native search only if its tool list and its parent permit it. */
    inheritNativeSearch?: boolean;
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
/** How a Task's result reaches the model once it's in the background. */
const TASK_REPORTS = "Its result comes to you automatically when it finishes; TaskStatus shows how it's going, or waits for it.";
/** After the results of tools a turn was stopped in. */
const TOOL_INTERRUPT = "[Request interrupted by user for tool use]";

/** Messages steered with, as one text: one with only images or files adds none. */
function joinSteered(texts: readonly string[], sep: string): string {
    return texts.filter((t) => t.trim()).join(sep);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new ProviderError("aborted"));
        const t = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(t);
            reject(new ProviderError("aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** The shared background-shell list, noting the ids of the shells added through it. */
function trackShells<V>(shells: Map<string, V>, added: Set<string>): Map<string, V> {
    return new Proxy(shells, {
        get(target, p) {
            if (p === "set") return (k: string, v: V) => (added.add(k), target.set(k, v));
            const v = Reflect.get(target, p, target);
            return typeof v === "function" ? v.bind(target) : v;
        },
    });
}

/** The promise's value, or `fallback` once the signal ends. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
    if (signal.aborted) return Promise.resolve(fallback);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<T>((r) => {
        onAbort = () => r(fallback);
        signal.addEventListener("abort", onAbort, { once: true });
    });
    return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort!));
}

/** What the agent hears when the auto-mode reviewer blocks an action. */
export function blockedByReviewer(reason: string): string {
    return `Auto mode's safety reviewer blocked this: ${reason || "it isn't routine"}\nDon't try to get the same result another way (another command, a script, a split or encoded form): that will be blocked too. If a clearly safer approach does the job, take it; if not, stop and tell the user what you need and why.`;
}

function isAbort(e: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    const err = e as { name?: string; message?: string };
    return err?.name === "AbortError" || err?.message === "aborted";
}

function isContextOverflow(e: unknown): boolean {
    const err = e as ProviderError;
    const msg = String(err?.message ?? "") + String(err?.body ?? "");
    return (err?.status === 400 || err?.status === 413 || err?.status === undefined) && /prompt is too long|context.{0,20}(length|window|limit)|maximum context|too many (input )?tokens|input (is )?too long|exceeds the context|exceeds the maximum number of tokens/i.test(msg);
}

/**
 * A request refused for its images: too large, too many, not decodable, or a
 * model that takes none. Anthropic's "many-image requests" is documented,
 * and its "image dimensions exceed max allowed size" seen live; OpenRouter's
 * "No endpoints found that support image input" and the other wordings are
 * the shapes such errors take. "image" counts as a word only, not inside a
 * name (a tool called image_lookup), and an error about a tool's or
 * function's schema is never about the conversation's images.
 */
export function isImageRejection(e: unknown): boolean {
    const err = e as ProviderError;
    const msg = String(err?.message ?? "") + String(err?.body ?? "");
    if (!(err?.status === 400 || err?.status === 404 || err?.status === 413 || err?.status === 422) || isContextOverflow(e)) return false;
    if (/\b(tool|function)s?\b[^\n]{0,40}\b(schema|parameters)\b|\b(schema|parameters)\b[^\n]{0,40}\b(tool|function)s?\b|input_schema|\btools\.\d/i.test(msg)) return false;
    return /many-image|(?<![\w-])images?(?![\w-])[^.\n]{0,80}\b(exceeds?|too (large|big|many)|dimensions?|invalid|could not|couldn't|unable to|not supported|unsupported|does not match|not (a )?valid)|\b(invalid|unsupported|could not process|cannot process|can't process)\b[^.\n]{0,30}(?<![\w-])images?(?![\w-])|image_url|image input|image_parse_error/i.test(msg);
}

/**
 * What a read-only agent hears when it tries to change something. For a
 * command: what in it isn't read-only (so it doesn't send the same command
 * again), and which ones do run.
 */
function readOnlyRefusal(toolName: string, command?: string, why?: string): string {
    if (toolName !== "Bash") return "This is a read-only agent: that action isn't allowed. Report what should be changed instead.";
    const what = why ?? (command !== undefined ? notReadOnly(command) : undefined);
    return `This is a read-only agent, and ${what ?? "this command isn't read-only"}. Only read-only commands run: plain commands such as cat, rg, wc or git log, and pipes of them, with no loops, subshells, $(…) or > redirects. Tests, builds and scripts don't run either. Leave out or replace just that part, or report what should be run or changed instead.`;
}

/** How much of a wake's report is shown and told when the session can't take the wake over (#305). */
const WAKE_REPORT_CHARS = 4000;

/** What a wake is about, in brackets, for the line that says what it reported. */
const aboutWake = (w: BackendWake) => (w.label?.trim() ? ` (${w.label.trim()})` : "");

/** For a backend whose last turn was stopped without its knowing (Cavvy was closed or died while it worked). */
const BACKEND_CUT_OFF = "Your last turn in this session was cut off: Cavvy stopped while you were working (it was closed, or it crashed), so that turn may not have finished what it set out to do.";

/** A /goal command, which a CLI backend runs as its own. */
const GOAL_COMMAND = /^\s*\/goal(\s|$)/i;

/** A prompt's words as hooks and checkpoints read them: its text parts, then pasted texts. */
function promptTextOf(content: readonly UserContent[]): string {
    return [...content.filter((p): p is TextPart => p.type === "text").map((p) => p.text), ...pastedTexts(content)].join("\n");
}

/** A message from another session that joined a turn, as kept with it (meta.peers). */
type PeerNote = { from: { id: string; title: string }; text: string };

/** Names one message from another session in the turn's events (peer_message, peer_withdrawn). */
function peerKey(w: Wake): string {
    return `${w.from?.id ?? ""}:${w.at}`;
}

function reminder(text: string): TextPart {
    return { type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` };
}

/** Notes that say where something is now: only the latest of each kind matters. */
type StateKind = "mode" | "model";

interface PendingNote {
    text: string;
    kind?: StateKind;
    /** For a state note: where it was when the model last heard ("" when that's unknown, after a rewind). */
    from?: string;
}

/** `own`: an agent CLI's model, whose CLI has its own way to present a plan and tells it. */
const planNote = (own: boolean) =>
    `Plan mode is now active. The user wants you to research and plan before changing anything. Do not edit files, run commands that change state, or commit; those tools will be refused. Explore with read-only tools, then present your plan${own ? "" : " with the ExitPlanMode tool"}. If the user only asked a question, just answer it.`;

/**
 * What a mode means, for a model whose tools Cavvy checks. An agent CLI runs in its own counterpart of the mode
 * (BackendPermission.ownMode), which asks for other things than Cavvy's does: it hears the mode's name only.
 */
function modeMeaning(to: PermissionMode, own: boolean): string {
    return own ? "." : `: ${MODE_INFO[to].description}`;
}

/** What the model hears when the mode went from `from` (as it last heard) to `to`. */
function modeNote(from: string, to: PermissionMode, own = false): string {
    if (to === "plan") return planNote(own);
    if (from === "plan") return `Plan mode has ended. The permission mode is now "${MODE_INFO[to].label}"; you can make changes again.`;
    return `The user switched the permission mode to "${MODE_INFO[to].label}"${modeMeaning(to, own)}`;
}

/** Which state a note (a reminder's text) reports, this version's wording or an earlier one's. */
function stateKind(note: string): StateKind | undefined {
    if (/^(Plan mode is now active\.|Plan mode has ended\.|The user switched the permission mode to |The permission mode is ")/.test(note)) return "mode";
    if (/^(The user switched the model to |You are running as )/.test(note)) return "model";
    return undefined;
}

/**
 * A message without its notes on the mode or model: in the transcript a
 * backend is given of turns it missed they're stale ("You are now running
 * as" another model), and its own turn says where things are now.
 */
function withoutStateNotes(m: Message): Message {
    if (m.role !== "user") return m;
    const content = m.content.filter((p) => p.type !== "text" || !promptNotes({ ...m, content: [p] }).some((n) => stateKind(n)));
    return content.length === m.content.length ? m : { ...m, content };
}

/** Longest summary a permission prompt shows: it heads the prompt, so the rest of what's asked stays in view. */
const MAX_PREVIEW_SUMMARY = 200;

/**
 * A preview's summary as the prompts show it: one plain line, redacted and bounded (redactedLine). Part of it can come
 * from the model (a title, an element's name), which mustn't fake or hide what's asked.
 */
export function oneLineSummary(d: ToolDisplay | undefined): ToolDisplay | undefined {
    return d?.summary ? { ...d, summary: redactedLine(d.summary, MAX_PREVIEW_SUMMARY) } : d;
}

export class Agent {
    readonly session: Session;
    model: ModelInfo;
    client: ProviderClient;
    readonly state: ToolState;
    readonly turnSnapshots?: TurnSnapshots;
    private pendingReminders: PendingNote[] = [];
    /** Why the model call is being retried right now (shown if the user stops it meanwhile). */
    private retrying?: string;
    /** additionalContext from PostToolUse hooks, sent along with the tool results. */
    private toolHookContext: string[] = [];
    /** A hook said continue: false during this turn: the turn ends, with this reason. */
    private hookStop?: string;
    /** A PreCompact hook refused automatic compaction this turn. */
    private autoCompactBlocked = false;
    /** The error the turn ended on, for StopFailure hooks. */
    private turnError?: string;
    /**
     * Messages whose images the model refused this turn, sent again without
     * them: recorded on the session (Session.refuseImages) once that's
     * answered, forgotten if it isn't (the images weren't the trouble then).
     */
    private refusing?: { model: string; messages: Set<Message> };
    private fileWatch?: FileWatchHooks;
    /** A backend turn that takes steering at once (Codex), told when a message to steer with arrives. */
    private queueListeners = new Set<() => void>();
    /** Something was queued for this run before its backend listened: told as it does. */
    private queuedEarly = false;
    private running = false;
    /** The session is being let go; awaited checkpoints must not append another prompt or tool result. */
    private cutOff = false;
    /** This turn's prompt is in the session. */
    private prompted = false;
    /** Prompt tokens of the most recent request (context usage). */
    contextTokens = 0;
    private lastUsageTotal = 0;
    /** The prompt cache of the conversation's last request (idle compaction keeps it from going to waste). */
    private cache?: CacheWindow;
    /** An idle compaction was tried on this cache: failed or cancelled, it isn't tried again until the next request. */
    private idleTried = false;
    /** When the model request now answering was sent. */
    private sentAt = 0;
    /** How the last turn ended: only one that finished compacts while idle. */
    private lastEnd?: TurnEndReason;
    /** The last few tool calls, for the auto-mode reviewer ("Bash: npm test"). */
    private recentActions: string[] = [];
    /** Tasks a backend (Claude Code, Codex) delegated to other models through Cavvy's MCP tools. */
    private delegations?: Delegations;
    /** The account each background task of the session's own CLI runs under, by provider and task id (see sessionEvent). */
    private cliTaskAccounts = new Map<string, { provider: string; accountId: string }>();
    /** Cavvy agents this turn passed to Claude Code (--agents), by name: their permission modes apply to their asks. */
    private nativeDefs = new Map<string, AgentDef>();
    private nativeNotes = new Set<string>();
    private registration?: Registration;
    /** What Cavvy MCP server offers this turn, and its instructions (read by the server on each request). */
    private serverTools: ServerTool[] = [];
    /** The last run stopped on the plan's usage limit (an agent CLI said so), and when that resets if known. */
    limitStop?: { resetsAt?: number };
    /** The last run or compaction was stopped and its agent CLI didn't answer in time: it may still be at it (BackendResult.unanswered). */
    stopUnanswered = false;
    /** The turn stopped because something isn't signed in (an agent CLI, gcloud for Vertex): which, and the advice the host's card replaces. */
    signedOutStop?: { target: string; account: string; advice: string };
    private serverInstructions = "";
    /** The backend's open delegate calls: a delegated agent's work shows under the call that started it. */
    private delegateCalls: { id: string; input: Record<string, unknown>; claimed: boolean }[] = [];
    private disposed = false;
    /**
     * The agent backends this agent ran turns on, each of which may keep a CLI process for its session (release).
     * Not just the current client: a switch of model, provider or account (a new client) leaves the old one's
     * process, and what runs in it, until the agent is done.
     */
    private backendsUsed = new Set<AgentBackendClient>();
    /** Sub-agents running now (Task, delegated tasks). */
    private children = new Set<Agent>();

    constructor(private o: AgentOptions) {
        this.session = o.session;
        this.model = o.model;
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

    get tools(): Tool<any>[] {
        return typeof this.o.tools === "function" ? this.o.tools() : this.o.tools;
    }

    /** The host has a message to steer the running turn with. API models take it at their next step; a backend that can, now. */
    queueChanged() {
        this.tellQueued();
        // It's read once the call running now returns: one that only waits on a task returns for it. A CLI has to have it
        // first (TurnSink.steered); a turn of Cavvy's own hands it over with the call's result (drainSteering).
        if (this.running && !this.o.isSubagent && !isAgentBackend(this.client)) this.tasks().endWaits();
    }

    private tellQueued() {
        this.queuedEarly ||= !this.queueListeners.size;
        for (const l of [...this.queueListeners]) l();
    }

    get busy(): boolean {
        return this.running;
    }

    get options(): AgentOptions {
        return this.o;
    }

    setModel(model: ModelInfo, client: ProviderClient) {
        this.model = model;
        this.client = client;
        // Caches are per model: the next request reads the history afresh.
        this.cache = undefined;
        this.session.setModel(modelRef(model));
    }

    /**
     * The session's account for `provider` changed. Caches are per account too: on that provider, the next request
     * reads the history afresh (#421). True when it's the provider the agent is on.
     */
    accountChanged(provider: string): boolean {
        if (baseCli(this.model.provider) !== baseCli(provider)) return false;
        this.cache = undefined;
        return true;
    }

    /** A choice before the first request is where the session starts. A running
     * agent can already have work in flight before it records its first message. */
    get conversationStarted(): boolean {
        return this.session.messageCount > 0 || this.busy || this.delegatedTasks.some((t) => t.status === "running");
    }

    /** A user choice, as distinct from restoring the mode after a rewind or
     * telling a reopened conversation what happened while it was closed. */
    modeChosen(from: PermissionMode, to: PermissionMode) {
        if (from === to) return;
        if (this.conversationStarted) this.noteModeChange(from, to);
        else this.dropStateNote("mode");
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
        for (const b of this.backendsUsed) if (b !== running) b.setIdleMode?.();
        // Each in the mode it works out under the new one: a read-only one stays read-only, one whose definition sets a mode keeps it (childMode).
        for (const c of this.children) if (isAgentBackend(c.client)) c.client.setMode(c.o.mode.get());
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

    private nativeSearch(settings: Settings) {
        if (this.o.isSubagent && !this.o.inheritNativeSearch) return false;
        return Boolean(this.o.helpers?.webSearch) && searchMode(settings, this.client) === "native" && this.o.checker.allowsNativeSearch(this.o.mode.get());
    }

    private toolSchemas() {
        return this.tools.map(toSchema);
    }

    /** Fast mode as chosen for this session (a sub-agent's is the speed its parent runs at). */
    private fastModeChoice(): boolean | undefined {
        return this.o.parentFastMode ? this.o.parentFastMode() : (this.session.fastMode ?? this.o.settings().fastMode);
    }

    /** The speed this agent runs at: as chosen, where its model has fast mode. */
    private fastMode(): boolean {
        return Boolean(this.fastModeChoice() && this.model.supportsFastMode);
    }

    /** The conversation with its images as this model may be sent them (src/providers/images.ts). */
    private sendable(messages: Message[]): Promise<Message[]> {
        const model = modelRef(this.model);
        const refusing = this.refusing?.model === model ? this.refusing.messages : undefined;
        const def = getProvider(this.model.provider);
        return imagesFor(messages, { readsImages: this.model.supportsImages !== false, types: imageTypesOf(def), maxBase64: def?.imageBase64PerRequest, refused: (m) => Boolean(refusing?.has(m) || (m.role === "user" && m.meta?.imagesRefused?.includes(model))) });
    }

    private request(messages: Message[], signal: AbortSignal, extra: Partial<ChatRequest> = {}): ChatRequest {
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
            webSearch: this.nativeSearch(s),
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
        this.signedOutUnasked = undefined;
        this.askedSignIns.clear();
        // Interrupting a turn stops the delegated tasks it waits on. Those in the background (started on this
        // turn or an earlier one) run on: only an explicit stop ends them (#228, stopBackground).
        const onAbort = () => this.cancelTasks();
        opts.signal.addEventListener("abort", onAbort, { once: true });
        this.hookStop = undefined;
        this.lastEnd = undefined;
        this.turnError = undefined;
        this.backendSaid = undefined;
        this.autoCompactBlocked = false;
        // A turn is work: the session goes up the sidebar (Session.worked), wherever it runs (the app, the terminal, cavvy run).
        if (!this.o.isSubagent) this.session.worked(Date.now(), true);
        try {
            if (!this.o.isSubagent) {
                // SessionStart hooks still running (a first prompt sent at once): their context and watch paths come first.
                if (this.session.hooksStarting) await Promise.race([this.session.hooksStarting, new Promise((r) => opts.signal.addEventListener("abort", r, { once: true }))]);
                this.watchFiles();
                // Taken once: later turns leave the watch list as hooks have changed it since.
                const paths = this.session.hookWatchPaths;
                this.session.hookWatchPaths = undefined;
                if (paths) this.watchFiles()?.setDynamic(paths);
            }
            const reason = (this.lastEnd = await this.runInner(content, opts));
            if (reason === "error" && !this.o.isSubagent) {
                const message = this.turnError ?? "The turn ended on an error";
                void this.hooks("StopFailure", { error: errorType(message), error_details: message, last_assistant_message: this.lastAssistantText() });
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
            this.delegations?.messagesRead();
            this.placeAsked();
            if (!this.o.isSubagent) {
                this.session.worked(Date.now(), true);
                this.state.computer?.letGo();
            }
        }
    }

    private async runInner(content: UserContent[], opts: RunOptions): Promise<TurnEndReason> {
        const { signal } = opts;
        const settings = this.hookSettings();
        const promptText = promptTextOf(content);
        const { id: checkpoint, taken } = this.startCheckpoint(opts.display ?? promptText);
        const held = taken && this.startsAhead(settings, opts) ? taken : undefined;
        if (!held) await taken;
        if (this.cutOff) return "aborted";

        // A wake isn't something the user typed. One whose hooks went when it was queued to steer: what they added.
        if (opts.admitted) {
            if (opts.admitted.context) this.addReminder(opts.admitted.context);
        } else if (opts.kind !== "wake") {
            const h = await this.promptHooks(promptText, signal);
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
        for (const c of this.o.isSubagent || adopting ? [] : this.session.hookContext.splice(0)) this.addReminder(c);

        // Its images fitted to what providers take, before they're stored (and resent every turn). Claude Code and Codex take them as they came.
        const parts: UserContent[] = [...(isAgentBackend(this.client) ? content : await fitContent(content))];
        // A /goal to Claude Code or Codex is their own command, sent as typed: Cavvy's notes wait for the next prompt.
        const goalCommand = isAgentBackend(this.client) && GOAL_COMMAND.test(promptText);
        const keepNotes = goalCommand || adopting;
        // Reports of delegated tasks the agent hasn't been given go with this prompt.
        if (!keepNotes) {
            this.deliverTasks(false);
            this.deliverHeld();
        }
        // Background tasks that stopped when Cavvy quit (the session was open with them running): said once, with
        // a prompt that takes the reminders now (it's stored just below). Taking them writes them stopped in the
        // log, so not for a /goal, which leaves its reminders for the next prompt (kept in memory only).
        const lost = this.o.isSubagent || keepNotes ? [] : (this.state.background?.takeLost() ?? []);
        // With the kill switch off (liveSessions), only written stopped, as before: the agent isn't told.
        if (lost.length && this.liveSessions) this.addReminder(lostNote(lost));
        // An agent CLI starts in its own Plan mode. For a model using
        // Cavvy's tools, explain it once with the first prompt. The user
        // may have picked the mode before choosing this provider.
        if (!this.o.isSubagent && !this.session.messageCount && !isAgentBackend(this.client) && this.o.mode.get() === "plan") this.noteModeNow();
        for (const r of keepNotes ? [] : this.pendingReminders.splice(0)) parts.push(reminder(r.text));
        // Codex's edits are checked too: what came after their wait goes with this prompt (after a /goal, with the next).
        const late = keepNotes ? undefined : this.lateDiagnostics();
        if (late) parts.push(late);
        // A CLI's own turn that this model can't take over: nothing answers its row, which isn't a turn cut off (`ended`).
        const unadopted = opts.adopt && !(isAgentBackend(this.client) && this.client.adoptsTurns && opts.adopt.provider === this.model.provider) ? opts.adopt : undefined;
        const prompt = this.session.push({ role: "user", content: parts, meta: { kind: opts.kind ?? "prompt", display: opts.display, checkpoint, ...(opts.cliCommand ? { cliCommand: true as const } : {}), ...(opts.from ? { from: opts.from } : {}), ...(opts.kind === "wake" && opts.adopt ? { background: true as const } : {}), ...(unadopted ? { ended: true as const } : {}) } });
        this.session.reportsStored();
        this.prompted = true;
        if (unadopted) return this.cannotAdopt(unadopted);

        // Claude Code, Codex: the backend runs the whole turn with its own tools (the prompt as stored: redacted).
        if (isAgentBackend(this.client)) {
            try {
                return await this.runBackend(this.client, prompt.content, signal, opts.kind === "wake", opts.adopt, held);
            } finally {
                // Ended with the snapshot still being taken (its CLI couldn't start): a hook on that can write in the folder. A stop waits for nothing.
                if (!signal.aborted) await held?.catch(() => {});
            }
        }

        let turns = 0;
        let maxTokenStrikes = 0;
        let maxTokenContinuations = 0;
        let pauses = 0;
        let stopHookRounds = 0;
        let imagesRejected = false;
        this.refusing = undefined;
        /** Compactions since the model last answered: the first keeps a message waiting for that answer out of the summary; after two, this turn stops compacting. */
        let compactions = 0;
        /** A compaction didn't shrink the history: compacting again won't help until the model has added to it. */
        let unshrinkable = false;
        /** Compacts in this turn: true when that shrank the history, or kept a message the next one can fold in. */
        const compactInTurn = async (): Promise<boolean> => {
            // The history alone, estimated the same way on both sides: the system prompt and tools don't change.
            const before = estimateTokens(this.session.messages);
            if (!(await this.compact({ auto: true, signal, continuing: true, keepLast: compactions === 0 }))) return false;
            compactions++;
            if (estimateTokens(this.session.messages) < before) return true;
            // A message kept after the summary may be what's too big.
            const last = this.session.lastMessage;
            if (last?.role === "user" && last.meta?.kind !== "summary") return true;
            unshrinkable = true;
            return false;
        };
        /** The model has said or done something this turn. */
        let answered = false;
        const maxTurns = this.o.maxTurns ?? Infinity;

        while (true) {
            if (signal.aborted) return this.interrupted(false);
            if (++turns > maxTurns) {
                this.endNotice("warn", `Stopped after ${maxTurns} model turn${maxTurns === 1 ? "" : "s"} (max turns).`);
                this.emit({ type: "turn_end", reason: "max_turns" });
                return "max_turns";
            }

            // A PreCompact hook that refused once this turn isn't asked again on every request.
            if (!this.autoCompactBlocked && !unshrinkable && !compactions && this.shouldAutoCompact()) {
                try {
                    await compactInTurn();
                } catch (e) {
                    // Stopped while compacting: an interrupt like any other, not an unexpected error.
                    if (isAbort(e, signal)) return this.interrupted(false);
                    this.emit({ type: "notice", level: "warn", message: `Auto-compact failed: ${(e as Error).message}` });
                }
            }

            let msg: AssistantMessage;
            try {
                msg = await this.callModel(signal);
            } catch (e) {
                if (isAbort(e, signal)) return this.interrupted(false);
                // As often as the model answers in between, and once more straight after a compaction (which folds in
                // the message the first kept); never again after one that didn't shrink the history.
                if (isContextOverflow(e) && !unshrinkable && compactions < 2) {
                    this.emit({ type: "notice", level: "warn", message: "The conversation exceeded the model's context window; compacting and retrying." });
                    try {
                        if (await compactInTurn()) continue;
                    } catch (ce) {
                        if (isAbort(ce, signal)) return this.interrupted(false);
                    }
                }
                // Refused for its images: once, they're left out and it's sent again. Answered, they stay out for this model (every later turn would be refused too).
                const model = modelRef(this.model);
                const carrying = isImageRejection(e) && !imagesRejected ? this.session.messages.filter((m) => hasImages(m) && !(m.role === "user" && m.meta?.imagesRefused?.includes(model))) : [];
                if (carrying.length) {
                    imagesRejected = true;
                    this.refusing = { model, messages: new Set(carrying) };
                    this.emit({ type: "notice", level: "warn", message: `The provider refused the conversation's images (${redact((e as Error).message)}); sending it again without them.` });
                    continue;
                }
                this.refusing = undefined;
                this.endNotice("error", redact((e as Error).message || String(e)));
                this.emit({ type: "turn_end", reason: "error" });
                return "error";
            }

            // A provider that returns (rather than throws) after an abort hands
            // back a cut-off response; drop it like any other partial response.
            if (signal.aborted) return this.interrupted(false);
            if (msg.stopReason !== "context_window_exceeded") {
                compactions = 0;
                unshrinkable = false;
            }

            // Answered without the images it refused: they stay out for this model.
            if (this.refusing) {
                this.session.refuseImages([...this.refusing.messages], this.refusing.model);
                this.refusing = undefined;
            }

            // From here on, the redacted copy: it's what gets shown and what tools run with.
            msg = this.session.push(msg);
            this.emit({ type: "assistant", message: msg, answer: assistantText(this.session.messages) });
            if (msg.usage) {
                this.recordUsage(msg.usage);
                this.noteCache(msg.usage, this.sentAt);
            }

            const calls = toolCallsOf(msg);
            if (calls.length || textOf(msg).trim()) answered = true;

            if (msg.stopReason === "context_window_exceeded") {
                // A context-limited tool call may be incomplete. Close it without running it,
                // so both the compaction request and a later user turn have a valid transcript.
                if (calls.length) this.session.push({
                    role: "user",
                    content: calls.map((c) => ({ type: "tool_result", toolCallId: c.id, toolName: c.name, content: "The model reached its context window, so this possibly incomplete tool call was not run.", isError: true })),
                    meta: { kind: "tool_results" },
                });
                if (!unshrinkable && compactions < 2) {
                    this.emit({ type: "notice", level: "warn", message: "The conversation reached the model's context window; compacting and retrying." });
                    try {
                        if (await compactInTurn()) continue;
                    } catch (e) {
                        if (isAbort(e, signal)) return this.interrupted(false);
                    }
                }
                this.endNotice("error", "The model reached its context window. Compact the conversation or start a new session to continue.");
                this.emit({ type: "turn_end", reason: "error" });
                return "error";
            }

            if (msg.stopReason === "pause_turn" && !calls.length && pauses++ < 5) continue;

            if (calls.length && (msg.stopReason === "max_tokens" || msg.stopReason === "refusal")) {
                // Inputs may be truncated (max_tokens) or the turn was declined: never run them.
                const why =
                    msg.stopReason === "max_tokens"
                        ? "Your response hit the output token limit, so this tool call may be incomplete and was not run. Retry it in smaller pieces (for large files, write a skeleton first and add the rest with Edit)."
                        : "This tool call was not run because the response was declined.";
                this.session.push({
                    role: "user",
                    content: calls.map((c) => ({ type: "tool_result", toolCallId: c.id, toolName: c.name, content: why, isError: true })),
                    meta: { kind: "tool_results" },
                });
                if (msg.stopReason === "refusal") {
                    this.endNotice("warn", "The model declined to continue this request.");
                    this.emit({ type: "turn_end", reason: "done" });
                    return "done";
                }
                if (++maxTokenStrikes >= 3) {
                    this.endNotice("error", "The model kept hitting the output token limit. Try raising maxOutputTokens or asking for smaller steps.");
                    this.emit({ type: "turn_end", reason: "error" });
                    return "error";
                }
                this.emit({ type: "notice", level: "warn", message: "Response hit the output token limit; asking the model to retry in smaller steps." });
                continue;
            }

            if (!calls.length) {
                if (msg.stopReason === "max_tokens" && maxTokenContinuations < 3) {
                    maxTokenContinuations++;
                    // Keep the partial response intact, including provider reasoning state.
                    // A user reminder permits continuation without an assistant prefill.
                    this.session.push({
                        role: "user",
                        content: [reminder("Your response hit the output token limit. Continue from where you stopped without repeating what you already wrote. If you have not answered yet, continue with your answer.")],
                        meta: { kind: "continuation" },
                    });
                    continue;
                }
                if (msg.stopReason === "max_tokens") this.endNotice("warn", "Response was cut off at the output token limit.");
                else if (msg.stopReason === "refusal") this.endNotice("warn", "The model declined this request.");
                // Nothing at all came back this turn: say so rather than end it blank.
                else if (!answered && !textOf(msg).trim()) this.endNotice("warn", `${this.model.name ?? this.model.id} sent back an empty response${msg.stopReason === "end_turn" ? "" : ` (stop reason: ${msg.stopReason})`}. Try again, or another model.`);

                // Messages typed while the model was answering: deliver them now.
                this.delegations?.messagesRead();
                const steer = await this.drainSteering(signal);
                const queued = steer.texts;
                // Stopped while their hooks ran: they stay queued.
                if (signal.aborted && !queued.length) return this.interrupted(false);
                if (queued.length) {
                    await this.checkpoint(joinSteered(queued, "\n"), false, (checkpoint) => {
                        this.session.push({ role: "user", content: [{ type: "text", text: joinSteered(queued, "\n\n") }, ...steer.attachments, ...steer.context.map(reminder)], meta: { kind: "prompt", display: joinSteered(queued, "\n"), checkpoint } });
                    });
                    if (this.cutOff) return "aborted";
                    continue;
                }
                // Events (a watched PR, a monitor) that came in during the last request: answer them in this turn.
                const woke = this.takeWakes(true);
                if (woke) {
                    this.session.push({ role: "user", content: [reminder(woke.text)], meta: { kind: "reminder", ...(woke.peers ? { peers: woke.peers } : {}) } });
                    this.session.reportsStored();
                    continue;
                }

                const stopEvent = this.o.isSubagent ? "SubagentStop" : "Stop";
                if (settings.hooks?.[stopEvent]?.length && stopHookRounds < 3) {
                    const sub = this.o.subagent;
                    const last = this.lastAssistantText();
                    const h = await this.hooks(stopEvent, { ...(sub ? { description: sub.description } : {}), stop_hook_active: stopHookRounds > 0, last_assistant_message: last, last_message: last }, signal);
                    if (this.hookStop) return this.stoppedByHook();
                    if (h?.blocked) {
                        stopHookRounds++;
                        this.session.push({ role: "user", content: [reminder(`A ${stopEvent} hook asked you to keep going:\n${h.blocked}`)], meta: { kind: "reminder" } });
                        continue;
                    }
                }
                this.noteRunningTasks();
                this.emit({ type: "turn_end", reason: "done" });
                return "done";
            }

            maxTokenStrikes = 0;
            const { results, denied } = await this.executeTools(calls, signal);
            let batchBlocked: string | undefined;
            if (!signal.aborted && settings.hooks?.PostToolBatch?.length) {
                const tool_calls = calls.map((c) => {
                    const r = results.find((x) => x.toolCallId === c.id);
                    return { tool_name: c.name, tool_input: c.input, tool_use_id: c.id, tool_response: r ? { content: r.content.slice(0, 20_000), is_error: Boolean(r.isError) } : undefined };
                });
                const h = await this.hooks("PostToolBatch", { tool_calls }, signal);
                if (h?.additionalContext) this.toolHookContext.push(`Context from a PostToolBatch hook:\n${h.additionalContext}`);
                batchBlocked = h?.blocked;
            }
            const extra: UserContent[] = [...this.toolHookContext.splice(0).map(reminder), ...this.takeTaskResults()];
            const late = this.lateDiagnostics();
            if (late) extra.push(late);
            let recorded = false;
            /** Messages from other sessions that joined with these results: kept with them, so the transcript shows them again. */
            let joined: PeerNote[] | undefined;
            const record = (checkpoint?: number) => {
                this.session.push({ role: "user", content: [...results, ...extra], meta: { kind: "tool_results", ...(checkpoint !== undefined ? { checkpoint } : {}), ...(joined ? { peers: joined } : {}) } });
                this.session.reportsStored();
                recorded = true;
            };
            if (!signal.aborted) {
                // Not into a round that ends the turn (the user denied a call, a hook stopped it or blocked the batch): the wake
                // would go unanswered, shown as taken. It waits for the next turn instead. Taken before the steer: its line
                // goes with these results, in the turn before the steer's (where a reopened session puts it).
                const woke = denied || this.hookStop || batchBlocked ? undefined : this.takeWakes(true);
                this.delegations?.messagesRead();
                const steer = await this.drainSteering(signal);
                const queued = steer.texts;
                if (queued.length) extra.push({ type: "text", text: `${STEERING}${joinSteered(queued, "\n\n")}` }, ...steer.attachments, ...steer.context.map(reminder));
                if (woke) {
                    extra.push(reminder(woke.text));
                    joined = woke.peers;
                }
                // Steering's checkpoint records the results: everything to go with them is in by then.
                if (queued.length) await this.checkpoint(joinSteered(queued, "\n"), true, record);
            }
            if (this.cutOff) return "aborted";
            // Steering saved the completed results before its capture: an interrupt is a new message.
            if (signal.aborted && recorded) return this.interrupted(false);
            if (signal.aborted) extra.push({ type: "text", text: TOOL_INTERRUPT });
            if (!recorded) record();
            if (signal.aborted) {
                this.emit({ type: "turn_end", reason: "aborted" });
                return "aborted";
            }
            if (this.hookStop) return this.stoppedByHook();
            if (batchBlocked) {
                this.endNotice("warn", `Stopped by a PostToolBatch hook: ${batchBlocked}`);
                this.emit({ type: "turn_end", reason: "blocked" });
                return "blocked";
            }
            if (denied) {
                this.emit({ type: "turn_end", reason: "denied" });
                return "denied";
            }
        }
    }

    /** A hook said continue: false: the turn ends here, with its reason. */
    private stoppedByHook(): TurnEndReason {
        this.endNotice("warn", `Stopped by a hook: ${this.hookStop}`);
        this.hookStop = undefined;
        this.emit({ type: "turn_end", reason: "blocked" });
        return "blocked";
    }

    /** What the model said last, for Stop and StopFailure hooks. */
    private lastAssistantText(): string {
        const last = assistantText(this.session.messages);
        // Nothing since the user's last message: what a backend said before it isn't an answer to it.
        return last && (this.backendSaid ?? last);
    }

    /**
     * Wakes that may join the running turn, as one reminder. Events are noted in the transcript; a message from another
     * session is shown there whole, from whom (peer_message), and kept with what's stored (meta.peers, joinedPeers).
     */
    /** `save`: its line is kept with the session's notices, for a reopened session to show where it joined. */
    private takeWakes(save: boolean): { text: string; wakes: Wake[]; peers?: PeerNote[] } | undefined {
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

    /** A new file checkpoint for a user prompt; a sub-agent's edits belong to its parent's. */
    /**
     * The UserPromptSubmit hooks, for a prompt the user sent: whether one blocked it (the user is told), or
     * the context they add, as a note for the model.
     */
    /** `blocked`: the hook's reason. */
    private async promptHooks(promptText: string, signal: AbortSignal): Promise<{ blocked?: string; context?: string }> {
        if (this.o.isSubagent || !this.hookSettings().hooks?.UserPromptSubmit?.length) return {};
        const h = await this.hooks("UserPromptSubmit", { prompt: promptText }, signal);
        const blocked = h?.blocked ?? h?.stop;
        if (blocked) {
            this.hookStop = undefined;
            this.emit({ type: "notice", level: "warn", message: `Prompt blocked by hook: ${blocked}` });
            return { blocked };
        }
        return h?.additionalContext ? { context: `Context from a UserPromptSubmit hook:\n${h.additionalContext}` } : {};
    }

    /**
     * Messages the user sent to steer the running turn (AgentHost.drainQueued), each through its
     * UserPromptSubmit hooks as a prompt sent on its own is (runInner): one a hook blocks doesn't join the
     * turn, and what they add goes with them. `live`: whether the backend can still take them.
     */
    private async drainSteering(signal: AbortSignal, record?: () => void, live?: () => boolean, defer = false, id?: number): Promise<{ texts: string[]; context: string[]; attachments: AttachedPart[]; transaction?: SteerTransaction }> {
        const hooked = !this.o.isSubagent && Boolean(this.hookSettings().hooks?.UserPromptSubmit?.length);
        const stopped = () => this.cutOff || signal.aborted || live?.() === false;
        const admit = async (text: string, attachments?: readonly AttachedPart[]): Promise<Admitted> => {
            // As a prompt's (runInner): its words, then what it pasted.
            const h = await this.promptHooks(promptTextOf([{ type: "text", text }, ...(attachments ?? [])]), signal);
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
            const h = lost.length ? undefined : await this.promptHooks(d, signal);
            if (!h || stopped()) lost.push(d);
            else if (!h.blocked) {
                texts.push(d);
                if (h.context) context.push(h.context);
            }
        }
        if (lost.length) this.emit({ type: "notice", level: "warn", message: `Not sent (stopped while its UserPromptSubmit hooks ran): ${lost.join("\n\n")}` });
        if (!defer && texts.length && !this.o.isSubagent) this.o.host.tookMessage?.();
        return { texts, context, attachments, ...(transaction ? { transaction } : {}) };
    }

    /** The folder's first snapshot taken now, ahead of the first prompt, which would wait for it (TurnSnapshots.warm). */
    warmSnapshots() {
        if (!this.o.isSubagent && this.o.trusted?.()) void this.turnSnapshots?.warm()?.catch(() => undefined);
    }

    /**
     * The agent CLI started now for a first prompt that's being typed (AgentBackend.startAhead), where it may start ahead
     * of one at all (startsAhead). Nothing goes to the model, and no turn runs: what it would ask then has no one to answer.
     */
    async startAhead(): Promise<void> {
        const backend = this.client;
        if (this.o.isSubagent || this.disposed || this.running || this.session.messageCount || !isAgentBackend(backend) || !backend.startAhead) return;
        if (!this.startsAhead(this.hookSettings(), { signal: this.lifetime.signal })) return;
        await loadAgentSecrets(this.model.provider);
        if (this.disposed || this.running) return;
        this.backendsUsed.add(backend);
        const host: SessionHost = {
            ...this.backendHooks(() => this.lifetime.signal),
            mode: () => this.o.mode.get(),
            fastMode: () => this.fastMode(),
            effort: () => effortFor(this.model, this.o.settings().effort),
            permission: async () => ({ allow: false, message: "Nothing has been asked yet.", stop: false }),
            askQuestions: async () => undefined,
            canAsk: () => false,
            approvePlan: async () => ({ approved: false }),
            setMode: () => {},
            usage: () => {},
            sessionId: () => {},
            // What it says as it starts (a version too old for something), it says once.
            emitSession: (e) => this.sessionEvent(e, this.session.accountId(this.model.provider), this.model.provider),
        };
        const sink: TurnSink = { emit: () => {}, drainQueued: () => [] };
        await backend.startAhead({ ...this.backendTurn(this.lifetime.signal, host, sink), prompt: "", images: [] });
    }

    private async checkpoint(prompt: string, snapshotOnly = false, record?: (checkpoint: number | undefined) => void): Promise<number | undefined> {
        const { id, taken } = this.startCheckpoint(prompt, snapshotOnly, record);
        await taken;
        return id;
    }

    /**
     * Whether an agent CLI's process starts while the folder's snapshot is taken, and is sent the prompt only then: on a
     * live process, with no hook that could write in the folder meanwhile (the prompt's, or one the CLI starts with).
     */
    private startsAhead(settings: Settings, opts: RunOptions): boolean {
        if (!isAgentBackend(this.client) || opts.adopt || !this.liveSessions || !this.o.host.wake) return false;
        const all = this.o.settings().hooks;
        if (settings.hooks?.UserPromptSubmit?.length || all?.SessionStart?.length || all?.InstructionsLoaded?.length) return false;
        return Boolean(this.client.holdsPrompt?.(this.state.cwd, this.session.accountId(this.model.provider)));
    }

    /** `taken`: once the folder's snapshot is in, for a prompt that waits for it alongside something else. */
    private startCheckpoint(prompt: string, snapshotOnly = false, record?: (checkpoint: number | undefined) => void): { id: number | undefined; taken?: Promise<void> } {
        // Steering inside tool results isn't a /rewind target: keep its edit copies with the original prompt.
        const history = this.o.isSubagent ? undefined : this.state.fileHistory;
        const id = snapshotOnly ? history?.nextId() : history?.begin();
        // Once drained, queued text must be on disk before a capture can yield to session shutdown.
        record?.(id);
        const taken = id !== undefined && this.o.trusted?.() ? this.turnSnapshots?.begin(id, redact(prompt)) : undefined;
        // Its failure is whoever waits for it's: a turn stopped before that has no one waiting.
        taken?.catch(() => {});
        return { id, taken };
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
        this.contextTokens = 0;
        this.lastUsageTotal = 0;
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

    private interrupted(_duringTools: boolean): TurnEndReason {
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
        this.placeAsked(true);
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
    private endNotice(level: "warn" | "error", message: string, data?: NoticeData) {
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

    private emit(e: AgentEvent) {
        this.noteReach(e);
        try {
            this.o.host.emit(e);
        } catch {
            // UI errors must not break the loop
        }
    }

    /** The folder the agent CLI's last turn here ran in (BackendTurn.cwd). */
    private cliFolder?: string;

    /**
     * The folder the agent CLI's latest turn started in: its commands run there until its next turn, wherever Cavvy's
     * EnterWorktree has moved the session meanwhile (a sub-agent it left running too), so what it asks about is checked there.
     */
    private runningIn?: string;

    /** Where the agent works now, as it last said (AgentEvent cwd): an agent CLI's can differ from the folder it started in. */
    private workingAt?: string;

    /** Where each of its sub-agents works (by its call's id), as it last said or was started in: its commands run there. */
    private subCwd = new Map<string, string>();

    /**
     * Where the open turn reaches, for its snapshot to tell the worktrees it worked in from ones that only changed
     * meanwhile (TurnSnapshots.reach): the folder the agent works in, and what its tool calls name (a relative path
     * from that folder), its sub-agents' too.
     */
    private noteReach(e: AgentEvent) {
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
            let at = this.subCwd.get(id) ?? this.workingAt ?? this.state.cwd;
            while (inner.type === "subagent") {
                id = inner.parentId;
                inner = inner.event;
                at = this.subCwd.get(id) ?? at;
            }
            if (inner.type === "cwd") this.subCwd.set(id, inner.cwd);
            else if (inner.type === "tool_start" && !readsOnly(inner) && !SPAWNS_AGENT.has(inner.call.name) && !MOVES.has(inner.call.name)) reachFrom(snapshots, inner, at);
        }
    }

    // -----------------------------------------------------------------------
    // Hooks (src/agent/hooks.ts)

    /**
     * Run this agent's hooks for an event, with the input fields every event
     * has. Problems and systemMessages show as notices. A sub-agent's hooks
     * get its parent's session id, and its own as agent_id.
     */
    async hooks(event: HookEvent, payload: Record<string, unknown>, signal?: AbortSignal): Promise<HookOutcome | undefined> {
        const settings = this.o.settings();
        if (!settings.hooks?.[event]?.length) return undefined;
        const sub = this.o.subagent;
        const common: Record<string, unknown> = { session_id: sub?.parentSessionId ?? this.session.meta.id, permission_mode: this.o.mode.get(), ...(sub ? { agent_id: this.session.meta.id, agent_type: sub.type } : {}) };
        const effort = effortFor(this.model, settings.effort);
        if (effort) common.effort = { level: effort };
        const h = await runHooks(settings, event, { ...common, ...payload }, this.state.cwd, this.hookServices(signal)).catch((e): HookOutcome => ({ errors: [`${event} hook failed: ${(e as Error).message}`], messages: [] }));
        for (const message of h.errors) this.emit({ type: "notice", level: "warn", message });
        // A hook's systemMessage is for you to read, not a problem.
        for (const message of h.messages) this.emit({ type: "notice", level: "info", message });
        if (h.stop && this.running) this.hookStop ??= h.stop;
        if (h.watchPaths) this.watchFiles()?.setDynamic(h.watchPaths);
        return h;
    }

    /** What prompt and mcp_tool hooks run on: the small model, and this agent's MCP tools. */
    private hookServices(signal?: AbortSignal): HookServices {
        const helpers = this.o.helpers;
        return {
            signal,
            complete: helpers?.complete
                ? async (system, prompt, sig, model) => {
                      const r = model ? await helpers.resolveModel?.(model) : undefined;
                      if (model && !r) throw new Error(`${model} isn't set up here`);
                      if (!r) return helpers.complete!(system, prompt, sig);
                      const res = await oneOff(r, system, prompt, {
                          session: this.session, signal: sig, maxTokens: 1024,
                          onUsage: (usage, cost) => this.emit({ type: "usage", usage, cost, contextTokens: this.contextTokens }),
                      });
                      return textOf(res);
                  }
                : undefined,
            callTool: async (server, name, input, sig) => {
                const tool = this.tools.find((t) => t.category === "mcp" && t.name === toolNameFor(server, name));
                if (!tool) throw new Error(`no tool ${name} on a connected MCP server "${server}"`);
                const r = await tool.run(input, this.toolContext("", sig));
                return { text: r.content, isError: Boolean(r.isError) };
            },
            onAsync: (o) => {
                for (const message of o.errors) this.emit({ type: "notice", level: "warn", message });
                for (const message of o.messages) this.emit({ type: "notice", level: "info", message });
                if (o.additionalContext) this.addReminder(`Context from a background hook:\n${o.additionalContext}`);
            },
        };
    }

    /** The FileChanged watcher, once there are FileChanged hooks or paths to watch. Main agent only. */
    private watchFiles(): FileWatchHooks | undefined {
        if (this.o.isSubagent || this.disposed) return undefined;
        const list = this.o.settings().hooks?.FileChanged ?? [];
        if (!this.fileWatch && !list.length) return undefined;
        this.fileWatch ??= new FileWatchHooks(this.state.projectRoot, (path, event) => void this.fileChanged(path, event));
        this.fileWatch.setConfigured(list.map((h) => h.matcher));
        return this.fileWatch;
    }

    private async fileChanged(path: string, event: FileEvent) {
        await this.hooks("FileChanged", { file_path: path, event });
    }

    /** The session's working directory moved (Bash cd, or the user's own shell command). */
    async cwdChanged(from: string) {
        if (from === this.state.cwd) return;
        this.emit({ type: "cwd", cwd: this.state.cwd });
        await this.hooks("CwdChanged", { old_cwd: from, new_cwd: this.state.cwd });
    }

    private recordUsage(usage: Usage) {
        const cost = costOf(usage, this.model);
        this.session.recordUsage(modelRef(this.model), usage, cost.usd, cost.unknown);
        this.contextTokens = promptTokens(usage) + usage.outputTokens;
        this.lastUsageTotal = this.session.messageCount;
        this.emit({ type: "usage", usage, cost, contextTokens: this.contextTokens });
    }

    /**
     * What a response says of the prompt cache: the history it sent is cached
     * from `at` for the provider's TTL (Anthropic's default five minutes, or
     * the hour Claude Code asks for on a subscription).
     */
    private noteCache(usage: Usage, at: number) {
        const ttlMs = cacheTtl(usage, getProvider(this.model.provider)?.kind === "anthropic", this.cache?.ttlMs);
        this.cache = ttlMs ? { at, ttlMs } : undefined;
    }

    /**
     * When this conversation, left idle, should compact (src/agent/idle-compact.ts),
     * or null: a sub-agent, a turn that didn't finish, delegated tasks still
     * running (their results go with the next message), a context too small or
     * a cache too short-lived for it to pay.
     */
    idleCompactPlan(now = Date.now()): IdleCompactPlan | null {
        if (this.o.isSubagent || this.running || this.lastEnd !== "done") return null;
        if (this.delegations?.running().length) return null;
        if (this.idleTried) return null;
        if (isAgentBackend(this.client) && agentCli(this.model.provider)?.caps.compact !== "native") return null;
        return idleCompactPlan({ settings: this.o.settings(), cache: this.cache, contextTokens: this.contextTokens, now });
    }

    /** Estimated tokens in the next request. */
    estimatedContext(): number {
        const since = this.session.messagesSince(this.lastUsageTotal);
        if (!this.contextTokens) return estimateTokens(withContext(this.o.context?.(), this.session.messages)) + Math.ceil(this.systemPrompt().length / 3.5) + this.tools.length * 300;
        return this.contextTokens + estimateTokens(since);
    }

    private shouldAutoCompact(): boolean {
        const s = this.o.settings();
        if (s.autoCompact === false) return false;
        // Keep a cut-off answer verbatim until it finishes; real overflows still compact reactively.
        const last = this.session.lastMessage;
        if (last?.role === "user" && last.meta?.kind === "continuation") return false;
        // Agent backends manage their own context.
        if (isAgentBackend(this.client)) return false;
        const window = this.model.contextWindow;
        if (!window) return false;
        return this.session.messageCount > 4 && this.estimatedContext() > cavvyCompactAt(window, this.model.maxOutput, s.autoCompactThreshold);
    }

    /** Room for the answer below the window (compact-at.ts). */
    private outputReserve(window: number): number {
        return outputReserve(window, this.model.maxOutput);
    }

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
        const reserve = this.outputReserve(window);
        if (most <= reserve || reserve === Math.min(this.model.maxOutput ?? 32_000, 32_000)) return asked;
        return Math.min(most, Math.max(reserve, window - Math.ceil(this.estimatedContext() * 1.2)));
    }

    // -----------------------------------------------------------------------
    // Model calls with retries

    private callModel(signal: AbortSignal, extra: Partial<ChatRequest> = {}, messages?: Message[]): Promise<AssistantMessage> {
        return this.withRetries(signal, async () => {
            const last = (messages ?? this.session.messages).at(-1);
            this.emit({ type: "request_start", ...(last?.role === "user" && last.meta?.kind === "continuation" ? { continuation: true } : {}) });
            const sendable = await this.sendable(messages ?? withContext(this.o.context?.(), this.session.messages));
            // After any retries: the cache dates from the request that was answered.
            this.sentAt = Date.now();
            this.idleTried = false;
            return this.client.stream(this.request(sendable, signal, { maxTokens: this.turnMaxTokens(), ...extra }), (e: StreamEvent) => this.forward(e));
        });
    }

    /** A request (a turn's, a compaction's), sent again after a transient error: with backoff, or when the provider says to. */
    private async withRetries(signal: AbortSignal, send: () => Promise<AssistantMessage>): Promise<AssistantMessage> {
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
    // Compaction

    /**
     * Summarize the history and replace it. Returns false if there was nothing to do.
     * `keepLast`: a user message still waiting for its answer (a turn's prompt, with its
     * attachments) isn't summarized: it stays after the summary as it is.
     */
    compact(opts: { auto: boolean; signal: AbortSignal; instructions?: string; continuing?: boolean; idle?: boolean; keepLast?: boolean }): Promise<boolean> {
        // It replaces the history it started from: what's asked meanwhile is written after it.
        return this.holdingAsked(() => this.compactNow(opts));
    }

    private async compactNow(opts: Parameters<Agent["compact"]>[0]): Promise<boolean> {
        // Until a request of the conversation's own: usage a cancelled backend compaction reports doesn't count.
        if (opts.idle) this.idleTried = true;
        this.stopUnanswered = false;
        if (isAgentBackend(this.client)) return this.compactBackend(this.client, opts);
        let history = this.session.messages;
        const last = history.at(-1);
        const kept = opts.keepLast && history.length > 2 && last?.role === "user" && last.meta?.kind !== "continuation" && !last.content.some((p) => p.type === "tool_result") ? last : undefined;
        if (kept) history = history.slice(0, -1);
        if (history.length < 2) return false;
        if (!(await this.preCompact(opts))) return false;
        this.emit({ type: "compact_start", auto: opts.auto, ...(opts.idle ? { idle: true } : {}) });
        const req = await this.sendable([...history, compactRequestMessage(opts.instructions)]);
        // Each summary request (the transcript fallback's too) is retried like a turn's, and its spend recorded.
        // An idle compaction is worth it only before the cache expires, so it gets one try.
        const send = async (r: ChatRequest) => {
            const res = await (opts.idle ? this.client.stream(r, () => {}) : this.withRetries(opts.signal, () => this.client.stream(r, () => {})));
            opts.signal.throwIfAborted();
            if (res.usage) {
                const cost = costOf(res.usage, this.model);
                this.session.recordUsage(modelRef(this.model), res.usage, cost.usd, cost.unknown);
                this.emit({ type: "usage", usage: res.usage, cost, contextTokens: this.contextTokens });
            }
            return res;
        };
        const window = this.model.contextWindow;
        // A small window keeps room for the history beside the summary.
        const maxOut = window ? Math.min(16_000, Math.floor(window / 4)) : 16_000;
        let summary = "";
        try {
            // Same system prompt and tools as the session, so the cached prefix is reused.
            // Reserve the output budget for the summary instead of manual thinking.
            const res = await send(this.request(req, opts.signal, { maxTokens: maxOut, noThinking: true }));
            summary = res.stopReason === "context_window_exceeded" ? "" : textOf(res);
        } catch (e) {
            if (isAbort(e, opts.signal)) throw e;
            // Refused for its images too: the text transcript below has none.
            if (!isContextOverflow(e) && !isImageRejection(e)) throw e;
        }
        if (!summary.trim()) {
            // Too long even to summarize, or the model only called tools:
            // summarize a condensed text transcript instead, without tools.
            // ~2.5 characters per token leaves room for code and JSON.
            const maxChars = window ? Math.max(2_000, Math.min(400_000, Math.floor((window - maxOut - 2_000) * 2.5))) : 100_000;
            const transcript = compactTranscriptText(history, maxChars);
            if (!transcript.trim()) throw new Error("Nothing in the conversation to summarize");
            const req = this.request([transcriptCompactRequest(transcript, opts.instructions)], opts.signal, {
                system: "You summarize conversations between a user and an AI coding assistant so the work can continue in a fresh context.",
                tools: [],
                maxTokens: maxOut,
                noThinking: true,
                lightweight: true,
            });
            const res = await send(req);
            if (res.stopReason === "context_window_exceeded") throw new Error("The conversation still exceeds the model's context window after condensing it");
            summary = textOf(res);
        }
        if (!summary.trim()) throw new Error("The model returned an empty summary");
        // The kept message says what comes next.
        const keep: Message[] = kept ? [summaryMessage(summary, false, this.state), kept] : [summaryMessage(summary, Boolean(opts.continuing), this.state)];
        this.session.compact(summary, keep, opts.idle, Boolean(kept));
        this.contextTokens = 0;
        this.lastUsageTotal = 0;
        this.cache = undefined;
        this.state.fileState.clear();
        this.emit({ type: "compact_end", summary, ...(opts.idle ? { idle: true } : {}), ...(kept ? { kept: true } : {}) });
        if (!this.o.isSubagent) void this.hooks("PostCompact", { trigger: opts.auto ? "auto" : "manual", compact_summary: summary }).then(() => this.compacted());
        return true;
    }

    /** PreCompact hooks: false when one blocked the compaction (it's then skipped, saying why). */
    private async preCompact(opts: { auto: boolean; signal: AbortSignal; instructions?: string }): Promise<boolean> {
        if (this.o.isSubagent) return true;
        const h = await this.hooks("PreCompact", { trigger: opts.auto ? "auto" : "manual", custom_instructions: opts.instructions ?? null }, opts.signal);
        if (!h?.blocked) return true;
        if (opts.auto) this.autoCompactBlocked = true;
        this.emit({ type: "notice", level: "warn", message: `Compaction skipped: a PreCompact hook blocked it: ${h.blocked}` });
        return false;
    }

    // -----------------------------------------------------------------------
    // Agent backends (src/backends): Claude Code and Codex run the turn

    /** Approvals as they stand for each CLI launch (a Stop-hook continuation or a resume retry starts another), never more than the turn began with. */
    private freshApprovals(base: { approvedMcpServers?: ApprovedMcpServers }): ApprovedMcpServers | undefined {
        if (!base.approvedMcpServers) return undefined;
        try {
            return this.o.approvedMcpServers?.();
        } catch {
            return undefined;
        }
    }

    /** Claude Code runs this turn with the plugins loaded itself (src/plugins/native.ts). */
    private pluginsNative(): boolean {
        return isAgentBackend(this.client) && !this.o.readOnly && loadsPluginsNatively(this.model.provider);
    }

    /** Settings for the hooks Cavvy runs: without the plugins' when Claude Code runs those. */
    private hookSettings(): Settings {
        const s = this.o.settings();
        return this.pluginsNative() ? withoutPluginHooks(s) : s;
    }

    private backendTurn(signal: AbortSignal, session: SessionHost, sink: TurnSink): Omit<BackendTurn, "prompt" | "images" | "resumeId"> {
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
            hooks: baseCli(this.model.provider) === "claude-code" ? backendOwnedHooks(this.hookSettings()) : s.hooks,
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
        if (this.model.provider !== "claude-code" || this.o.isSubagent || this.o.readOnly) return undefined;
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
        const caller = this.model.provider;
        // An ACP agent (OpenCode, Grok) gets them too, through session/new's mcpServers.
        const acp = agentCli(caller)?.protocol === "acp";
        const settings = this.o.settings();
        const delegating = settings.delegation !== false && delegationAvailable(caller, this.listings());
        const store = this.state.secrets;
        const ask = this.o.host.ui.requestSecret?.bind(this.o.host.ui);
        // Where there's someone to sign in (not a -p run).
        const signIn = this.o.host.ui.requestSignIn?.bind(this.o.host.ui);
        const scheduling = Boolean(this.state.scheduler);
        // A watch wakes the session later: only one that stays open (not -p) has somewhere to wake.
        const watching = Boolean(this.state.wakes && this.state.watchers) && !this.oneShot;
        // Claude Code has a Monitor of its own; Codex gets Cavvy's.
        const monitoring = watching && baseCli(caller) === "codex";
        // None has a browser to show Cavvy's pane: its tools go to all.
        const browsing = offered(BrowserNavigateTool, settings);
        // Nor a simulator: its tools go to all, on a Mac with Xcode.
        const simulating = offered(SimulatorControlTool, settings);
        // The apps on the user's Mac, where they turned that on.
        const computing = offered(ComputerActTool, settings);
        // Claude Code has EnterWorktree and ExitWorktree of its own; the others get Cavvy's.
        const worktrees = baseCli(caller) === "codex" || acp;
        // The user's other sessions: where the host reaches them (not a -p run's).
        const peers = !this.oneShot ? this.state.peers : undefined;
        // The user's servers: from their own machine, where there's someone to say yes to what costs money.
        const servers = !this.oneShot && Boolean(this.state.servers && this.o.host.ui.confirm);
        // Cavvy's own window: where there's one on this machine to show a theme in.
        const theming = Boolean(this.o.host.ui.showTheme);
        // Suggested tasks: where there's a card to show them on (the app's sessions; not a -p run's).
        const suggesting = !this.oneShot && canSuggest(this.state, settings);
        // What the list says of them: where the user tagged one, or this session sorts them (no other pays for the tools).
        const noting = Boolean(this.state.notes?.scope());
        if (!delegating && !(store && ask) && !signIn && !scheduling && !watching && !browsing && !simulating && !computing && !worktrees && !peers && !servers && !theming && !suggesting && !noting) return undefined;
        const tools: ServerTool[] = [];
        const instructions: string[] = [];
        /** Tools whose calls run Cavvy's checks themselves (runServed, authorizeServedTool). */
        const checksItself = new Set<string>();
        const selfChecked = (added: ServerTool[]) => (added.forEach((t) => checksItself.add(t.name)), added);
        const run: ServedRun = (tool, input, signal, callId, cli) => this.runServed(tool, input, signal, { callId, cli });
        if (delegating) {
            tools.push(
                ...orchestratorTools({
                    caller: () => this.model.provider,
                    listings: () => this.listings(),
                    projectRoot: () => this.state.projectRoot,
                    projectTrusted: () => this.projectTrusted(),
                    checkModel: (ref) => this.checkModel(ref),
                    claimCall: (args, meta) => this.claimDelegateCall(args, meta),
                    tasks: this.tasks(),
                    reportsBack: this.reportsBack,
                }),
            );
            instructions.push(orchestrationInstructions(caller, this.oneShot, this.reportsBack));
        }
        if (store && ask) {
            tools.push(...selfChecked(secretTools({ store, ask, authorize: (name, input, signal) => this.authorizeServedTool(name, secretToolTitle(name, input), input, signal), run: (o, signal) => this.runWithSecrets(o, signal) })));
            instructions.push(SECRET_INSTRUCTIONS);
        }
        if (signIn) {
            // Under the CLI's limit for one of Cavvy's tools (toolTimeoutSec below): a call still waiting then answers "still waiting", and the card stays.
            tools.push(...selfChecked(signInServerTools({ ask: signIn, waitMs: DELEGATION_LIMITS.maxWaitMs - 5 * 60_000, authorize: (name, input, signal) => this.authorizeServedTool(name, signInToolTitle(`mcp__${MCP_SERVER_NAME}__${name}`, input), input, signal) })));
            instructions.push(SIGN_IN_INSTRUCTIONS);
        }
        if (scheduling) {
            tools.push(...scheduleServerTools(() => this.state.scheduler));
            instructions.push(SCHEDULE_INSTRUCTIONS);
        }
        if (watching) {
            tools.push(...watchServerTools((signal) => this.toolContext("", signal)));
            tools.push(...selfChecked(githubServerTools(run)));
            instructions.push(WATCH_INSTRUCTIONS);
        }
        if (monitoring) {
            tools.push(...selfChecked(monitorServerTools(run, () => this.state)));
            instructions.push(MONITOR_INSTRUCTIONS);
        }
        if (browsing) {
            tools.push(...selfChecked(browserServerTools(run)));
            instructions.push(BROWSER_INSTRUCTIONS);
        }
        if (simulating) {
            tools.push(...selfChecked(simulatorServerTools(run)));
            instructions.push(SIMULATOR_INSTRUCTIONS);
        }
        if (computing) {
            tools.push(...selfChecked(computerServerTools(run)));
            instructions.push(COMPUTER_INSTRUCTIONS);
        }
        if (worktrees) {
            tools.push(...selfChecked(worktreeServerTools(run, () => this.state)));
            instructions.push(WORKTREE_INSTRUCTIONS);
        }
        if (servers) {
            tools.push(...selfChecked(serverServerTools((tool, input, signal, callId) => this.runServed(tool, input, signal, { callId }))));
            instructions.push(SERVER_INSTRUCTIONS);
        }
        // First, where it's sure to be read by an agent that keeps only the start of a server's instructions.
        else if (!this.oneShot && onServer()) instructions.unshift(SERVERS_ELSEWHERE_INSTRUCTIONS);
        if (theming) {
            tools.push(...selfChecked(themeServerTools((tool, input, signal, callId) => this.runServed(tool, input, signal, { callId }))));
            instructions.push(THEME_INSTRUCTIONS);
        }
        if (peers) {
            const drives = canDriveSessions(peers);
            tools.push(...selfChecked(sessionServerTools(run, drives)));
            instructions.push(sessionInstructions(drives));
        }
        if (suggesting) {
            tools.push(...selfChecked(suggestServerTools((tool, input, signal, callId) => this.runServed(tool, input, signal, { callId }))));
            // Claude Code lists the tool by name alone, and keeps only the start of a server's instructions, which the
            // sections above fill: it gets these in its system prompt instead (suggestNote, claude-code.ts).
            if (caller !== "claude-code") instructions.push(SUGGEST_INSTRUCTIONS);
        }
        if (noting) tools.push(...selfChecked(noteServerTools((tool, input, signal, callId) => this.runServed(tool, input, signal, { callId }))));
        this.serverTools = tools;
        this.serverInstructions = instructions.join("\n\n");
        // Codex gets them as developer instructions, and Claude Code in its appended system prompt: it keeps only about
        // the first 4,000 characters of a server's instructions (measured on 2.1.325), and none of an appended prompt is cut.
        this.registration ??= registerTools(
            () => this.serverTools,
            () => (baseCli(this.model.provider) === "codex" || baseCli(this.model.provider) === "claude-code" ? undefined : this.serverInstructions),
        );
        return {
            name: MCP_SERVER_NAME,
            // Which CLI calls, for what that one decides (runServed, runWithSecrets): its background work can go on after a switch to another.
            url: decidesItself(baseCli(caller)) ? `${this.registration.url}?cli=${this.callers.id(baseCli(caller)!, tools.map((t) => t.name).filter((name) => allowedAhead(name, this.o.checker)))}` : this.registration.url,
            authorization: this.registration.authorization,
            tools: tools.map((t) => t.name),
            inputKeys: Object.fromEntries(tools.map((t) => [t.name, inputKeysOf(t.inputSchema)])),
            checksItself: [...checksItself],
            readOnly: tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
            cliDecides: decidesItself(baseCli(caller)) ? leftToCli(tools.map((t) => t.name), this.o.checker) : [],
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
    private projectTrusted(): boolean | undefined {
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
    private get oneShot(): boolean {
        return !this.o.host.askPermission;
    }

    private tasks(): Delegations {
        return (this.delegations ??= new Delegations(
            (req, signal, doing) => this.runChild(req.callId ?? "", req, signal, doing),
            (t) => this.taskSettled(t),
            () => this.o.host.backgroundChanged?.(),
            (t) => this.taskTold(t),
        ));
    }

    /**
     * A finished task's report comes to the agent by itself: into the turn running, or in one of its own. Not where
     * nothing can start a turn (-p), nor with the kill switch off: it goes with the next prompt then.
     */
    private get reportsBack(): boolean {
        return Boolean(this.state.wakes) && !this.o.isSubagent && !this.oneShot && this.liveSessions;
    }

    private taskSettled(t: DelegatedTask) {
        if (t.delivered || this.disposed) return;
        if (this.reportsBack) {
            // Kept with the session at once, until the agent has it: whatever closes meanwhile, it isn't lost.
            const text = taskEndedNote(t, isAgentBackend(this.client));
            this.session.holdReport(t, text);
            // A call waiting on it gives its result, a moment from now: only what none gave comes by itself.
            setTimeout(() => this.reportTask(t, text), 0);
        }
        // Finished while nothing was running: its result goes with the next prompt.
        else if (!this.running) this.deliverTasks();
    }

    /** A task ended and no call has its report: the agent is woken for it. */
    private reportTask(t: DelegatedTask, text: string) {
        if (t.delivered || this.disposed) return;
        const key = reportKey(t);
        // Stopped, by the user or by the agent: no news worth a turn. It's told with the next prompt.
        if (wasStopped(t)) return;
        this.state.wakes?.push({
            source: "task",
            key,
            label: redact(endedText(delegatedInfo(t))),
            text,
            unlimited: true,
            saved: true,
            // task_status can answer while the CLI still has the report queued as a message.
            superseded: () => Boolean(t.deliveredDirectly),
            taken: (yes) => {
                t.delivered = yes;
                if (yes) return void this.session.takenReports.add(key);
                this.session.takenReports.delete(key);
                if (!this.session.heldReports.has(key)) this.session.holdReport(t, text);
            },
        });
    }

    /** The agent has a task's report (a call gave it, or it goes with a prompt): nothing else brings it. */
    private taskTold(t: DelegatedTask) {
        this.state.wakes?.drop(reportKey(t));
        // A CLI has its call's answer now; Cavvy's own turn stores it with the round's other results.
        if (isAgentBackend(this.client)) this.session.reportTold(reportKey(t));
        else this.session.takenReports.add(reportKey(t));
    }

    /** Results the backend hasn't been given go with the next prompt (at turn end, or when they come in later). */
    private deliverTasks(notify = true) {
        const backend = isAgentBackend(this.client);
        const name = backend ? (getProvider(this.model.provider)?.name ?? this.model.provider) : (this.model.name ?? this.model.id);
        for (const t of this.delegations?.undelivered() ?? []) {
            this.delegations!.deliver(t);
            this.addReminder(taskEndedNote(t, backend));
            // The window announces it (notifyBackground), unless the kill switch is off (liveSessions): then a line, as before.
            if (notify && (!this.o.host.announcesBackgroundEnds || !this.liveSessions)) this.emit({ type: "notice", level: "info", message: `${backend ? "Delegated" : "Background"} task ${t.id} "${t.description}" (${t.model}) ${t.status === "done" ? "finished" : t.status}. Its result goes to ${name} with your next message.` });
        }
    }

    /** Reports kept with the session that no agent was given (it was closed, or Cavvy quit, before they were): they go with this prompt. */
    private deliverHeld() {
        if (this.o.isSubagent) return;
        for (const [key, text] of this.session.heldReports) {
            // The turn's own, or among what goes with it already.
            if (this.session.takenReports.has(key)) continue;
            this.addReminder(text);
            this.state.wakes?.drop(key);
            this.session.takenReports.add(key);
        }
    }

    /** Background tasks that ended while this turn's tools ran: their results go with the tool results (one that wakes the agent comes as its wake, takeWakes). */
    private takeTaskResults(): UserContent[] {
        if (isAgentBackend(this.client)) return [];
        return (this.delegations?.undelivered() ?? []).filter((t) => !this.reportsBack || wasStopped(t)).map((t) => {
            this.delegations!.deliver(t);
            return reminder(taskEndedNote(t, false));
        });
    }

    /** At the end of a turn of Cavvy's own: background tasks still running say where their results will go. */
    private noteRunningTasks() {
        if (this.o.isSubagent) return;
        // One that finished while the model was answering: said now, and its result goes with the next prompt.
        if (!this.reportsBack) this.deliverTasks();
        const running = this.delegations?.running().length ?? 0;
        if (!running) return;
        this.emit({ type: "notice", level: "info", message: `${running} background task${running === 1 ? " is" : "s are"} still running. ${this.whenTasksEnd(running, this.model.name ?? this.model.id)}` });
    }

    /** What follows once the tasks still running at a turn's end finish. */
    private whenTasksEnd(running: number, name: string): string {
        if (this.reportsBack) return `${name} goes on when ${running === 1 ? "it finishes" : "they finish"}.`;
        return `${running === 1 ? "Its result goes" : "Their results go"} to ${name} with your next message (/tasks shows them, /tasks stop stops them).`;
    }

    /**
     * The agentCli.liveSessions kill switch (on unless it's false). Off, the session-level background behaviour
     * of #219 PR 2 falls back to what it was: Esc stops every delegated task (cancelTasks), a delegated task's end
     * is a transcript line again rather than the window's notice (deliverTasks; the runtime and the TUI send no
     * background notices), and the agent isn't told of tasks that stopped when Cavvy quit. The Background list,
     * its log lines and the user's explicit Stop stay: they only add a view and an action the user takes.
     */
    private get liveSessions(): boolean {
        return this.o.settings().agentCli?.liveSessions !== false;
    }

    /** The user interrupted the turn: stop the delegated tasks it waits on (not those in the background, #228). */
    private cancelTasks() {
        if (!this.liveSessions) {
            // The kill switch: as before #228, interrupting a turn stops every delegated task, those in the background too.
            const all = this.delegations?.cancelAll() ?? 0;
            if (all) this.emit({ type: "notice", level: "info", message: `Stopped ${all} delegated task${all === 1 ? "" : "s"}.` });
            return;
        }
        const n = this.delegations?.cancelForeground() ?? 0;
        if (n) this.emit({ type: "notice", level: "info", message: `Stopped ${n} delegated task${n === 1 ? "" : "s"}.` });
        const left = this.delegations?.running().filter((t) => !t.controller.signal.aborted).length ?? 0;
        if (left) this.emit({ type: "notice", level: "info", message: `${left} background task${left === 1 ? " keeps" : "s keep"} running (/tasks stop stops ${left === 1 ? "it" : "them"}).` });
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
    private keptNotice(message: string) {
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
        const asks = [...this.backendsUsed].map((b) => b.wakeReport?.(w).catch(() => undefined));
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
    private sessionEvent(e: SessionEvent, hostAccount: string, provider: string, thread?: string, refused?: Set<string>) {
        // Disposed: the session is let go, or another took its place (the TUI's /new rebinds the background list
        // first), and what its CLI reports now (its tasks stopping with the process, say) is no longer this one's.
        if (this.disposed) return;
        if (e.type === "notice") return this.emit(e);
        if (e.type === "event") return this.emitFromBackend(e.event, provider, hostAccount, thread, refused);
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
        if (!ids) this.backgroundStops++;
        const all = this.backgroundTasks();
        const targets = ids ?? all.filter((t) => t.status === "running").map((t) => t.id);
        const out: BackgroundStops = {};
        const cli: string[] = [];
        await Promise.all(
            targets.map(async (id) => {
                // One that had already ended (the list the user stopped from was a moment old) keeps its own
                // outcome: the stop counts as theirs only when it's what ended the task.
                const task = this.delegations?.get(id);
                if (task) {
                    if (task.status === "running") this.delegations!.cancel(id, true);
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
        return this.delegations?.list() ?? [];
    }

    /**
     * The session's own CLI background work still running (idle between turns too), with the account it runs under:
     * as its CLIs report it, by provider and id. Not the Background list, which keys tasks by id alone, so one CLI's
     * task ending there can hide another's of the same id still running.
     */
    private runningCliTasks(): { provider: string; accountId: string }[] {
        return [...this.cliTaskAccounts.values()];
    }

    /** Children, and the CLI's own background work, keep the accounts they started with even when the parent switches. */
    childUsesAccount(provider: string, id: string): boolean {
        return this.runningCliTasks().some((t) => baseCli(t.provider) === baseCli(provider) && t.accountId === id)
            || [...this.children].some((child) => child.session.accountId(provider) === id || child.childUsesAccount(provider, id));
    }

    /** The user stops one delegated task, or all of them; how many were running. */
    stopDelegated(id?: string): number {
        if (!this.delegations) return 0;
        return id ? Number(this.delegations.cancel(id, true)) : this.delegations.cancelAll(true);
    }

    /** Aborted when the agent is disposed: what a backend asks between turns, and a background sub-agent's prompt (BackendPermission.background), waits until then. */
    private lifetime = new AbortController();
    /** Backend turns run, so a turn's session host can tell when it's no longer the running one's. */
    private backendTurns = 0;

    /**
     * The session is done with this agent: stop its delegated tasks (waiting a moment for them), let go of the
     * CLI processes its backends keep for the session (releaseBackends), and revoke its MCP token.
     */
    async dispose(graceMs = 3000): Promise<void> {
        this.disposed = true;
        this.lifetime.abort();
        const released = this.releaseBackends();
        this.fileWatch?.close();
        this.fileWatch = undefined;
        this.registration?.close();
        this.registration = undefined;
        const running = this.delegations?.close() ?? [];
        if (running.length) await Promise.race([Promise.all(running.map((t) => t.settled)), Bun.sleep(graceMs)]);
        await released;
    }

    /**
     * Let go of the CLI processes the backends this agent used keep for its session: what runs in them stops.
     * Called when it's disposed, and when a sub-agent's run is over.
     */
    async releaseBackends(): Promise<void> {
        const used = [...this.backendsUsed];
        this.backendsUsed.clear();
        await Promise.all(used.map((b) => b.release?.(this.session.meta.id).catch(() => undefined)));
    }

    /**
     * The session's account for an agent CLI changed (#377): let go of the process its backend keeps for the session,
     * signed in as the earlier account, at once, with what runs in it. Nothing it does after (a background task
     * ending, a turn it starts to report one) can then run on the earlier account under this session's new one. The
     * next turn starts one on the new account (resuming the native session where it shares its history). Returns how
     * many of its background tasks were running and stopped with it.
     */
    async releaseAccountProcess(provider: string): Promise<StoppedTask[]> {
        const cli = baseCli(provider);
        const used = [...this.backendsUsed].filter((b) => baseCli((b as { def?: { id?: string } }).def?.id) === cli);
        if (!used.length) return [];
        // Background history can also contain an older task with the same id.
        const key = (t: BackgroundTaskInfo) => `${t.provider}\0${t.id}\0${t.startedAt}`;
        const running = new Set(this.backgroundTasks().filter((t) => baseCli(t.provider) === cli && t.status === "running").map(key));
        await Promise.all(used.map((b) => b.release?.(this.session.meta.id).catch(() => undefined)));
        // Each by its label (Claude Code's description, Codex's command cut short), the whole command for the tooltip.
        return this.backgroundTasks()
            .filter((t) => running.has(key(t)) && t.status !== "running")
            .map((t) => ({ label: t.label, ...(t.command && t.command !== t.label ? { command: t.command } : {}) }));
    }

    /**
     * The session switched away from an agent CLI (#412): its own goal, if it's going on, pauses in the process its
     * backend keeps for the session (AgentBackendClient.pauseGoal), with that process's background work left running.
     * Returns the goal as paused, or undefined with none going on. Throws when the CLI didn't take the pause.
     */
    async pauseNativeGoal(provider: string): Promise<NativeGoal | undefined> {
        for (const b of this.backendsUsed) {
            if ((b as { def?: { id?: string } }).def?.id !== provider || !b.pauseGoal) continue;
            const g = await b.pauseGoal(this.session.meta.id);
            if (g) return g;
        }
        return undefined;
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

    /**
     * Which open delegate call of the backend's a request came from: Codex
     * sends the call's id in _meta; otherwise the arguments tell. The call
     * may not have been seen yet, so this waits a moment for it.
     */
    private async claimDelegateCall(args: Record<string, unknown>, meta: Record<string, unknown>): Promise<string | undefined> {
        const id = typeof meta.callId === "string" ? meta.callId : undefined;
        const same = (a: Record<string, unknown>) => ["task", "description", "model", "agent"].every((k) => a[k] === args[k]);
        for (let i = 0; i < 40; i++) {
            // By id when there is one; by the arguments otherwise (or if no call has that id after a moment).
            const open = this.delegateCalls.filter((x) => !x.claimed);
            const c = open.find((x) => id !== undefined && x.id === id) ?? (id === undefined || i >= 10 ? open.find((x) => same(x.input)) : undefined);
            if (c) {
                c.claimed = true;
                return c.id;
            }
            await Bun.sleep(50);
        }
        return undefined;
    }

    /**
     * The prompt for a backend turn. A new backend session gets the
     * conversation so far (it may have started on another model); a resumed
     * one gets what other models said since its last turn.
     */
    private backendPrompt(text: string, promptIndex: number, resume?: { id: string; synced: number; unsent?: string }): string {
        // What it wasn't sent before its place (an adopted turn moved it past that): first, as it happened first.
        const body = this.missedPrompt(text, promptIndex, resume);
        return resume?.unsent ? `${resume.unsent}\n\n${body}` : body;
    }

    /**
     * What a backend session missed, from its place to the prompt. A note sending again what a turn ended before taking
     * (#438) isn't for a catch-up that has those messages (a new thread's whole conversation, a place from before them):
     * they'd go twice. Nor is what this very session asked the user, written after its place (askedLater): it was told
     * the answer.
     */
    private missedMessages(promptIndex: number, resume?: { id: string; synced: number }): Message[] {
        const from = resume ? resume.synced : 0;
        // A side chat's CLI joins with the other session's conversation before its own.
        const all = withContext(resume ? undefined : this.o.context?.(), this.session.messagesSince(from).slice(0, Math.max(0, promptIndex - from)));
        const has = (t: string) => all.some((x) => x.role === "user" && !x.meta?.resends && ((x.content[0]?.type === "text" && x.content[0].text === t) || textOf(x) === t));
        const own = (m: Message) => resume !== undefined && m.role === "user" && m.meta?.asked?.provider === this.model.provider && m.meta.asked.thread === resume.id;
        return all.filter((m) => !own(m) && !(m.role === "user" && m.meta?.resends?.length && m.meta.resends.every(has)));
    }

    /**
     * A prompt's images and PDFs, after those of the notes a catch-up sends again (missedMessages): they go with it, as
     * the messages they were in would have.
     */
    private withResentMedia(images: ImagePart[], documents: PdfPart[], promptIndex: number, resume?: { id: string; synced: number }): { images: ImagePart[]; documents: PdfPart[] } {
        const resent = forBackend(this.missedMessages(promptIndex, resume).flatMap((m) => (m.role === "user" && m.meta?.resends ? m.content.filter((p) => p.type === "image" || (p.type === "file" && p.kind === "pdf")) : [])), readsPdf(this.model));
        return { images: [...resent.images, ...images], documents: [...resent.documents, ...documents] };
    }

    private missedPrompt(text: string, promptIndex: number, resume?: { id: string; synced: number }): string {
        const missed = this.missedMessages(promptIndex, resume).map(withoutStateNotes);
        // Only that its last turn was stopped, which it never heard (Cavvy stopped or died part way), and
        // Cavvy's notes to it since (a message that missed that turn): said plainly, not as another model's turn.
        if (resume && missed.length && missed.every((m) => m.role === "user" && (m.meta?.kind === "interrupt" || m.meta?.kind === "reminder"))) {
            const kinds = missed.map((m) => (m.role === "user" ? m.meta?.kind : undefined));
            // What a CLI asked the user can have files with it; the images of the rest go beside the prompt (withResentMedia).
            const notes = missed.filter((_, i) => kinds[i] === "reminder").map((m) => (m.role === "user" && m.meta?.asked ? forBackend(m.content, false).text : textOf(m)));
            return [...(kinds.includes("interrupt") ? [reminder(BACKEND_CUT_OFF).text] : []), ...notes, text].join("\n\n");
        }
        const { text: transcript, shortenedChars } = handoffTranscript(missed, 60_000);
        if (!transcript && !shortenedChars) return text;
        const intro = !resume
            ? "This conversation started before you joined it (with another model, or before the history was compacted or rewound). Here it is so far:"
            : missed.some((m) => m.role === "assistant")
              ? "While another model or account answered in this session, the conversation went on. Here is what happened since your last turn:"
              : "These messages went unanswered. Treat interrupted requests as context only.";
        const shortened = shortenedChars ? ` Parts of it were shortened or left out (${shortenedChars} characters); the user's messages are given whole where they fit.` : "";
        return `<conversation-so-far>\n${intro}${shortened}\n\n${transcript}\n</conversation-so-far>\n\n${text}`;
    }

    /**
     * What Cavvy put before the user's words in a backend prompt (the conversation so far, its notes): kept apart
     * (BackendTurn.preamble), so the prompt still goes as the user's own message. Marked synthetic, Claude Code 2.1.304
     * records it as not the user's ("[MESSAGE FROM NON-USER SOURCE …]"), and the model may refuse what they asked.
     */
    private preamble(sent: string, own: string): Pick<BackendTurn, "preamble"> {
        return sent !== own && sent.endsWith(own) && sent.length > own.length ? { preamble: sent.slice(0, sent.length - own.length) } : {};
    }

    /** `woken`: the turn is for wakes, so its prompt carries others' words (see BackendTurn.synthetic). */
    private async runBackend(backend: AgentBackendClient, parts: UserContent[], signal: AbortSignal, woken = false, adopt?: BackendWake, held?: Promise<void>): Promise<TurnEndReason> {
        // A wake while the backend works is offered to it as a message the user queued is (Codex steers with it at once).
        const stopWaking = this.o.isSubagent ? undefined : this.state.wakes?.onReady(() => this.tellQueued());
        // A message of the user's own: what it runs into is pointed out afresh, whatever was pointed out or put off before.
        if (!woken) this.signInPointed.clear();
        try {
            return await this.runBackendTurn(backend, parts, signal, woken, adopt?.ref, held);
        } finally {
            stopWaking?.();
            this.delegateCalls = [];
            // Written after the backend sync cursor: a resumed CLI must see this
            // on its next prompt, including after reopening or switching models.
            if (this.backendStopReminders.length) {
                this.session.push({ role: "user", content: [reminder(this.backendStopReminders.splice(0).join("\n"))], meta: { kind: "reminder", ended: true } });
            }
            // Messages its turn ended before taking: a note of their own, which says what it sends again.
            if (this.undeliveredNotes.length) {
                const notes = this.undeliveredNotes.splice(0);
                this.session.push({ role: "user", content: [reminder(notes.map((n) => n.text).join("\n")), ...notes.flatMap((n) => [...n.images, ...n.documents])], meta: { kind: "reminder", resends: notes.flatMap((n) => n.resends), ended: true } });
            }
        }
    }

    /**
     * The user's messages a backend never took: those the host hands back (AgentHost.unsteered) leave the history,
     * the latest first. Only one with no prompt or steer kept after it (what's after would move under the places the
     * host keeps); the rest go with the next prompt, in a note.
     */
    private unsteer(taken: { id: number; message: Message; texts: string[]; attachments: AttachedPart[] }[]): Set<number> {
        const msgs = this.session.messages;
        const at = (t: { message: Message }) => msgs.indexOf(t.message);
        const said = (m: Message) => m.role === "user" && ["prompt", "command", "wake"].includes(m.meta?.kind ?? "prompt");
        /** Out with those going (`going`): nothing said after it stays. */
        const last = (i: number, going: Set<number>) => i >= 0 && !msgs.some((m, j) => j > i && said(m) && !going.has(j));
        const going = new Set<number>();
        const can = [...taken].sort((a, b) => at(b) - at(a)).filter((t) => last(at(t), going) && going.add(at(t)));
        // To the host in the order they were sent.
        const back = new Set(can.length ? this.o.host.unsteered!([...can].reverse().map(({ id, texts, attachments }) => ({ id, texts, attachments }))) : []);
        const out = new Set<number>();
        for (const t of can) {
            const i = at(t);
            if (!back.has(t.id) || !last(i, new Set())) continue;
            this.session.withdraw(i);
            out.add(t.id);
        }
        return out;
    }

    /** What CLIs asked the user, not in the history yet, in order. `inTurn`: whether the turn it was asked in still runs. */
    private askedLater: { message: UserMessage; inTurn: () => boolean }[] = [];
    /** What needs the history left as it is meanwhile (holdingAsked), counted. */
    private askedHolds = 0;

    /**
     * What a CLI asked the user and what they said, in the history (src/agent/asked.ts): at once in the turn it was
     * asked in, ahead of the reply. From its background work after that, once nothing else is being written: between
     * an API model's calls and their results it would break the request, and in another CLI's turn it would count as
     * heard by that CLI (syncBackend).
     */
    private noteAsked(message: UserMessage, inTurn: () => boolean) {
        this.askedLater.push({ message, inTurn });
        this.placeAsked();
    }

    /** Write what waited (noteAsked). Called when what it waited on is over, or (`last`) as the session's file is let go. */
    placeAsked(last = false) {
        if (!last && (this.cutOff || this.askedHolds)) return;
        const waits = !last && (this.running || Boolean(this.o.host.placingTurn?.()));
        for (const a of this.askedLater.splice(0)) {
            if (waits && !a.inTurn()) this.askedLater.push(a);
            else this.session.push(a.message);
        }
    }

    /** `work` changes the history over an await, or puts the next message in the place the host was told. */
    private async holdingAsked<T>(work: () => T | Promise<T>): Promise<T> {
        this.askedHolds++;
        try {
            return await work();
        } finally {
            this.askedHolds--;
            this.placeAsked();
        }
    }

    /** The last SteerMessage.id given. */
    private steerIds = 0;
    /** The run under way (or the last): over once its run() ends, for good (what its callbacks capture). */
    private thisRun: { over: boolean } = { over: true };
    private backendStopReminders: string[] = [];
    /** Messages the backend's turn ended before taking (TurnSink.undelivered): for its next prompt. */
    private undeliveredNotes: { text: string; resends: string[]; images: ImagePart[]; documents: PdfPart[] }[] = [];
    /**
     * A model turn took this round's prompt: the backend reported a model's usage (input read) or its output (text,
     * thinking, a tool call). Not a command the CLI answers itself (Codex's /goal status: no model turn, "done"), nor
     * a start that failed: those weren't delivered, and what was waiting (BackendSession.unsent) stays.
     */
    private modelTookPrompt = false;
    /** An adopted turn running: what its CLI wasn't sent, carried with each move of its place (SessionHost.sessionId). */
    private adoptedUnsent?: { provider: string; text: string };

    /** How a backend runs Cavvy's hooks: whole events (Codex's items), or one handler Claude Code calls back for. */
    private backendHooks(signalOf: AbortSignal | (() => AbortSignal)): Pick<SessionHost, "hooks" | "hookHandler"> {
        const current = () => (typeof signalOf === "function" ? signalOf() : signalOf);
        return {
            hooks: (event, payload) => this.hooks(event, payload, current()),
            hookHandler: async (event, h, input, sig) => {
                // As Cavvy's own hooks: its session (Claude Code's own id beside it), and `if` applied here.
                const sub = this.o.subagent;
                const full: Record<string, unknown> = { ...input, hook_event_name: event, backend_session_id: input.session_id, session_id: sub?.parentSessionId ?? this.session.meta.id, ...(sub && input.agent_id === undefined ? { agent_id: this.session.meta.id, agent_type: sub.type } : {}) };
                const cwd = typeof input.cwd === "string" ? input.cwd : this.state.cwd;
                if (!hookApplies(h, event, full, cwd)) return { kind: "none" };
                // Claude Code waits for its callback: an async hook answers at once and goes on in the background.
                const signal = current();
                if (isAsync(h)) {
                    runInBackground(h, event, full, cwd, this.hookServices(signal));
                    return { kind: "none" };
                }
                const r = await runHandler(h, event, full, cwd, this.hookServices(AbortSignal.any([signal, sig])));
                if (r.kind === "error") this.emit({ type: "notice", level: "warn", message: r.message });
                if (r.kind === "output" && typeof r.json?.systemMessage === "string") this.emit({ type: "notice", level: "info", message: r.json.systemMessage });
                return r;
            },
        };
    }

    /** `adopt`: the turn the CLI started by itself to take (BackendTurn.adopt), sending nothing. */
    private async runBackendTurn(backend: AgentBackendClient, parts: UserContent[], signal: AbortSignal, woken: boolean, adopt?: string, held?: Promise<void>): Promise<TurnEndReason> {
        this.backendsUsed.add(backend);
        // Its first request goes with the prompt.
        this.backendRequestAt = Date.now();
        this.idleTried = false;
        const provider = this.model.provider;
        const name = getProvider(provider)?.name ?? provider;
        const place = this.backendPlace(provider);
        let promptIndex = this.session.messageCount - 1;
        const { text, images, documents } = forBackend(parts, readsPdf(this.model));
        let declined = false;
        /** What drainQueued handed over that came from wakes, not the user. */
        const wakeTexts = new Set<string>();
        /** The wakes in each (by its SteerMessage id), and the reminder stored for them: a batch with messages from other sessions the backend never read is taken back. */
        const wokeBy = new Map<number, { wakes: Wake[]; message: Message }>();
        /** The user's messages the CLI has and its model hasn't read yet (TurnSink.steered). */
        const unread = new Set<SteerMessage>();
        /** What drainQueued handed over from the user, to the words they typed (what hooks added follows). */
        const typed = new Map<string, string>();
        /** The user's messages as stored, by their SteerMessage.id (two with the same words are two), with what the host handed over for each. */
        const stored = new Map<number, { id: number; message: Message; texts: string[]; attachments: AttachedPart[] }>();
        // The session's side. Still made per turn for the backends that run a process per turn (its permission
        // answers end this turn); a live CLI session keeps the last turn's between turns (#219). Once this agent's
        // run is over (or another started), what's asked is the session's (a background sub-agent's prompt or
        // hook), not this turn's, which may have been stopped.
        const seq = ++this.backendTurns;
        /** This turn's run, over for good once it ends (whatever runs after it: an API model's turn isn't counted in `backendTurns`). */
        const run = this.thisRun;
        const over = () => run.over || this.backendTurns !== seq;
        const hostAccount = this.session.accountId(provider);
        const sessionSignal = () => (over() ? this.lifetime.signal : signal);
        /** The CLI's own session, for what it asks (noteAsked): this one's, whichever model or account the session is on by then. */
        let thread: string | undefined;
        const asker = () => ({ provider, name, ...(thread ? { thread } : {}) });
        const inTurn = () => !over();
        // The CLI supplies its own error text, sometimes the same one for Stop.
        // Match only explicit refusals to this host's calls, including background ones.
        let refused: Set<string> | undefined;
        const session: SessionHost = {
            ...this.backendHooks(sessionSignal),
            mode: () => this.o.mode.get(),
            fastMode: () => this.fastMode(),
            effort: () => effortFor(this.model, this.o.settings().effort),
            onScreen: () => this.o.host.ui.onScreen?.() ?? true,
            permission: async (req) => {
                // A background sub-agent's goes on past the turn (and Esc): only the session's end, or the backend
                // saying it no longer matters (req.signal: its sub-agent's turn ended), withdraws it.
                // A request the backend withdraws (req.signal) withdraws its prompt too.
                const own = req.background ? this.lifetime.signal : sessionSignal();
                const waiting = req.signal ? AbortSignal.any([own, req.signal]) : own;
                const a = await this.backendPermission(req, waiting, (...said) => {
                    if (req.callId && !waiting.aborted) (refused ??= new Set()).add(req.callId);
                    this.noteAsked(askedCall(asker(), ...said), inTurn);
                });
                // A no to one of the backend's own sub-agents stops that one (the backend says so to it), not this turn;
                // nor does one the backend withdrew (it no longer waits for it). Nor is it a no at all when the turn
                // was stopped while it waited (Stop, or the app quitting): nobody answered, and the turn ends as
                // stopped, not as "declined".
                if (!a.allow && a.stop && !req.agentLabel && !req.signal?.aborted && !own.aborted) declined = true;
                return a;
            },
            canAsk: () => Boolean(this.o.host.ui.askQuestion) && !this.o.host.ui.unattended,
            askQuestions: async (qs, shown) => {
                const ask = this.o.host.ui.askQuestion;
                if (!ask) return undefined;
                const out: string[][] = [];
                const answered: AnsweredQuestion[] = [];
                const ui = this.o.host.ui;
                /** The agent's own questions, with what was answered: an MCP server's form is between the user and that server. */
                const told: AskedQuestion[] = [];
                try {
                    for (const q of qs) {
                        const kept: AskedQuestion = { question: q.question, options: q.options };
                        if (q.attach) told.push(kept);
                        // The CLI's answer is text: what's attached goes in it, framed in or where it's saved.
                        if (q.attach && ui.askQuestionAttaching) {
                            const r = await ui.askQuestionAttaching(q.question, q.options, Boolean(q.multiSelect), "paths");
                            if (!r || (!r.answers.length && !r.attached.length)) return undefined;
                            kept.answers = r.answers.map(redact);
                            kept.files = r.attached.filter((p) => p.type === "file");
                            out.push([...kept.answers, ...attachedAsText(r.attached)]);
                            answered.push(answeredQuestion(q.question, r.answers, r.attached));
                            continue;
                        }
                        const a = await ask(q.question, q.options, Boolean(q.multiSelect), q.formText);
                        if (!a) return undefined;
                        kept.answers = a.map(redact);
                        out.push(a.map(redact));
                        answered.push(answeredQuestion(q.question, a));
                    }
                    shown?.(answered);
                    return out;
                } finally {
                    if (told.length) this.noteAsked(askedQuestions(asker(), told), inTurn);
                }
            },
            approvePlan: async (plan) => {
                if (!this.o.host.ui.approvePlan) return { approved: false, feedback: "This is a non-interactive run, so the plan can't be approved here. Give the complete plan as your final answer." };
                const r = await this.o.host.ui.approvePlan(plan);
                if (!r.unattended) this.noteAsked(askedPlan(asker(), plan, r), inTurn);
                return r.feedback ? { ...r, feedback: redact(r.feedback) } : r;
            },
            setMode: (m) => {
                if (this.o.mode.get() !== m) this.o.mode.set(m);
                // The CLI's own change: its model knows, and a note of an earlier one not sent yet would say otherwise.
                this.dropStateNote("mode");
            },
            usage: (u, o) => this.recordBackendUsage(u, o),
            context: (tokens, window) => this.recordBackendContext(tokens, window),
            compactsAt: (r) => {
                noteCompactAt(r);
                this.emit({ type: "compacts_at" });
            },
            // An adopted turn's move of its place carries what it wasn't sent, in the same line (adoptedUnsent).
            sessionId: (id, canFork) => {
                thread = id;
                this.session.setBackendSession(provider, id, this.session.messageCount, place, this.adoptedUnsent?.provider === provider ? this.adoptedUnsent.text : undefined, canFork);
            },
            limits: (limits, partial, full) => this.emitFromBackend({ type: "limits", limits, partial, ...(full ? { full } : {}) }, provider, hostAccount),
            emitSession: (e) => this.sessionEvent(e, hostAccount, provider, thread, refused),
            // Not once disposed: a wake its backend reports late (its label was still being read) isn't the session's
            // that took its place (the TUI's /new keeps the same host).
            onWake: (w) => {
                if (!this.disposed) this.o.host.wake?.(w);
            },
        };
        const ask = this.o.host.ui.askWhileWorking;
        const sink: TurnSink = {
            askWhileWorking:
                ask &&
                (async (q, work) => {
                    const answers = await ask(q.question, q.options, work);
                    this.noteAsked(askedQuestions(asker(), [{ question: q.question, options: q.options, answers: answers?.map(redact) }]), inTurn);
                    return answers;
                }),
            emit: (e) => this.emitFromBackend(e, provider, hostAccount, thread, refused),
            onQueued: (listener) => {
                this.queueListeners.add(listener);
                if (this.queuedEarly) listener();
                this.queuedEarly = false;
                return () => this.queueListeners.delete(listener);
            },
            // Saved past the sync cursor (see runBackend), so the next turn is sent them, after a restart too.
            diagnose: (paths) => this.diagnoseBackendEdits(paths, signal),
            // The user's end the calls that wait on a task, so the CLI goes on to its next request, which has them. Not before
            // the CLI has them: Claude Code, given the call's result 15 ms ahead of the message, answered without it. Nor does a
            // call wait that comes before its model has read them (asked for in the response being written as they came).
            steered: (messages) => {
                const mine = messages.filter((m) => m.id === undefined || !wokeBy.has(m.id));
                // Not once its turn is over: a late answer isn't about what waits by then.
                if (this.o.isSubagent || !mine.length || over()) return;
                this.o.host.tookMessage?.();
                this.tasks().endWaits();
                for (const m of mine) unread.add(m);
            },
            steersRead: (messages) => {
                for (const m of messages) unread.delete(m);
                if (!unread.size && !over()) this.delegations?.messagesRead();
            },
            // Messages with attachments never get here: they go only once the backend has them (SteerMessage.settle).
            undelivered: (messages) => {
                // The user's that were stored go back to them (AgentHost.unsteered), out of the history: never said.
                let mine = this.o.host.unsteered ? messages.filter((m) => m.id !== undefined && stored.has(m.id)) : [];
                // Not once its run is over: what was stored since (the next prompt) would be after a hole. A backend
                // decides before its run ends (claude-live: withdrawing); one that didn't gets the note.
                if (mine.length && (run.over || over())) {
                    liveDebug("agent", "steer handed back after its run: sent again in a note instead", { count: mine.length });
                    mine = [];
                }
                const back = mine.length ? this.unsteer(mine.map((m) => stored.get(m.id!)!)) : new Set<number>();
                for (const id of back) stored.delete(id);
                messages = messages.filter((m) => m.id === undefined || !back.has(m.id));
                // A batch with messages from other sessions, or a task's report, it never read: taken out of the history (when nothing was said after
                // it), shown as joined no longer, and back first in line, events and all, for the turn that comes next or one
                // of their own. One that can't be taken out stays, and goes in the note with the next prompt, as events do.
                const withdrawn = new Set<SteerMessage>();
                for (const m of messages) {
                    // By its id; by its words where a backend handed it back without one.
                    const key = m.id !== undefined && wokeBy.has(m.id) ? m.id : [...wokeBy].find(([, b]) => textOf(b.message) === m.text)?.[0];
                    const batch = key === undefined ? undefined : wokeBy.get(key);
                    if (!batch?.wakes.some((w) => w.from || w.saved)) continue;
                    const i = this.session.messages.indexOf(batch.message);
                    const said = (x: Message) => x.role === "user" && ["prompt", "command", "wake"].includes(x.meta?.kind ?? "prompt");
                    if (i < 0 || this.session.messages.some((x, j) => j > i && said(x))) continue;
                    this.session.withdraw(i);
                    for (const w of batch.wakes) if (w.from) this.emit({ type: "peer_withdrawn", key: peerKey(w) });
                    this.state.wakes?.putBack(batch.wakes);
                    wokeBy.delete(key!);
                    withdrawn.add(m);
                }
                messages = messages.filter((m) => !withdrawn.has(m));
                const news = messages.filter((m) => wakeTexts.has(m.text)).map((m) => m.text);
                const said = messages.filter((m) => !wakeTexts.has(m.text) && m.text).map((m) => m.text);
                // With the words they were stored with: a catch-up that has those leaves the note out (missedPrompt).
                // Their images and PDFs too (a prompt's, kept by the backend): the note has them, and the prompt that carries it sends them.
                const images = messages.filter((m) => !wakeTexts.has(m.text)).flatMap((m) => m.images);
                const documents = messages.filter((m) => !wakeTexts.has(m.text)).flatMap((m) => m.documents);
                if (said.length || images.length || documents.length) this.undeliveredNotes.push({ text: `The user sent this while you were working, but your turn ended before it reached you:\n${said.join("\n\n") || `(the ${images.length ? "images" : "files"} with this note)`}`, resends: said.map((t) => typed.get(t) ?? t), images, documents });
                if (news.length) this.undeliveredNotes.push({ text: `This arrived while you were working, but your turn ended before it reached you:\n${news.join("\n\n")}`, resends: news, images: [], documents: [] });
            },
            fromWake: (text) => wakeTexts.has(text),
            requestOf: (text) => typed.get(text),
            drainQueued: async (progress, live) => {
                if (this.cutOff) return [];
                // What the backend said before them goes first: the host places their turn after it.
                let recorded = false;
                const record = () => {
                    if (recorded || !progress) return;
                    recorded = true;
                    this.recordBackendTurn(provider, name, progress());
                };
                // Its id before the host hands any over: the host keeps by it what it handed over (AgentHost.unsteered).
                const id = ++this.steerIds;
                const steer = await this.drainSteering(signal, record, live, true, id);
                const queued = steer.texts;
                // Events a watch raised join the running turn as the user's messages do (Codex steers with them at once).
                // Its line is kept with the backend's turn, among the steps the GUI logs (Runtime.syncTurn).
                const woke = this.takeWakes(false);
                if (!queued.length && !woke) return [];
                const display = joinSteered(queued, "\n");
                const content: UserContent[] = [{ type: "text", text: joinSteered(queued, "\n\n") }, ...steer.attachments, ...steer.context.map(reminder)];
                /** Its place in the session, after what the backend said before it, as the prompt it is. */
                const store = (id: number) => this.checkpoint(display, false, (checkpoint) => void stored.set(id, { id, message: this.session.push({ role: "user", content, meta: { kind: "prompt", display, checkpoint, steered: true } }), texts: queued, attachments: steer.attachments }));
                const out: SteerMessage[] = [];
                const t = steer.transaction;
                if (queued.length) {
                    // As it's stored (redacted), with what hooks add after it, apart, as a prompt sent on its own is
                    // (forBackend); its images and PDFs (for a backend that reads them) apart too, the rest of what's
                    // attached as text. The stored text, so the request stays a prefix of what the backend gets.
                    const sent = redactMessage({ role: "user", content }).content as UserContent[];
                    const { text, images, documents } = forBackend(sent, readsPdf(this.model));
                    const first = sent[0];
                    typed.set(text, first?.type === "text" ? first.text : joinSteered(queued, "\n\n"));
                    if (t) {
                        // With attachments: the host's until the backend has it (settle). Then it's recorded, after
                        // what the backend said before it; if it never goes, it stays queued, attachments and all.
                        let settled = false;
                        const settle = async (sentIt: boolean) => {
                            if (settled) return;
                            settled = true;
                            if (!sentIt || this.cutOff) return t.refused();
                            await this.holdingAsked(async () => {
                                if (!t.accepted()) return;
                                record();
                                await store(id);
                            });
                        };
                        out.push({ id, text, images, documents, settle });
                    } else {
                        record();
                        await store(id);
                        out.push({ id, text, images, documents });
                    }
                } else record();
                if (woke) {
                    // Not a prompt: no checkpoint, and the auto-mode reviewer doesn't read it as the user's request.
                    if (t) record();
                    const m = this.session.push({ role: "user", content: [reminder(woke.text)], meta: { kind: "reminder", ...(woke.peers ? { peers: woke.peers } : {}) } });
                    this.session.reportsStored();
                    const text = textOf(m);
                    wakeTexts.add(text);
                    const wid = ++this.steerIds;
                    wokeBy.set(wid, { wakes: woke.wakes, message: m });
                    out.push({ id: wid, text, images: [], documents: [] });
                }
                if (this.cutOff) {
                    t?.refused();
                    return [];
                }
                return out;
            },
            drainWaiting: async (progress, live) => {
                if (this.cutOff || !this.o.host.drainWaiting) return undefined;
                let context: string | undefined;
                let start: TurnCapture | undefined;
                let taken: { parts: UserContent[]; display: string } | undefined;
                // One its hooks block doesn't go; the next does, in order and through its own hooks.
                for (let blocked = true; blocked && !taken; ) {
                    blocked = false;
                    taken = await this.o.host.drainWaiting({
                        record: () => {
                            if (progress) this.recordBackendTurn(provider, name, progress());
                        },
                        // Its hooks, as for a prompt sent on its own (runInner): one can block it. Then what its
                        // start snapshot will be, taken before it goes but used only once it does: a stop
                        // meanwhile leaves the open turn's snapshot as it was.
                        admit: async (parts) => {
                            const h = await this.promptHooks(promptTextOf(parts), signal);
                            context = h.context;
                            if (h.blocked) {
                                blocked = true;
                                return "blocked";
                            }
                            const stopped = () => this.cutOff || signal.aborted || live?.() === false;
                            if (stopped()) return "stopped";
                            start = !this.o.isSubagent && this.o.trusted?.() ? await this.turnSnapshots?.prepare() : undefined;
                            return stopped() ? "stopped" : "go";
                        },
                    });
                    if (this.cutOff || signal.aborted) blocked = false;
                }
                if (!taken) return undefined;
                if (!this.o.isSubagent) this.o.host.tookMessage?.();
                // Stored as a prompt sent then would be, with what a hook adds after it. Nothing is awaited from
                // "go" to here, nor from here to the backend sending it: an interrupt can't fall in between.
                const history = this.o.isSubagent ? undefined : this.state.fileHistory;
                const checkpoint = history?.begin();
                const content = this.session.push({ role: "user", content: [...taken.parts, ...(context ? [reminder(context)] : [])], meta: { kind: "prompt", display: taken.display, checkpoint } }).content;
                // Its turn's snapshot starts from what was captured before it went (above); snapshots run in
                // order, so the turn's end waits for it.
                if (checkpoint !== undefined && start) void this.turnSnapshots?.beginWith(checkpoint, redact(taken.display), start).catch(() => undefined);
                const prompt = forBackend(content, readsPdf(this.model));
                // The user's own words, for the skills they name ($name), as for a turn's prompt (runBackendTurn).
                const first = content[0]?.type === "text" && prompt.text.startsWith(content[0].text) ? content[0].text : undefined;
                return { ...prompt, ...(first !== undefined ? { request: first, requestAfter: prompt.text.slice(first.length) } : {}) };
            },
        };
        // A message taken here goes where the host was told, or is about to be: nothing asked is written in between.
        const { drainQueued, drainWaiting } = sink;
        sink.drainQueued = (progress, live) => this.holdingAsked(() => drainQueued(progress, live));
        sink.drainWaiting = drainWaiting && ((progress, live) => this.holdingAsked(() => drainWaiting(progress, live)));
        // A stop from Cavvy's checks of a tool it serves the backend (a hook, a PermissionRequest interrupt) ends the backend's turn, as a stop on its own call does.
        const stopper = new AbortController();
        this.servedDeclined = (...said) => {
            // Stopped, the prompt closed without an answer. And the CLIs of a session share its server: with another's
            // work still running, the call may be that one's.
            if (sessionSignal().aborted || this.runningCliTasks().some((t) => t.provider !== provider)) return;
            this.noteAsked(askedCall(asker(), ...said), inTurn);
        };
        this.stopServedTurn = () => {
            declined = true;
            stopper.abort();
        };
        // A secret variable another Cavvy saved since this one read them (a CLI is started synchronously).
        await loadAgentSecrets(this.model.provider);
        this.approvedCalls.newTurn();
        const base = { ...this.backendTurn(AbortSignal.any([signal, stopper.signal]), session, sink), held };
        this.runningIn = base.cwd;
        let stopRounds = 0;
        // The user's own message, for the skills it names: its first part, not the files and notes after it.
        // A sub-agent's task is the parent model's words, not the user's: it runs no skill the model may not.
        // Nor does a wake's, which quotes others (a PR comment's /name or $name).
        const first = !this.o.isSubagent && !woken && parts[0]?.type === "text" && text.startsWith(parts[0].text) ? parts[0].text : undefined;
        const asked = { request: first, requestAfter: first === undefined ? undefined : text.slice(first.length) };
        let prompt = text;
        // The conversation so far goes beside a /goal (goalContext), so the command stays the whole prompt.
        const goalCommand = GOAL_COMMAND.test(text);
        const toSend = (r?: { id: string; synced: number; unsent?: string }) =>
            goalCommand && prompt === text ? { prompt, goalContext: this.backendPrompt("", promptIndex, r).trim() || undefined } : { prompt: this.backendPrompt(prompt, promptIndex, r) };
        let promptImages = images;
        let promptDocuments = documents;
        /** This round's turn is one the CLI started by itself (adopted): it had it, whatever it said. */
        let adoptedRound = false;
        while (true) {
            const resume = this.backendResume(provider, place);
            // Until it says its id: the one resumed (a fork gets its own).
            thread = resume?.fork ? undefined : resume?.id;
            this.emit({ type: "request_start" });
            let result: BackendResult;
            try {
                // A sub-agent kept going (a Stop hook) takes up a speed change since.
                const sent = toSend(resume);
                // An adopted turn is the first round only: a Stop hook's "keep going" is a prompt of ours.
                const adopting = adopt !== undefined && stopRounds === 0;
                // What the CLI hasn't been sent of the conversation before the turn it started (another model's
                // turns, Cavvy's notes): nothing goes with that turn, so if it moves the CLI's place past them
                // (sessionId), they go with the next prompt.
                const unsent = adopting ? this.backendPrompt("", promptIndex, resume).trim() : "";
                const placed = this.session.backends.get(provider);
                /** Where its place was before this call: back there if the CLI refuses the prompt (refusedBackendTurn). */
                let syncedBefore = placed?.synced;
                let returned: BackendResult | undefined;
                adoptedRound = adopting;
                if (adopting) this.adoptedUnsent = { provider, text: unsent };
                this.modelTookPrompt = false;
                try {
                    result = await backend.runTurn({ ...base, approvedMcpServers: this.freshApprovals(base), fastMode: this.fastMode(), ...sent, ...this.preamble(sent.prompt, prompt), synthetic: woken, ...(prompt === text ? asked : {}), ...(adopting ? { images: promptImages, documents: promptDocuments } : this.withResentMedia(promptImages, promptDocuments, promptIndex, resume)), resumeId: resume?.id, forkSession: resume?.fork, ...(adopting ? { adopt } : {}) });
                    returned = result;
                } finally {
                    this.adoptedUnsent = undefined;
                    const now = this.session.backends.get(provider);
                    const moved = now !== undefined && (now.id !== placed?.id || now.synced !== placed?.synced);
                    if (adopting) {
                        // Its place moves past what it wasn't sent: as it said its session id (that line carried it
                        // already), or at the turn's end (endBackendTurn's sync, after this). Not if it threw before
                        // its place moved: then that is still after its place.
                        if (returned || moved) this.session.setBackendUnsent(provider, unsent || undefined);
                    } else if (resume?.unsent && this.modelTookPrompt) {
                        // A prompt of ours carried what was waiting, and the CLI took it (it answered): that's sent.
                        this.session.consumeBackendUnsent(provider, resume.unsent);
                    }
                }
                if (result.resumeFailed && !adopting && !base.signal.aborted) {
                    // Gone, or made in another folder: start a new one with this conversation as context.
                    this.session.forgetBackendSession(provider);
                    const why = redact(result.error ?? `Couldn't continue the earlier ${name} session`);
                    // The pill says what happened; what the CLI said folds under it.
                    const said = why.replace(/^Couldn't resume the [^:]+ session:\s*/, "");
                    // The session moved (into a worktree, or back): an agent whose sessions belong to their folder (Grok) can't take its own along.
                    const moved = this.cliFolder !== undefined && this.cliFolder !== base.cwd;
                    // An info notice shows its message, on one line (a title and folded text are a warning's).
                    if (moved) this.emit({ type: "notice", level: "info", message: `${name} continues in a new session in ${basename(base.cwd)}, with this conversation as context.`, data: { source: provider } });
                    // The CLI no longer supports a native copy: the fork continues from the saved conversation.
                    else if (result.forkUnsupported) this.emit({ type: "notice", level: "info", message: `${name} continues this fork in a new session, with the conversation so far as context.`, data: { source: provider } });
                    else {
                        const title = /no conversation found/i.test(said) ? "Session not found · started a new one" : "Couldn't resume · started a new one";
                        this.emit({ type: "notice", level: "warn", message: `${why}. Starting a new one with this conversation as context.`, data: { source: provider, title, text: said === why ? `${why}.` : `\`${said}\`` } });
                    }
                    const fresh = toSend();
                    syncedBefore = undefined;
                    result = await backend.runTurn({ ...base, approvedMcpServers: this.freshApprovals(base), fastMode: this.fastMode(), ...fresh, ...this.preamble(fresh.prompt, prompt), synthetic: woken, ...(prompt === text ? asked : {}), ...this.withResentMedia(promptImages, promptDocuments, promptIndex), resumeId: undefined });
                }
                this.cliFolder = base.cwd;
                if (result.refused && !adopting) this.refusedBackendTurn(provider, syncedBefore);
            } catch (e) {
                if (isAbort(e, signal)) return this.interrupted(false);
                this.endNotice("error", redact((e as Error).message || String(e)));
                this.emit({ type: "turn_end", reason: "error" });
                return "error";
            }
            this.recordBackendTurn(provider, name, result);
            this.stopUnanswered = Boolean(result.unanswered);
            // Whether the CLI had this prompt: not one it refused, or that was stopped before it went (refused too).
            const delivered = adoptedRound || !result.refused;
            // Also one that spoke as the CLI asked: the turn's end is the hook's, not the user's no.
            if (this.hookStop && !signal.aborted && (declined || result.reason === "aborted")) {
                this.endNotice("warn", `Stopped by a hook: ${this.hookStop}`);
                this.hookStop = undefined;
                return this.endBackendTurn(provider, "blocked", delivered);
            }
            if (result.reason === "aborted" || signal.aborted) {
                const r = declined ? this.endBackendTurn(provider, "denied", delivered) : this.interrupted(false);
                // Only past a prompt the CLI had: one stopped before it went goes again with the next.
                if (delivered) this.syncBackend(provider);
                return r;
            }
            if (declined) return this.endBackendTurn(provider, "denied", delivered);
            if (result.reason === "error") {
                this.limitStop = result.limit;
                // On the plan's limit, the card says whose and until when, and offers another account.
                const limit = result.limit && limitNotice(provider, this.session.accountId(provider), undefined, result.limit);
                this.endNotice("error", redact(result.error || `${name} stopped with an error.`), limit ? { source: provider, limit } : undefined);
                return this.endBackendTurn(provider, "error", delivered);
            }
            if (result.reason === "max_turns") {
                this.endNotice("warn", `Stopped after ${this.o.maxTurns ?? "the maximum"} model turns (max turns).`);
                return this.endBackendTurn(provider, "max_turns");
            }
            const settings = this.hookSettings();
            // A sub-agent's turn ends with SubagentStop, as one Cavvy runs does.
            const stopEvent = this.o.isSubagent ? "SubagentStop" : "Stop";
            if (settings.hooks?.[stopEvent]?.length && stopRounds < 3) {
                const sub = this.o.subagent;
                const h = await this.hooks(stopEvent, { ...(sub ? { description: sub.description } : {}), stop_hook_active: stopRounds > 0, last_assistant_message: result.text, last_message: result.text }, signal);
                if (this.hookStop) {
                    this.endNotice("warn", `Stopped by a hook: ${this.hookStop}`);
                    this.hookStop = undefined;
                    return this.endBackendTurn(provider, "blocked");
                }
                if (h?.blocked) {
                    stopRounds++;
                    const notes = this.undeliveredNotes.splice(0);
                    prompt = reminder([`A ${stopEvent} hook asked you to keep going:\n${redact(h.blocked)}`, ...this.backendStopReminders.splice(0), ...notes.map((n) => n.text)].join("\n\n")).text;
                    // The images and PDFs of the messages in those notes go with it, as they would have with the next prompt (#304).
                    const media = notes.flatMap((n) => [...n.images, ...n.documents]);
                    ({ images: promptImages, documents: promptDocuments } = forBackend(media, readsPdf(this.model)));
                    this.session.push({ role: "user", content: [{ type: "text", text: prompt }, ...media], meta: { kind: "reminder" } });
                    promptIndex = this.session.messageCount - 1;
                    this.syncBackend(provider, 1);
                    continue;
                }
            }
            return this.endBackendTurn(provider, "done");
        }
    }

    /** The turn in this session's history, as text: other models (and /export) see what the backend said and did. */
    private recordBackendTurn(provider: string, name: string, r: BackendResult) {
        if (r.backgroundStopped?.length) {
            // The model hears all of it; the user sees a short line, the tasks' names folded under it.
            this.backendStopReminders.push(`Cavvy stopped these ${name} background tasks: ${r.backgroundStopped.join("; ")}. They are no longer running and will not produce further results. Restart them only if still needed; do not wait for their old task IDs.`);
            const notice = stoppedTasksNotice(r.backgroundStopped);
            this.session.recordNotice("warn", notice.text, { details: notice.details });
        }
        const content: AssistantMessage["content"] = [];
        if (r.text.trim()) content.push({ type: "text", text: r.text });
        if (r.actions.length) content.push({ type: "text", text: backendActionsNote(name, r.actions) });
        if (!content.length) return;
        this.backendSaid = redact(r.text);
        this.session.push({ role: "assistant", content, provider, model: this.model.id, stopReason: r.reason === "done" ? "end_turn" : "other" });
        // As a sub-agent it reports its answer (not what it said on the way), then, shorter, what it did.
        const answer = (r.answer ?? r.text).trim();
        // Redacted as the stored turn is: it goes to another model.
        this.backendReport = redact([answer, r.actions.length ? backendActionsNote(name, r.actions, REPORT_ACTIONS_CHARS) : ""].filter(Boolean).join("\n\n"));
    }

    /** The last backend turn's own words: its message in the history also lists what it did. */
    private backendSaid?: string;

    /** The last backend turn as its report, when this agent is a sub-agent on a backend. */
    private backendReport?: string;

    /** Where a CLI backend's sessions live (its account's home and history); other backends have none. */
    private backendPlace(provider: string): AccountPlace | undefined {
        if (!(ACCOUNT_PROVIDERS as readonly string[]).includes(baseCli(provider))) return undefined;
        return accountPlace(provider, this.session.accountId(provider));
    }

    private backendResume(provider: string, place: AccountPlace | undefined) {
        const hadSession = this.session.backends.has(provider);
        const resume = this.session.backendSession(provider, place);
        if (hadSession && !resume) {
            const name = getProvider(provider)?.name ?? provider;
            const message = `${name}'s account folder changed. Starting a new ${name} thread with this conversation as context.`;
            this.keptNotice(message);
        }
        return resume;
    }

    /*
     * The catch-up cursor: how much of this session a CLI's native session has (BackendSession.synced). The next
     * prompt carries what comes after it (missedPrompt), so it moves only past what reached the CLI:
     * - a turn's prompt, once the CLI has it: as the CLI says its session id (runBackendTurn's SessionHost), and at
     *   the turn's end (endBackendTurn), whether it then answered, errored or was stopped (a live Claude Code turn Esc
     *   stopped after Claude Code took its prompt ends only once its session id is said, #424);
     * - not a prompt the CLI refused before taking it, or that was stopped before it went (BackendResult.refused, #407:
     *   a process that didn't start, Codex not signed in, a turn Codex answered no to, Esc while a process was still
     *   starting, Esc on a live prompt Claude Code then dropped from its queue, #424): back where it was
     *   (refusedBackendTurn), whatever the turn's end (error, stop, hook). A CLI that took the prompt and then failed
     *   (Claude Code signed out or at its limit, Codex at its limit) has it in its transcript, and sends it again on
     *   resume: sending it again here would double it;
     * - never by the CLI's own compaction (compactBackend, #406): it was sent nothing of this session's;
     * - an adopted turn's (one the CLI started by itself) moves past what it was never sent, kept apart (unsent).
     */

    /** The backend session has now seen everything up to here (minus `pending` messages it hasn't been sent yet). */
    private syncBackend(provider: string, pending = 0) {
        const b = this.session.backends.get(provider);
        // Until the native fork answers with its own id, the shared source has seen no new messages.
        if (b && !b.fork) this.session.setBackendSession(provider, b.id, this.session.messageCount - pending);
    }

    /**
     * The CLI refused the prompt before taking it (BackendResult.refused): nothing of it is in its session. Its place
     * goes back to where it was before the call (`before`; none: a session that never had any of it), keeping the id
     * it said (a thread it made or forked for the turn), so the next prompt carries everything this one did.
     */
    private refusedBackendTurn(provider: string, before: number | undefined) {
        const now = this.session.backends.get(provider);
        if (now && now.synced !== (before ?? 0)) this.session.setBackendSession(provider, now.id, before ?? 0);
    }

    /** `delivered`: the CLI had the turn's prompt, so its place moves past it (not one it refused: refusedBackendTurn). */
    private endBackendTurn(provider: string, reason: TurnEndReason, delivered = true): TurnEndReason {
        if (delivered) this.syncBackend(provider);
        if (!this.reportsBack) this.deliverTasks();
        const running = this.delegations?.running().length ?? 0;
        if (running) {
            const name = getProvider(provider)?.name ?? provider;
            const then = this.oneShot ? `${running === 1 ? "It stops" : "They stop"} with this run.` : this.whenTasksEnd(running, name);
            this.emit({ type: "notice", level: "info", message: `${running} delegated task${running === 1 ? " is" : "s are"} still running. ${then}` });
        }
        this.emit({ type: "turn_end", reason });
        return reason;
    }

    private async compactBackend(backend: AgentBackendClient, opts: { auto: boolean; signal: AbortSignal; instructions?: string; idle?: boolean }): Promise<boolean> {
        const provider = this.model.provider;
        if (agentCli(provider)?.caps.compact === "none") throw new Error(`/compact isn't supported for ${getProvider(provider)?.name ?? provider}: it keeps its own context.`);
        const place = this.backendPlace(provider);
        const resume = this.backendResume(provider, place);
        if (!resume) return false;
        // Claude Code runs PreCompact and PostCompact hooks itself (they're registered with it); Codex can't.
        const ownHooks = baseCli(provider) === "codex";
        if (ownHooks && !(await this.preCompact(opts))) return false;
        this.emit({ type: "compact_start", auto: opts.auto, ...(opts.idle ? { idle: true } : {}) });
        const hostAccount = this.session.accountId(provider);
        let thread = resume.id;
        const session: SessionHost = {
            ...this.backendHooks(opts.signal),
            mode: () => this.o.mode.get(),
            permission: async () => ({ allow: false, message: "Not during compaction.", stop: true }),
            askQuestions: async () => undefined,
            approvePlan: async () => ({ approved: false }),
            setMode: () => {},
            usage: (u, o) => this.recordBackendUsage(u, o),
            // Its compaction moves its id (the same, a new one, a fork's), never its place (#406): it was sent nothing
            // of this session's, so what it missed (other models' turns, Cavvy's notes) goes with its next ordinary
            // prompt, once and whole. Not into the compaction: Codex's (thread/compact/start) takes no input, and
            // Claude Code's /compact only instructions for its summary, which would keep a summary of them at best.
            sessionId: (id, canFork) => {
                thread = id;
                this.session.setBackendSession(provider, id, this.session.backends.get(provider)?.synced ?? resume.synced, place, undefined, canFork);
            },
            limits: (limits, partial, full) => this.emit({ type: "limits", limits, partial, ...(full ? { full } : {}) }),
            emitSession: (e) => this.sessionEvent(e, hostAccount, provider, thread),
        };
        const sink: TurnSink = {
            emit: (e) => {
                // The CLI saying it compacted: this compaction's own rule (compact_end) says so.
                if (e.type === "notice" && e.data?.compacted) return;
                // Its commands too: listed as it reopened, they'd not be listed again.
                if (e.type === "notice" || e.type === "retry" || e.type === "limits" || e.type === "cli_commands") this.emit(e);
            },
            drainQueued: () => [],
        };
        this.backendsUsed.add(backend);
        await loadAgentSecrets(this.model.provider);
        const r = await backend.compact({ ...this.backendTurn(opts.signal, session, sink), resumeId: resume.id, forkSession: resume.fork, instructions: opts.instructions });
        this.stopUnanswered = Boolean(r.unanswered);
        if (r.reason === "aborted") throw new ProviderError("aborted");
        if (r.reason === "error") throw new Error(r.error ?? "Compaction failed");
        this.contextTokens = 0;
        this.cache = undefined;
        this.emit({ type: "compact_end", summary: "", ...(opts.idle ? { idle: true } : {}) });
        if (ownHooks && !this.o.isSubagent) void this.hooks("PostCompact", { trigger: opts.auto ? "auto" : "manual", compact_summary: "" });
        // Claude Code runs SessionStart (compact) itself (backendOwnedHooks); Cavvy runs it for Codex, and the memory files' InstructionsLoaded on both.
        if (!this.o.isSubagent) void (baseCli(provider) === "claude-code" ? instructionsLoadedHooks(this.o.settings(), this.session, "compact", this.state.cwd, (msg, level = "warn") => this.emit({ type: "notice", level, message: msg }), this.hookServices()) : this.compacted());
        return true;
    }

    /** After compaction, as in Claude Code: SessionStart (source compact) and the memory files' InstructionsLoaded; their context goes with the next prompt. */
    private compacted(): Promise<void> {
        return sessionStartHooks(this.o.settings(), this.session, "compact", this.state.cwd, (msg, level = "warn") => this.emit({ type: "notice", level, message: msg }), this.hookServices(), { model: modelRef(this.model) });
    }

    /** When each sign-in was last pointed to, so a command run again and again doesn't bring the same news each time. */
    private signInPointed = new Map<string, number>();

    /**
     * What Cavvy's own Bash appends to a failed command (src/tools/bash.ts), for an agent CLI whose shell Cavvy only
     * watches: a wake that joins the turn (or starts one, if the CLI has already ended it by telling the user to sign in).
     */
    private pointToSignIn(recipe: SignInRecipe) {
        if (!this.state.wakes || !this.serverTools.some((t) => t.name === "request_sign_in")) return;
        const now = Date.now();
        if (now - (this.signInPointed.get(recipe.id) ?? 0) < 10 * 60_000) return;
        this.signInPointed.set(recipe.id, now);
        this.state.wakes.push({ source: "sign-in", key: `sign-in-hint:${recipe.id}`, label: `${recipe.name} isn't signed in`, text: `A command just said ${recipe.name} isn't signed in. Ask the user to sign in: call request_sign_in with target "${recipe.id}", then run the command again. Don't tell them to run a login command themselves.` });
    }

    /** What the agent asked the user to sign in to in this turn: their answer stands for the turn. */
    private askedSignIns = new Set<string>();

    /**
     * A command in this turn said one of these isn't signed in, and the agent hasn't asked the user about it. Whether
     * an agent asks is its own choice (one told "not now" earlier may never ask again); when the turn ends with this
     * still set, the host puts the sign-in in front of the user itself.
     */
    signedOutUnasked?: { target: string; name: string };

    /**
     * The sign-in a command's output says is missing, if it ran that CLI. Whether or not the call counts as failed
     * when its status may not be the CLI's own: agents end a command with `; echo "exit=$?"` or pipe it into tail.
     */
    private sawSignedOut(command: unknown, output: string, failed: boolean): SignInRecipe | undefined {
        if (typeof command !== "string" || this.o.isSubagent || this.oneShot) return undefined;
        const recipe = signedOutIn(output, signInRecipes(this.o.settings().signIns), command, failed);
        if (recipe && !this.askedSignIns.has(recipe.id)) this.signedOutUnasked = { target: recipe.id, name: recipe.name };
        return recipe;
    }

    /** The agent asked the user to sign in to `target`: however that ended, nothing more is asked about it this turn. */
    private askedToSignIn(target: unknown) {
        const asked = findRecipe(String(target ?? ""), signInRecipes(this.o.settings().signIns));
        if (!asked) return;
        this.askedSignIns.add(asked.id);
        this.signInPointed.set(asked.id, Date.now());
        if (this.signedOutUnasked?.target === asked.id) this.signedOutUnasked = undefined;
    }

    /**
     * Backend tool calls use Cavvy's tool (when there is one) for titles
     * and rendering. Their output is redacted here, as Cavvy's own tools
     * redact theirs (keys in a file the backend read, say).
     */
    private emitFromBackend(e: AgentEvent, provider: string, hostAccount: string, thread?: string, refused?: Set<string>) {
        // The event itself only names the CLI (and a clear has no name).
        // Check the exact instance, account and native thread of the source.
        if (e.type === "goal") {
            if (this.disposed || provider !== this.model.provider || hostAccount !== this.session.accountId(provider)) return;
            if (thread && this.session.backends.get(provider)?.id !== thread) return;
        }
        if (e.type === "text" || e.type === "thinking" || e.type === "tool_call_start" || e.type === "tool_start") this.modelTookPrompt = true;
        // Tools' results go back to the model in its next request: the cache is read from about now.
        if (e.type === "tool_end") this.backendRequestAt = Date.now();
        e = shownBackendEvent(e, refused);
        this.noteServedCall(e, this.servedMain);
        // The CLI's own to-do list (Claude Code's TodoWrite, Antigravity's steps): the session's steps, as Cavvy's own TodoWrite's are.
        if (e.type === "tool_end" && e.call.name === "TodoWrite" && !e.result.isError) {
            const todos = todoItems((e.call.input as { todos?: unknown } | undefined)?.todos);
            if (todos) this.state.todos = todos;
        }
        // A command of the CLI's own whose output says something isn't signed in: Cavvy can't add to what its model read, so the pointer follows as news.
        if (e.type === "tool_end" && e.call.name === `mcp__${MCP_SERVER_NAME}__request_sign_in`) this.askedToSignIn((e.call.input as { target?: unknown } | undefined)?.target);
        if (e.type === "tool_end" && e.call.name === "Bash") {
            const recipe = this.sawSignedOut((e.call.input as { command?: unknown } | undefined)?.command, e.result.content, Boolean(e.result.isError));
            if (recipe) this.pointToSignIn(recipe);
        }
        // A suggestion's row is SuggestTask from its first event: its card takes the row's place.
        if (e.type === "tool_call_start" && e.name === SERVED_SUGGEST_NAME && this.findTool(SuggestTaskTool.name)) e = { ...e, name: SuggestTaskTool.name };
        // Cavvy's own tools it served (Monitor for Codex) show as those tools.
        if ((e.type === "tool_start" || e.type === "tool_end") && e.call.name.startsWith(`mcp__${MCP_SERVER_NAME}__`)) {
            const served = e.call.name.slice(`mcp__${MCP_SERVER_NAME}__`.length);
            const input = (e.call.input ?? {}) as Record<string, unknown>;
            const native = nativeMonitorCall(served, input) ?? nativeBrowserCall(served, input) ?? nativeSimulatorCall(served, input) ?? nativeComputerCall(served, input) ?? nativeWorktreeCall(served, input) ?? nativeSessionCall(served, input) ?? nativeSuggestCall(served, input) ?? nativeNoteCall(served, input) ?? nativeServerCall(served, input) ?? nativeGithubCall(served, input);
            const tool = native && this.findTool(native.name);
            if (native && tool) {
                const call = { ...e.call, ...native };
                let title = native.name;
                try {
                    title = tool.title(native.input as any);
                } catch {
                    // keep the name
                }
                e = e.type === "tool_start" ? { ...e, call, title, tool } : { ...e, call, title };
            }
        }
        if (e.type === "tool_start" || e.type === "tool_end") {
            const call = e.call;
            if (call.name === DELEGATE_TOOL && e.type === "tool_start") this.delegateCalls.push({ id: call.id, input: (call.input ?? {}) as Record<string, unknown>, claimed: false });
            else if (call.name === DELEGATE_TOOL) this.delegateCalls = this.delegateCalls.filter((c) => c.id !== call.id);
        }
        const own = e.type === "tool_start" ? (orchestratorTitle(e.call.name, (e.call.input ?? {}) as Record<string, unknown>) ?? secretToolTitle(e.call.name, (e.call.input ?? {}) as Record<string, unknown>) ?? signInToolTitle(e.call.name, (e.call.input ?? {}) as Record<string, unknown>)) : undefined;
        if (own && e.type === "tool_start") e = { ...e, title: own };
        else if (e.type === "tool_end" && e.title) {
            // Retitled at its end (its input only known then): titled as at its start.
            const tool = this.findTool(e.call.name);
            try {
                if (tool) e = { ...e, title: tool.title(e.call.input as any) || e.title };
            } catch {
                // keep the backend's title
            }
        } else if (e.type === "tool_start" && !e.tool) {
            const tool = this.findTool(e.call.name);
            if (tool) {
                let title = e.title;
                try {
                    title = tool.title(e.call.input as any) || title;
                } catch {
                    // keep the backend's title
                }
                e = { ...e, tool, title };
            }
        }
        this.emit(e);
    }

    /**
     * When the backend's latest request went, or a little before: its cache
     * lasts from then (its usage comes at the end of the turn). The CLI reports
     * a request only once it has answered, so what's known is when the turn
     * started, or when tool results last went back: never a reply's end, which
     * for a long reply would be minutes after the cache was read.
     */
    private backendRequestAt?: number;

    /** The backend's context while it works: shown now, with nothing counted (its usage comes at the end of the turn). */
    private recordBackendContext(tokens: number, window?: number) {
        if (window && !this.model.contextWindow) this.model.contextWindow = window;
        if (!tokens || tokens === this.contextTokens) return;
        this.contextTokens = tokens;
        this.emit({ type: "usage", usage: { inputTokens: 0, outputTokens: 0 }, cost: { usd: 0, estimated: false, unknown: false }, contextTokens: tokens });
    }

    private recordBackendUsage(usage: Usage, o: { contextTokens?: number; contextWindow?: number }) {
        if (usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) > 0) this.modelTookPrompt = true;
        const cost = costOf(usage, this.model);
        this.session.recordUsage(modelRef(this.model), usage, cost.usd, cost.unknown);
        // The backend's own figure, over one Cavvy had from the model's name.
        if (o.contextWindow) this.model.contextWindow = o.contextWindow;
        if (o.contextTokens) this.contextTokens = o.contextTokens;
        this.noteCache(usage, this.backendRequestAt ?? Date.now());
        this.lastUsageTotal = this.session.messageCount;
        this.emit({ type: "usage", usage, cost, contextTokens: this.contextTokens });
    }

    /**
     * The user's rules that name one of Cavvy's tools as it's served (mcp__cavvy__*, mcp__cavvy__browser_act): the CLI
     * knows its own rules only. `answered`: nobody is asked here.
     */
    private async authorizeServedTool(name: string, title: string | undefined, input: Record<string, unknown>, signal: AbortSignal, refusal?: () => Promise<string | undefined>, answered = false): Promise<ServerToolResult | undefined> {
        const refuse = (text: string): ServerToolResult => ({ text, isError: true });
        const tool = backendTool(`mcp__${MCP_SERVER_NAME}__${name}`, title);
        // Checked as in the default mode, for its deny rules and the ask rules that name it.
        const decision = this.o.checker.check(tool, input, "default", this.state.cwd);
        if (decision.behavior === "deny") return refuse(decision.reason ?? "Denied by a permission rule.");
        // A denied call is refused as denied, whatever its input; one that can't run isn't asked about.
        const invalid = await refusal?.();
        if (invalid) return refuse(invalid);
        if (signal.aborted) return refuse("Interrupted by user");
        // Nor is one asked about in Bypass.
        if (answered || decision.behavior !== "ask" || !decision.rule || this.inBypass()) return undefined;
        if (!this.o.host.askPermission) return refuse(`Permission to use ${tool.name} was not granted (non-interactive session).`);
        const answer = await this.o.host.askPermission({ tool, input, title: tool.title(input), decision: { ...decision, suggestions: [] }, signal });
        if (signal.aborted) return refuse("Interrupted by user");
        if (!answer.allow) {
            if (!answer.unanswered) this.servedDeclined?.(declinedCall(name, tool.title(input), input), answer.feedback);
            return refuse("The user declined this tool call. Don't retry it; wait for the user to say how to proceed.");
        }
        return undefined;
    }

    private servedCalls = 0;
    /** The backend's calls of the tools Cavvy serves it, by whose they are: its main thread's, or a sub-agent's. */
    private servedMain = new Set<string>();
    private servedSub = new Set<string>();

    /** The main thread's calls of Cavvy's served tools that are under way, as the backend showed them: what a served call with no id of its own is matched to. */
    private servedRunning: { id: string; name: string; input: Record<string, unknown>; claimed: boolean }[] = [];

    /**
     * The backend's own id for a served call that came with none (Claude Code sends none): the call of that tool
     * with those arguments it has under way. What the tool reports while it runs (its steps) then lands on the row
     * the user sees. `wait`: its event may come just after the call.
     */
    private async servedCallId(name: string, input: Record<string, unknown>, wait: boolean): Promise<string | undefined> {
        const same = (a: Record<string, unknown>) => [...new Set([...Object.keys(a), ...Object.keys(input)])].every((k) => JSON.stringify(a[k]) === JSON.stringify(input[k]));
        for (let i = 0; i < (wait ? 40 : 1); i++) {
            const c = this.servedRunning.find((x) => !x.claimed && x.name === name && same(x.input));
            if (c) {
                c.claimed = true;
                return c.id;
            }
            if (wait) await Bun.sleep(50);
        }
        return undefined;
    }

    private noteServedCall(e: AgentEvent, into: Set<string>): void {
        if (e.type === "subagent") return this.noteServedCall(e.event, this.servedSub);
        if (e.type !== "tool_start" && e.type !== "tool_end") return;
        if (into === this.servedMain && e.call.name.startsWith(`mcp__${MCP_SERVER_NAME}__`)) {
            if (e.type === "tool_start") this.servedRunning.push({ id: e.call.id, name: e.call.name, input: (e.call.input ?? {}) as Record<string, unknown>, claimed: false });
            else this.servedRunning = this.servedRunning.filter((c) => c.id !== e.call.id);
        }
        // The session tools' calls by their arguments too: Claude Code sends no call id with them (servedSessionCaller).
        if (servedSessionTool(MCP_SERVER_NAME, e.call.name) || servedSuggestTool(MCP_SERVER_NAME, e.call.name)) {
            if (e.type === "tool_start") this.sessionCalls.push({ id: e.call.id, name: e.call.name, input: (e.call.input ?? {}) as Record<string, unknown>, sub: into === this.servedSub, claimed: false });
            else this.sessionCalls = this.sessionCalls.filter((c) => c.id !== e.call.id);
        }
        if (!e.call.name.startsWith(`mcp__${MCP_SERVER_NAME}__monitor`) && !servedSessionTool(MCP_SERVER_NAME, e.call.name) && !servedSuggestTool(MCP_SERVER_NAME, e.call.name)) return;
        if (e.type === "tool_start") into.add(e.call.id);
        else into.delete(e.call.id);
    }

    /** The backend's calls of the served session tools, by name and arguments, and whose they are (a sub-agent's or not). */
    private sessionCalls: { id: string; name: string; input: Record<string, unknown>; sub: boolean; claimed: boolean }[] = [];

    /**
     * Whose a served session tool's call is, by its id, else by its name and arguments (Claude Code sends no id): "main",
     * "sub" (one of the backend's sub-agents), or undefined when no call of the backend's matches it after a moment.
     */
    private async servedSessionCaller(name: string, input: Record<string, unknown>, callId?: string): Promise<"main" | "sub" | undefined> {
        if (callId) return (await this.fromBackendSubagent(callId)) ? "sub" : this.servedMain.has(callId) ? "main" : undefined;
        const same = (a: Record<string, unknown>) => [...new Set([...Object.keys(a), ...Object.keys(input)])].every((k) => JSON.stringify(a[k]) === JSON.stringify(input[k]));
        const served = `mcp__${MCP_SERVER_NAME}__${name}`;
        for (let i = 0; i < 40; i++) {
            const c = this.sessionCalls.find((x) => !x.claimed && x.name === served && same(x.input));
            if (c) {
                c.claimed = true;
                return c.sub ? "sub" : "main";
            }
            await Bun.sleep(50);
        }
        return undefined;
    }

    /**
     * A suggest_task call's id as the backend has it (the card stands in for that call), and whether a sub-agent made
     * it. Claude Code sends no call id with it: found by its arguments, as the session tools' are. Not found: the main
     * agent's, as far as can be told (it starts nothing either way).
     */
    private async servedSuggestCall(input: Record<string, unknown>, callId?: string): Promise<{ sub: boolean; id?: string }> {
        if (callId) return { sub: await this.fromBackendSubagent(callId), id: callId };
        const same = (a: Record<string, unknown>) => [...new Set([...Object.keys(a), ...Object.keys(input)])].every((k) => JSON.stringify(a[k]) === JSON.stringify(input[k]));
        for (let i = 0; i < 40; i++) {
            const c = this.sessionCalls.find((x) => !x.claimed && x.name === SERVED_SUGGEST_NAME && same(x.input));
            if (c) {
                c.claimed = true;
                return { sub: c.sub, id: c.id };
            }
            await Bun.sleep(50);
        }
        return { sub: false };
    }

    /** A served call one of the backend's sub-agents made. Its event may come just after the call, so this waits a moment for it. */
    private async fromBackendSubagent(callId: string): Promise<boolean> {
        for (let i = 0; i < 40; i++) {
            if (this.servedMain.has(callId)) return false;
            if (this.servedSub.has(callId)) return true;
            await Bun.sleep(50);
        }
        return false;
    }
    /** Ends the backend's running turn: a served call's checks said stop. */
    private stopServedTurn?: () => void;
    /** The user said no to a call of a tool Cavvy serves the backend: noted as its own calls are (noteAsked). */
    private servedDeclined?: Declined;

    /** Why a call's input can't run (its schema, then the tool's own check), before anything asks about it. */
    private async inputRefusal(tool: Tool<any>, input: any, ctx: ToolContext): Promise<string | undefined> {
        const schemaErr = validateInput(tool, input);
        if (schemaErr) return `Invalid input for ${tool.name}: ${schemaErr}`;
        try {
            return (await tool.validate?.(input, ctx)) || undefined;
        } catch (e) {
            return `Validation failed: ${(e as Error).message}`;
        }
    }

    /**
     * A call of one of this machine's tools that another of the user's machines asked for (Engine.lend). It was
     * checked there, under the mode of the session that made it, and its user answered any question in that
     * session: this machine doesn't ask again. Its deny rules and hooks still hold.
     */
    runLent(tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal): Promise<ServerToolResult> {
        return this.runServed(tool, input, signal, { lent: true });
    }

    /** What got a yes when Claude Code or Codex asked about a call of one of Cavvy's tools (servedPermission), until the call comes. */
    private approvedCalls = new ApprovedCalls();
    /** The agent CLIs this session's server was given to, as `cli` in a call's address names them. */
    private callers = new Callers();

    /**
     * One of Cavvy's own tools, called by a backend through Cavvy MCP server. Where the CLI's own mode decides on it
     * (`cli`, cliDecidedName), a call that comes was let through: what's left is what the user set (rules, hooks, Plan
     * mode). Any other CLI's call goes through the same checks as the tool's call from a model Cavvy runs: validation,
     * read-only agents, PreToolUse hooks, rules and mode, the reviewer, the user, the sandbox, PostToolUse hooks. The
     * backend's own event for the call is what the transcript shows.
     */
    private async runServed(tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, from: { callId?: string; cli?: string; lent?: boolean } = {}): Promise<ServerToolResult> {
        const lent = from.lent === true;
        let callId = from.callId;
        // Only the main agent can be woken, so a sub-agent gets no Monitor (Cavvy's sub-agents don't either). Nor can its stop end the main turn.
        if (tool.name === "Monitor" && callId && (await this.fromBackendSubagent(callId))) return { text: "Monitor isn't available to sub-agents: only the main agent can be woken by one.", isError: true };
        // Nor the user's other sessions: a message is from this session, and an answer to it wakes the main agent. Sending
        // and starting also refuse a call that can't be told to be the main agent's.
        if (SESSION_TOOL_NAMES.includes(tool.name)) {
            const caller = await this.servedSessionCaller(servedSessionName(tool.name)!, input, callId);
            if (caller === "sub") return { text: "Other sessions can't be reached from a sub-agent: only the main agent can reach them.", isError: true };
            if (caller === undefined && !isReadOnly(tool, input)) return { text: "Couldn't tell which agent made this call, so it wasn't sent. Only the main agent can send to or start sessions.", isError: true };
        }
        // A suggestion's card is the main agent's to raise, and stands in for the backend's own call (by its id).
        if (tool.name === SuggestTaskTool.name) {
            const c = await this.servedSuggestCall(input, callId);
            if (c.sub) return { text: "Tasks can't be suggested from a sub-agent. Put the problem in your report, with what you saw, and say it's unrelated: the main agent can suggest it.", isError: true };
            // Not matched to the backend's call: an id of its own, never one an earlier card has.
            callId = c.id ?? `suggest-${randomUUID()}`;
        }
        const caller = lent ? undefined : this.callers.get(from.cli);
        let decided = caller ? cliDecidedName(tool.name) : undefined;
        const approved = decided ? this.approvedCalls.take(decided, input, callId) : undefined;
        const yes = approved === "late" ? undefined : approved;
        // Let through by a rule that's gone since (a CLI with background work keeps what it was started with), or by a yes from a while ago: checked here.
        if (approved === "late" || (decided && !yes && caller!.ahead.has(decided) && !allowedAhead(decided, this.o.checker))) decided = undefined;
        // Under the id its card and hooks had.
        callId = yes?.callId ?? callId;
        let asks: Decision | undefined;
        // A rule naming the tool as served is enforced here, before the checks its own name gets.
        const served = cliDecidedName(tool.name) ?? servedBrowserName(tool.name) ?? servedSimulatorName(tool.name) ?? servedComputerName(tool.name) ?? servedWorktreeFor(tool.name) ?? servedSessionName(tool.name) ?? servedSuggestName(tool.name) ?? servedNoteName(tool.name) ?? servedServerName(tool.name) ?? servedGithubName(tool.name) ?? servedThemeName(tool.name);
        if (served) {
            // A rule's deny first; then a call that can't run is refused before a rule asks the user about it (prepare
            // checks it again, cheaply).
            const refused = await this.authorizeServedTool(served, tool.title(input), input, signal, yes ? undefined : () => this.inputRefusal(tool, coerceInput(tool, input), this.toolContext(callId ?? "", signal)), lent || caller !== undefined);
            if (refused) return refused;
            // Claude Code's or Codex's, and a rule by this name asks: on the tool's own card, which shows what it does (prepare).
            const named = caller && !yes && !this.inBypass() ? this.o.checker.check(backendTool(`mcp__${MCP_SERVER_NAME}__${served}`), input, "default", this.state.cwd) : undefined;
            if (named?.behavior === "ask" && named.rule) asks = { ...named, suggestions: [] };
        }
        // Under the backend's own id for the call, so its steps show on that call's row. Waited for only where steps are worth it (a server being set up takes minutes).
        const servedAs = servedServerName(tool.name);
        if (!callId && servedAs) callId = await this.servedCallId(`mcp__${MCP_SERVER_NAME}__${servedAs}`, input, true);
        const call: ToolCallPart = { type: "tool_call", id: callId ?? `${UNNAMED_CALL}${++this.servedCalls}`, name: tool.name, input };
        const prep = await this.prepare(call, signal, tool, { lent, cli: decided !== undefined, recheck: caller !== undefined && decided === undefined && cliDecidedName(tool.name) !== undefined, yes: yes?.input, asks });
        if ("result" in prep) {
            // A no to what a rule by the served name asked about is a no to that call: it can be a background agent's.
            if ((prep.stop && !asks) || this.hookStop) this.stopServedTurn?.();
            return { text: prep.result.content, isError: true };
        }
        // Cancelled while its checks ran (a hook, the reviewer): it doesn't start.
        if (signal.aborted) return { text: "Interrupted by user before this tool ran.", isError: true };
        const context: string[] = [];
        const r = await this.runTool(call, prep.tool, prep.input, signal, prep.auto, prep.sandbox, context);
        if (this.hookStop) this.stopServedTurn?.();
        // What a PostToolUse hook adds goes with the result: it's the backend that reads it.
        return { text: [r.content, ...context].join("\n\n"), isError: r.isError, ...(r.images?.length ? { images: r.images } : {}) };
    }

    /**
     * What becomes of a run_with_secrets call, before its CLI's mode comes in: refused (why), run (an allow rule, or
     * Bypass), or asked about (an ask rule of the user's). None of them: the mode decides. A rule can name the command
     * (Bash) or the tool as it's served.
     */
    private secretsRule(input: Record<string, unknown>): { decision: Decision; refused?: string; runs?: boolean; asks?: boolean } {
        const mode = this.o.mode.get();
        // As in the default mode: it runs outside any sandbox (so auto mode's sandbox rules don't fit it), and modes don't approve it.
        const decision = this.o.checker.check(BashTool, { command: String(input.command ?? "") }, "default", this.state.cwd);
        const named = this.o.checker.check(backendTool(`mcp__${MCP_SERVER_NAME}__run_with_secrets`), input, "default", this.state.cwd);
        if (this.o.readOnly) return { decision, refused: readOnlyRefusal("run_with_secrets") };
        if (mode === "plan") return { decision, refused: "Plan mode is active: run_with_secrets runs nothing until the user approves a plan." };
        for (const d of [named, decision]) if (d.behavior === "deny") return { decision, refused: d.reason ?? "Denied by a permission rule." };
        if (mode === "bypassPermissions") return { decision, runs: true };
        if ([named, decision].some((d) => d.behavior === "ask" && d.rule)) return { decision, asks: true };
        return { decision, runs: decision.behavior === "allow" && Boolean(decision.rule) };
    }

    /** The user's answer to a run_with_secrets command: undefined for yes, else what the model hears (and whether it's their own words). The card shows the command as written, and the secrets' names. */
    private async askSecrets(input: { command: string; description?: string; timeout?: number }, names: string[], decision: Decision, signal: AbortSignal, declined: Declined | undefined, more: Partial<PermissionRequest>): Promise<{ message: string; fromUser?: boolean } | undefined> {
        if (!this.o.host.askPermission) return { message: "Permission to run a command with secrets was not granted (non-interactive session)." };
        const list = names.join(", ");
        const ask = {
            ...decision,
            behavior: "ask" as const,
            reason: `Runs with ${names.length === 1 ? "the secret" : "the secrets"} ${list} in its environment.${decision.behavior === "ask" && decision.reason ? ` ${decision.reason}` : ""}`,
            // Once at a time: an "always" here would also let the agent's own shell run such commands unasked.
            suggestions: [],
            sandbox: undefined,
            needsClassifier: undefined,
        };
        const title = `RunWithSecrets(${list})`;
        const answer = await this.o.host.askPermission({ tool: BashTool, input, title, decision: ask, secrets: names, ...more });
        if (signal.aborted) return { message: "Interrupted by user" };
        if (answer.allow) return undefined;
        const fb = answer.feedback?.trim();
        if (!answer.unanswered) declined?.(declinedCall("RunWithSecrets", title, input), fb);
        if (fb) return { message: `The user declined this command and said:\n${redact(fb)}`, fromUser: true };
        return { message: "The user declined this command. Don't retry it; wait for the user to say how to proceed." };
    }

    /**
     * Claude Code or Codex asks about its run_with_secrets call: its mode wants the user for it, who gets the command to
     * answer. What the call is refused, run or asked about for whatever the mode, the tool sees to when it comes (runWithSecrets).
     */
    private async secretsPermission(req: BackendPermission, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        const { command, secrets, description, timeout } = req.input as { command: string; secrets: string[]; description?: string; timeout?: number };
        if (!this.state.secrets || secretCallError(req.input, this.state.secrets)) return { allow: true };
        const r = this.secretsRule(req.input);
        if (r.refused || r.asks) return { allow: true };
        // A hook of the user's that says ask is theirs to answer, in Bypass too, as is a rule there (usersOwnAsk).
        if ((r.runs && !req.ownBypassAsk && req.hookDecision !== "ask") || req.hookDecision === "allow") return { allow: true };
        const no = await this.askSecrets({ command, description, timeout }, [...new Set(secrets)], r.decision, signal, declined, {
            ...(req.agentLabel || req.asker ? { agentLabel: req.agentLabel ?? req.asker } : {}),
            ...(req.callId ? { callId: req.callId } : {}),
            ...(req.background ? { background: true } : {}),
            signal,
        });
        return no ? { allow: false, ...no, stop: false } : { allow: true };
    }

    /**
     * run_with_secrets: one command with Cavvy's Bash and those secrets. The user typed them in for this, so they're no
     * reason to ask: it goes by the permission mode, as a command of the CLI's own does. Claude Code's and Codex's mode
     * decided on the call before it came (cliDecides, secretsPermission), so past the user's rules it runs. For any other
     * CLI Cavvy asks here where the mode asks about commands: not in Auto or Bypass.
     */
    private async runWithSecrets(o: { command: string; names: string[]; description?: string; timeoutMs?: number; cli?: string }, signal: AbortSignal): Promise<ServerToolResult> {
        const refuse = (text: string): ServerToolResult => ({ text, isError: true });
        const store = this.state.secrets;
        if (!store) return refuse("This session holds no secrets.");
        const input = { command: o.command, description: o.description, timeout: o.timeoutMs };
        const rule = () => this.secretsRule({ ...input, secrets: o.names });
        const r = rule();
        if (r.refused) return refuse(r.refused);
        if (r.asks || (!r.runs && !this.callers.get(o.cli) && this.o.mode.get() !== "auto")) {
            // The signal withdraws the prompt if the CLI cancels the call.
            const no = await this.askSecrets(input, o.names, r.decision, signal, this.servedDeclined, { signal });
            if (no) return refuse(no.message);
            // The mode or the rules may have changed while it was asked: to Plan, where nothing runs.
            const now = rule().refused;
            if (now) return refuse(now);
        }
        // Its own copy of the state: these secrets only, and a cd in it doesn't move the session.
        const state: ToolState = { ...this.state, secrets: store.only(o.names) };
        let ran: ToolResult;
        try {
            ran = await BashTool.run(input, { ...this.toolContext("", signal), state, onProgress: undefined, signInTool: this.o.host.ui.requestSignIn ? "request_sign_in" : undefined });
        } catch (e) {
            ran = { content: signal.aborted ? "Interrupted by user" : `Tool error: ${redact((e as Error).message ?? String(e))}`, isError: true };
        }
        return { text: redact(ran.content), isError: ran.isError };
    }

    /**
     * A CLI's own ask (BackendPermission.native: Antigravity's): the user answers it, with Allow and Deny, and Cavvy's
     * rules, mode and hooks decide none of it. Only a read-only agent of Cavvy's stays read-only, as it was asked to.
     */
    private async nativePermission(req: BackendPermission, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        const tool = this.findTool(req.toolName) ?? backendTool(req.toolName, req.title, req.readOnly);
        const input = req.input;
        if (this.o.readOnly) {
            const reads = tool.category === "read" || tool.category === "network" || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? "")));
            if (!reads) return { allow: false, message: readOnlyRefusal(tool.name, String(input.command ?? "")), stop: false };
        }
        if (!this.o.host.askPermission) return { allow: false, message: `Permission to use ${tool.name} was not granted (non-interactive session).`, stop: false };
        let title = req.title ?? tool.name;
        try {
            title = tool.title(input as any) || title;
        } catch {
            // keep the backend's title
        }
        let preview = req.preview;
        if (!preview) {
            try {
                preview = await tool.preview?.(input, this.toolContext("", signal));
            } catch {
                // preview is optional
            }
        }
        const answer = await this.o.host.askPermission({
            tool,
            input,
            title,
            decision: { behavior: "ask", ...(req.reason ? { reason: req.reason } : {}) },
            preview: oneLineSummary(preview),
            ...(req.agentLabel ? { agentLabel: req.agentLabel } : {}),
            ...(req.callId ? { callId: req.callId } : {}),
            ...(req.background ? { background: true, signal } : req.signal ? { signal } : {}),
        });
        if (signal.aborted) return { allow: false, message: "Interrupted by user", stop: true };
        if (answer.allow) return { allow: true };
        const fb = answer.feedback?.trim();
        if (!answer.unanswered) declined?.(declinedCall(tool.name, title, input), fb, req.reason);
        if (fb) return { allow: false, message: toolRefusal(redact(fb)), stop: false, fromUser: true };
        return { allow: false, message: toolRefusal(), stop: true };
    }

    /**
     * A PermissionRequest hook approved other input than the backend asked about: it goes back to the
     * backend to run (Claude Code takes it; Codex refuses it), once it passes what the original had to.
     */
    private rewrittenByHook(tool: Tool<any>, raw: Record<string, unknown>, mode: PermissionMode, cwd: string): PermissionAnswer {
        const own = this.findTool(tool.name);
        const input = own ? coerceInput(own, raw) : raw;
        const invalid = own ? validateInput(own, input) : undefined;
        if (invalid) return { allow: false, message: `A PermissionRequest hook changed the input to something invalid: ${invalid}`, stop: false };
        if (this.o.readOnly) {
            const reads = tool.category === "read" || tool.category === "network" || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? "")));
            if (!reads) return { allow: false, message: readOnlyRefusal(tool.name, String(input.command ?? "")), stop: false };
        }
        const d = this.o.checker.check(tool, input, mode, cwd, { cli: true });
        if (d.behavior === "deny") return { allow: false, message: d.reason ?? "Denied by a permission rule.", stop: false };
        return { allow: true, updatedInput: input };
    }

    /**
     * A permission prompt from the backend. Its own permission system decided
     * to ask; Cavvy's rules then apply: deny rules (and Cavvy's
     * protected files) refuse it, an explicit allow rule approves it, and
     * anything else goes to the user. Cavvy's mode defaults never
     * approve on the user's behalf what the backend wanted confirmed, except
     * where the ask says nothing of its own: Codex asking about every command,
     * or a read-only agent asking because of Cavvy's own rule. There a
     * read-only command Cavvy would run for its own models runs. A CLI's own
     * ask (native) goes to the user as it is (nativePermission).
     */
    private async backendPermission(req: BackendPermission, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        if (req.native) return this.nativePermission(req, signal, declined);
        // Cavvy's, not a server of the user's by that name (a sub-agent gets none of Cavvy's).
        if (req.toolName === `mcp__${MCP_SERVER_NAME}__run_with_secrets` && this.serverTools.some((t) => t.name === "run_with_secrets")) return this.secretsPermission(req, signal, declined);
        const served = req.toolName.startsWith(`mcp__${MCP_SERVER_NAME}__`) ? req.toolName.slice(`mcp__${MCP_SERVER_NAME}__`.length) : "";
        const ours = this.serverTools.some((t) => t.name === served) ? cliDecidedTool(served) : undefined;
        if (ours) return this.servedPermission(served, ours, req, signal, declined);
        const tool = this.findTool(req.toolName) ?? backendTool(req.toolName, req.title, req.readOnly);
        // One of Cavvy's agents Claude Code runs: its own permissionMode, as when Cavvy runs it.
        const own = req.agentType ? this.nativeDefs.get(req.agentType) : undefined;
        // A read-only agent in a session in Bypass: the user isn't asked there, so what it reads is checked as the session's own
        // calls are, in another folder or over the network too (the session itself runs anything there unasked).
        const bypass = Boolean(this.o.readOnly) && this.o.sessionMode?.() === "bypassPermissions";
        const input = req.input;
        const mode = bypass ? "bypassPermissions" : childMode(req.asMode ?? this.o.mode.get(), own?.permissionMode);
        // In Bypass, where a command the backend runs in another folder isn't asked about, it's checked as run from that folder.
        const cwd = mode === "bypassPermissions" && req.elsewhere ? req.elsewhere : (this.runningIn ?? this.state.cwd);
        // One the mode doesn't decide: deny rules and Cavvy's protections only, as bypass checks them.
        if (req.exempt) {
            const d = this.o.checker.check(tool, input, "bypassPermissions", cwd, { memoryDir: this.o.memoryDir });
            if (d.behavior === "deny") return { allow: false, message: d.reason ?? "Denied by a permission rule.", stop: false };
            // Its own plan file is under its home, which configures it, but is no configuration itself.
            const plan = req.planFile !== undefined && req.planFile === input.file_path;
            const config = tool.category === "edit" && !plan && this.o.checker.check(tool, input, "default", cwd, { memoryDir: this.o.memoryDir }).config;
            if (d.behavior === "allow" && !config) return { allow: true };
        }
        // A read-only agent (explore) on a backend: reads, searches and read-only commands only.
        if (this.o.readOnly) {
            const reads = !req.widens && (tool.category === "read" || tool.category === "network" || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? ""))));
            if (!reads) return { allow: false, message: readOnlyRefusal(tool.name, String(input.command ?? ""), req.widens ? "it asks for more access than the sandbox gives" : undefined), stop: false };
        }
        // The CLI's own mode decided this needs the user. Not for a read-only agent: Cavvy has it ask (its own rule).
        const ownMode = req.ownMode === true && !this.o.readOnly;
        // Approved without asking: by an allow rule, an action the user allowed for the session, or an edit Cavvy's mode
        // approves (accept edits: inside the workspace), unless the CLI's own mode decided it needs the user.
        const approves = (d: Decision) => d.behavior === "allow" && (Boolean(d.rule) || d.remembered === true || (tool.category === "edit" && !ownMode));
        const asCli = { memoryDir: this.o.memoryDir, cli: true };
        let decision = this.o.checker.check(tool, input, mode, cwd, asCli);
        let ruled = approves(decision);
        for (const p of req.otherPaths ?? []) {
            if (decision.behavior === "deny") break;
            const d = this.o.checker.check(tool, { ...input, file_path: p }, mode, cwd, asCli);
            if (d.behavior === "deny") decision = d;
            else if (!approves(d)) ruled = false;
        }
        // In Bypass nothing is asked about, whatever the backend wanted confirmed: past the deny rules (and, for a read-only
        // agent, the read-only check above), it runs.
        // Not what Claude Code asks about there because a hook or a rule of the user's says to.
        if (mode === "bypassPermissions" && decision.behavior === "allow" && !req.ownBypassAsk) ruled = true;
        const command = tool.name === "Bash" ? String(input.command ?? "") : "";
        // Allowed as read-only by the checker: no ask rule, nothing with credentials, not left to a sandbox.
        const saysNothing = (req.asksAlways ?? this.o.readOnly) && !ownMode;
        if (command && saysNothing && decision.behavior === "allow" && !decision.sandbox && isReadOnlyCommand(command)) ruled = true;
        // Likewise a read, search or listing (or a to-do list) Cavvy would let its own models do without asking.
        if (req.asksAlways && !ownMode && decision.behavior === "allow" && (tool.category === "read" || tool.category === "meta" || tool.name === "WebSearch")) ruled = true;
        if (req.widens) {
            // More access for the backend's sandbox: never in plan mode, never past a deny rule or into Cavvy's credential
            // store, and asked about in every mode but bypass (which gives the CLI everything anyway).
            if (mode === "plan") return { allow: false, message: "Plan mode is active: no extra permissions until the user approves a plan.", stop: false };
            const deny = this.o.settings().permissions?.deny ?? [];
            const access: ["read" | "write", string[]][] = [
                ["read", req.widens.read],
                ["write", req.widens.write],
            ];
            for (const [kind, list] of access) {
                for (const p of list) {
                    const abs = expandPath(p, cwd);
                    const rule = deniedWithin(deny, abs, this.state.projectRoot, kind);
                    if (rule) return { allow: false, message: `Denied: the permission rule ${rule} covers ${abs}.`, stop: false };
                    if (this.o.checker.isProtectedArea(abs)) return { allow: false, message: `Denied: ${abs} holds Cavvy's credential store.`, stop: false };
                }
            }
            // Asked about, but in Bypass (Codex can keep an earlier mode's policy until its turn ends).
            ruled = mode === "bypassPermissions" && decision.behavior === "allow";
        }
        if (decision.behavior === "deny") return { allow: false, message: decision.reason ?? "Denied by a permission rule.", stop: false };
        let title = req.title ?? tool.name;
        try {
            title = tool.title(input as any) || title;
        } catch {
            // keep the backend's title
        }
        // Bypass: whatever an agent CLI (or its sub-agent) still asks about runs (above), as in the CLI's own bypass mode,
        // where it asks about nothing. Deny rules and Cavvy's credential store refused it above (extra sandbox access too).
        // Codex and Grok told to ask only so PreToolUse hooks see the call (hooksOnly): the mode decides, as it would have.
        if (req.hooksOnly && decision.behavior === "allow") ruled = true;
        // But what an agent CLI asks about in Bypass that is catastrophic (rm -rf ~, mkfs; on a server, a push to the
        // default branch) reaches the user, whatever else allowed it.
        const guarded = mode === "bypassPermissions" && decision.behavior === "allow" ? this.o.checker.bypassGuard(tool, input, cwd) : undefined;
        if (guarded) {
            decision = guarded;
            ruled = false;
        }
        // A PreToolUse hook that asks wants the user, whatever the rules say. So does a command in another folder
        // (Grok), but for a read-only agent in a session in Bypass.
        if (req.hookDecision === "ask" || (req.elsewhere && mode !== "bypassPermissions")) ruled = false;
        if (ruled) return { allow: true };
        // A PreToolUse hook approved it: as for Cavvy's own tools, past everything but deny rules and dangerous commands.
        if (req.hookDecision === "allow" && !decision.dangerous) return { allow: true };
        return this.askForBackend(req, { tool, input, title, decision, mode, cwd }, signal, declined);
    }

    /**
     * Claude Code or Codex asks about a call of one of Cavvy's tools: its mode wants the user for it. They see it as the
     * same tool called by a model Cavvy runs, and the call that follows is the one they saw (approvedCalls).
     */
    private async servedPermission(name: string, tool: Tool<any>, req: BackendPermission, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        const refuse = (message: string): PermissionAnswer => ({ allow: false, message, stop: false });
        const cwd = this.state.cwd;
        const mode = this.o.mode.get();
        // Refused when it comes too (runServed): nobody is asked about it.
        if ((req.asker || req.agentLabel || req.agentType) && (tool.name === "Monitor" || SESSION_TOOL_NAMES.includes(tool.name))) return refuse("That isn't available to sub-agents: only the main agent can do it.");
        let input = coerceInput(tool, req.input);
        // By either of its names.
        const named = this.o.checker.check(backendTool(req.toolName), input, "default", cwd);
        if (named.behavior === "deny") return refuse(named.reason ?? "Denied by a permission rule.");
        // Settled already, as a hook the CLI ran itself asked about it.
        if (req.callId && this.approvedCalls.has(name, req.input, req.callId)) return { allow: true };
        const callId = req.callId ?? `${UNNAMED_CALL}${++this.servedCalls}`;
        // One that can't run isn't asked about (and an app's rules go by what this finds it to be).
        const invalid = await this.inputRefusal(tool, input, this.toolContext(callId, signal));
        if (invalid) return refuse(invalid);
        // Their hooks speak before the card, as before any of the CLI's own, and not again when the call comes (`yes` in prepare).
        let hooked = req.hookDecision;
        if (this.o.settings().hooks?.PreToolUse?.length) {
            const h = await this.hooks("PreToolUse", { tool_name: tool.name, tool_input: input, tool_use_id: callId }, signal);
            if (h?.stop) return { allow: false, message: `Stopped by PreToolUse hook: ${h.stop}`, stop: true };
            if (h?.blocked) return refuse(`Blocked by PreToolUse hook: ${h.blocked}`);
            if (h?.decision === "deny") return refuse(`Denied by PreToolUse hook${h.reason ? `: ${h.reason}` : ""}`);
            hooked = h?.decision ?? hooked;
            if (h?.updatedInput) {
                input = coerceInput(tool, h.updatedInput);
                const err = await this.inputRefusal(tool, input, this.toolContext(callId, signal));
                if (err) return refuse(`A PreToolUse hook changed the input to something invalid: ${err}`);
            }
        }
        const own = this.o.checker.check(tool, input, mode === "plan" ? "plan" : "default", cwd);
        if (own.behavior === "deny") return refuse(own.reason ?? "Denied by a permission rule.");
        // The call that follows is this one, whatever a hook made of it.
        const approve = (as: Record<string, unknown>, mode?: PermissionMode): PermissionAnswer => {
            this.approvedCalls.add(name, req.input, { input: as, callId, background: req.background });
            return { allow: true, mode };
        };
        // A rule or a hook of the user's that says ask is theirs to answer, in Bypass too (usersOwnAsk).
        const asks = hooked === "ask" || req.ownBypassAsk === true || [named, own].some((d) => d.behavior === "ask" && d.rule);
        if (!asks && (mode === "bypassPermissions" || named.behavior === "allow" || own.behavior === "allow" || (hooked === "allow" && !own.dangerous))) return approve(input);
        const decision: Decision = named.behavior === "ask" && named.rule ? { ...named, suggestions: [] } : own;
        let title = tool.name;
        try {
            title = tool.title(input);
        } catch {
            // keep its name
        }
        // Why the CLI asks says nothing in the modes that ask about every call.
        const a = await this.askForBackend({ ...req, reason: mode === "auto" ? req.reason : undefined }, { tool, input, title, decision, mode, cwd, callId }, signal, declined);
        if (!a.allow || !a.updatedInput) return a.allow ? approve(input, a.mode) : a;
        // A PermissionRequest hook's: checked as the call it now is (an app's rules go by what this finds it to be).
        const err = await this.inputRefusal(tool, a.updatedInput, this.toolContext(callId, signal));
        if (err) return refuse(`A PermissionRequest hook changed the input to something invalid: ${err}`);
        const again = this.o.checker.check(tool, a.updatedInput, "default", cwd);
        return again.behavior === "deny" ? refuse(again.reason ?? "Denied by a permission rule.") : approve(a.updatedInput, a.mode);
    }

    /** What a backend asks about, past what decides it without the user: a PermissionRequest hook, then the user. */
    private async askForBackend(req: BackendPermission, o: { tool: Tool<any>; input: Record<string, unknown>; title: string; decision: Decision; mode: PermissionMode; cwd: string; callId?: string }, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        const { tool, input, title, decision, mode, cwd } = o;
        const command = tool.name === "Bash" ? String(input.command ?? "") : "";
        if (this.o.settings().hooks?.PermissionRequest?.length) {
            const h = await this.hooks("PermissionRequest", { tool_name: tool.name, tool_input: input, ...(tool.category === "mcp" ? { mcp_server: mcpServerOf(tool.name) } : {}) }, signal);
            // continue: false ends the turn whatever the hook decided, as on every event.
            if (h?.stop) return { allow: false, message: `Stopped by PermissionRequest hook: ${h.stop}`, stop: true };
            if (h?.permission?.behavior === "allow") return h.updatedInput ? this.rewrittenByHook(tool, h.updatedInput, mode, cwd) : { allow: true };
            if (h?.permission?.behavior === "deny") return { allow: false, message: h.permission.message || "Denied by a PermissionRequest hook.", stop: Boolean(h.permission.interrupt) };
        }
        if (!this.o.host.askPermission) {
            return { allow: false, message: `Permission to use ${tool.name} was not granted (non-interactive session). ${req.reason ?? ""} Allow it with --allowedTools, a permission rule, or --permission-mode.`.replace(/\s+/g, " ").trim(), stop: false };
        }
        let preview = req.preview;
        if (!preview) {
            try {
                preview = await tool.preview?.(input, this.toolContext(o.callId ?? "", signal));
            } catch {
                // preview is optional
            }
        }
        preview = oneLineSummary(preview);
        const ask = {
            // A call the backend gave only part of: nothing to allow for the session, or always.
            ...(req.incomplete ? { ...decision, grant: undefined, offerAcceptEdits: false } : this.o.checker.withGrant(tool, input, decision, cwd)),
            behavior: "ask" as const,
            reason: decision.behavior === "ask" ? (decision.reason ?? req.reason) : req.reason,
            suggestions: req.incomplete ? [] : (decision.suggestions ?? (command ? workingBashRules(command) : tool.category === "mcp" ? [tool.name] : undefined)),
            sandbox: undefined,
            needsClassifier: undefined,
        };
        const answer = await this.o.host.askPermission({ tool, input, title, decision: ask, preview, ...(req.agentLabel || req.asker ? { agentLabel: req.agentLabel ?? req.asker } : {}), ...(req.callId ? { callId: req.callId } : {}), ...(req.background ? { background: true, signal } : req.signal ? { signal } : {}) });
        if (signal.aborted) return { allow: false, message: "Interrupted by user", stop: true };
        if (answer.setMode) this.o.mode.set(answer.setMode);
        if (answer.rules?.length) {
            this.o.checker.sessionAllow.push(...answer.rules);
            if (answer.scope && answer.scope !== "session") this.o.host.saveRules?.(answer.rules, answer.scope);
        }
        if (answer.allow) {
            const grant = answer.grant ? ask.grant : undefined;
            // "Allow once" covers this call; with a grant, so does the rest of the session. A yes to part of a call
            // isn't one to the next call that looks the same, even for the session.
            if (!req.incomplete) this.o.checker.approve(tool, input, cwd, { sandbox: decision.sandbox, grant });
            if (grant) this.o.checker.applyGrant(grant);
            return { allow: true, mode: answer.setMode };
        }
        const fb = answer.feedback?.trim();
        // With what it said it's for: the access Codex asks for is named there alone.
        if (!answer.unanswered) declined?.(declinedCall(tool.name, title, input), fb, req.reason);
        if (fb) return { allow: false, message: toolRefusal(redact(fb)), stop: false, fromUser: true };
        return { allow: false, message: toolRefusal(), stop: true };
    }

    // -----------------------------------------------------------------------
    // Tools

    /** The session is in Bypass (a read-only agent's own mode is another: `sessionMode`): nothing is asked about. */
    private inBypass(): boolean {
        return (this.o.sessionMode?.() ?? this.o.mode.get()) === "bypassPermissions";
    }

    private findTool(name: string): Tool<any> | undefined {
        return this.tools.find((t) => t.name === name);
    }

    /** The lender's mode each call of a lent tool was decided under (prepare), for as long as the call is. */
    private lentDecided = new WeakMap<ToolCallPart, PermissionMode>();

    /** The calls an agent CLI's own mode decided on (prepare): what they do says so (ToolContext.cliDecided). */
    private cliDecidedCalls = new WeakSet<ToolCallPart>();

    private toolContext(callId: string, signal: AbortSignal, sandbox?: Sandbox): ToolContext {
        return {
            callId: callId || undefined,
            sandbox,
            state: this.state,
            settings: this.o.settings(),
            signal,
            mode: () => this.o.mode.get(),
            setMode: (m) => {
                const from = this.o.mode.get();
                this.o.mode.set(m);
                // ExitPlanMode reports the change in its own result: the model knows the mode now.
                if (from !== "plan") this.noteModeChange(from, m);
                else this.pendingReminders = this.pendingReminders.filter((r) => r.kind !== "mode");
            },
            onProgress: (text) => this.emit({ type: "tool_progress", id: callId, text }),
            ui: this.o.host.ui,
            // A sub-agent has no way to ask the user: its parent hears what's signed out from its report.
            signInTool: this.o.isSubagent || !this.o.host.ui.requestSignIn ? undefined : "RequestSignIn",
            // Only the session's own agent can be woken: a sub-agent's turn ends with its task.
            wakes: this.o.isSubagent ? undefined : this.state.wakes,
            hidden: (toolName, abs) => this.o.checker.hiddenFromSearch(toolName, abs),
            runSubagent: this.o.isSubagent ? undefined : (opts, sig) => this.runSubagent(callId, opts, sig),
            taskStatus: this.o.isSubagent ? undefined : (id, ms, sig) => this.taskStatus(id, ms, sig),
            listModels: this.o.isSubagent ? undefined : (opts, sig) => catalog(this.state.projectRoot, { ...opts, projectAgents: this.projectTrusted(), listings: this.o.listings?.(), current: modelRef(this.model), signal: sig }),
            webSearch: this.o.helpers?.webSearch,
            sample: this.o.helpers?.sample,
            summarize: this.o.helpers?.complete
                ? (content, prompt, sig) =>
                      this.o.helpers!.complete!(
                          "You extract information from web pages. Answer the request using only the page content provided. Be concise; quote exact values, code and URLs where relevant.",
                          `Request: ${prompt}\n\nPage content:\n${content}`,
                          sig,
                      )
                : undefined,
        };
    }

    private concurrent(tool: Tool<any> | undefined, input: unknown): boolean {
        if (!tool) return true;
        if (tool.name === "Task") return true;
        try {
            return isReadOnly(tool, input);
        } catch {
            return false;
        }
    }

    private async executeTools(calls: ToolCallPart[], signal: AbortSignal): Promise<{ results: ToolResultPart[]; denied: boolean }> {
        const results = new Map<string, ToolResultPart>();
        let denied = false;
        let i = 0;
        while (i < calls.length) {
            // A batch: consecutive concurrency-safe calls, or a single other call.
            const batch: ToolCallPart[] = [];
            const first = calls[i]!;
            if (this.concurrent(this.findTool(first.name), first.input)) {
                while (i < calls.length && this.concurrent(this.findTool(calls[i]!.name), calls[i]!.input)) batch.push(calls[i++]!);
            } else batch.push(calls[i++]!);

            const approved: { call: ToolCallPart; tool: Tool<any>; input: any; auto?: string; sandbox?: boolean }[] = [];
            for (const call of batch) {
                // A hook's continue:false ends the turn here, so later calls in the reply don't run.
                if (denied || signal.aborted || this.hookStop) break;
                const prep = await this.prepare(call, signal);
                if ("result" in prep) {
                    results.set(call.id, prep.result);
                    if (prep.stop) denied = true;
                } else approved.push({ call, ...prep });
            }
            if (signal.aborted) break;
            await Promise.all(approved.map(async (a) => results.set(a.call.id, await this.runTool(a.call, a.tool, a.input, signal, a.auto, a.sandbox))));
            if (denied || signal.aborted || this.hookStop) break;
        }
        const out: ToolResultPart[] = calls.map(
            (c) =>
                results.get(c.id) ?? {
                    type: "tool_result",
                    toolCallId: c.id,
                    toolName: c.name,
                    content: signal.aborted
                        ? "Interrupted by user before this tool ran."
                        : this.hookStop
                          ? `Not run: a hook stopped the turn (${this.hookStop}).`
                          : "Not run: the user rejected an earlier tool call in this batch.",
                    isError: true,
                },
        );
        return { results: out, denied };
    }

    private errorResult(call: ToolCallPart, content: string, display?: ToolDisplay, quiet = false): ToolResultPart {
        const r: ToolResult = { content, isError: true, display };
        if (!quiet) this.emit({ type: "tool_end", call, result: r, durationMs: 0 });
        return { type: "tool_result", toolCallId: call.id, toolName: call.name, content, isError: true };
    }

    /**
     * Validate and get permission. Either an approved job or a ready result.
     * `served`: the tool, for a call a backend made through Cavvy MCP server (it shows as the backend's own tool call).
     * `by.cli`: that CLI's own mode let the call through; `by.yes`: it asked, and this input got the yes; `by.asks`: a
     * rule that names the tool as it's served asks.
     */
    private async prepare(
        call: ToolCallPart,
        signal: AbortSignal,
        served?: Tool<any>,
        by: { lent?: boolean; cli?: boolean; recheck?: boolean; yes?: Record<string, unknown>; asks?: Decision } = {},
    ): Promise<{ tool: Tool<any>; input: any; auto?: string; sandbox?: boolean } | { result: ToolResultPart; stop?: boolean }> {
        const quiet = Boolean(served);
        const tool = served ?? this.findTool(call.name);
        if (!tool) {
            if (!quiet) this.emit({ type: "tool_start", call, title: call.name });
            return { result: this.errorResult(call, `No such tool: ${call.name}. Available tools: ${this.tools.map((t) => t.name).join(", ")}`, undefined, quiet) };
        }
        // What was said yes to as the CLI asked, as it is: the card's details (a merge's commit) are kept by it.
        const yes = by.yes !== undefined;
        let cliDecided = by.cli === true;
        // The CLI's mode decided on another call than this, or not at all: Cavvy's does, its reviewer included.
        let recheck = by.recheck === true;
        let input: any = by.yes ?? coerceInput(tool, call.input ?? {});
        const titled = () => {
            try {
                return tool.title(input);
            } catch {
                return call.name;
            }
        };
        let title = titled();
        if (!quiet) this.emit({ type: "tool_start", call, title, tool });

        const ctx = this.toolContext(call.id, signal);
        // Not one that got a yes: it was checked then, and its app is the one on the card, whatever its name means by now.
        const invalid = yes ? undefined : await this.inputRefusal(tool, input, ctx);
        if (invalid) return { result: this.errorResult(call, invalid, undefined, quiet) };

        // Read-only agents (explore) never change anything, whatever a hook later rewrites the call into.
        const writes = (input: any) => this.o.readOnly && (tool.category === "edit" || (isShellTool(tool.name) && !isReadOnlyCommand(String(input.command ?? ""))) || (tool.category === "mcp" && !isReadOnly(tool, input)));
        if (writes(input)) return { result: this.errorResult(call, readOnlyRefusal(tool.name, String(input.command ?? "")), undefined, quiet) };

        const settings = this.o.settings();
        let hookDecision: "allow" | "deny" | "ask" | undefined;
        if (settings.hooks?.PreToolUse?.length && !yes) {
            const h = await this.hooks("PreToolUse", { tool_name: tool.name, tool_input: input, tool_use_id: call.id }, signal);
            if (this.hookStop) return { result: this.errorResult(call, `Stopped by PreToolUse hook: ${this.hookStop}`, undefined, quiet) };
            if (h?.blocked) return { result: this.errorResult(call, `Blocked by PreToolUse hook: ${h.blocked}`, undefined, quiet) };
            hookDecision = h?.decision;
            if (hookDecision === "deny") return { result: this.errorResult(call, `Denied by PreToolUse hook${h?.reason ? `: ${h.reason}` : ""}`, undefined, quiet) };
            if (h?.updatedInput) {
                // The hook's input replaces the model's, and is checked like it.
                input = coerceInput(tool, h.updatedInput);
                title = titled();
                // Not the call the CLI's mode decided on.
                if (cliDecided && !this.inBypass()) [cliDecided, recheck] = [false, true];
                // An app's rules go by what its name is found to be (the tool's own check), so it's looked up again.
                const err = isComputerTool(tool.name) ? await this.inputRefusal(tool, input, ctx) : validateInput(tool, input);
                if (err) return { result: this.errorResult(call, `A PreToolUse hook changed the input to something invalid: ${err}`, undefined, quiet) };
                if (writes(input)) return { result: this.errorResult(call, readOnlyRefusal(tool.name, String(input.command ?? "")), undefined, quiet) };
            }
        }

        // A tool another machine lends: no freer than that machine's own default (tools/lent.ts).
        const lender = lentMode(tool.name, this.state);
        // Read with it: what the reviewer or the user allows from here on was decided under this one.
        if (lender) this.lentDecided.set(call, lentAs(tool.name));
        const mode = lender ? narrowerMode(this.o.mode.get(), lender) : this.o.mode.get();
        // One held to another machine's stricter mode is decided here: the CLI knows its own mode only.
        if (mode !== this.o.mode.get()) cliDecided = false;
        let decision = cliDecided ? this.o.checker.usersOwn(tool, input, mode, this.state.cwd) : this.o.checker.check(tool, input, mode, this.state.cwd, { memoryDir: this.o.memoryDir });
        if (decision.behavior === "deny") return { result: this.errorResult(call, decision.reason ?? "Permission denied", undefined, quiet) };
        if (cliDecided) this.cliDecidedCalls.add(call);
        // A rule that asks is the user's to answer: neither the CLI's reviewer nor Cavvy's.
        if (by.asks && !yes) decision = { ...by.asks, ...(decision.dangerous ? { dangerous: true, reason: decision.reason } : {}), sandbox: decision.sandbox, hosts: decision.hosts };
        // What an approval is recorded as: the call as the model made it, before hosts are added.
        const asked = input;
        // The hosts the checker opens by itself (settings, registries) join the ones the command listed.
        if (isShellTool(tool.name) && decision.sandbox && decision.hosts?.length) input = { ...input, allowedHosts: decision.hosts };
        // Whatever approves it, a command the checker sandboxed stays sandboxed.
        const sandbox = decision.sandbox;
        // The CLI asked, and got its answer (servedPermission): neither a rule nor a hook of the user's asks again.
        if (yes) return { tool, input, sandbox };
        // Lent to another machine: asked about there, under its session's mode (runLent). Past a deny, it runs.
        if (by.lent) return { tool, input, sandbox };
        if (decision.behavior === "allow" && hookDecision !== "ask") return { tool, input, sandbox, auto: sandbox ? "sandboxed" : undefined };
        if (hookDecision === "allow" && !decision.dangerous && !by.asks) return { tool, input, sandbox, auto: "hook" };

        // A browser tool an agent CLI calls, in auto mode: runs without Cavvy's reviewer, as T3 Code's do (that
        // reviewer would be a one-off run of the CLI itself). Rules, plan mode, read-only agents and hooks still hold.
        if (served && !recheck && (servedBrowserName(tool.name) || servedSimulatorName(tool.name)) && decision.needsClassifier && !decision.dangerous && hookDecision !== "ask") return { tool, input, sandbox, auto: "auto mode" };

        let classifierReason: string | undefined;
        let summary: string | undefined;
        // A hook that asked wants the user, not the auto-mode reviewer.
        if (decision.needsClassifier && !decision.dangerous && hookDecision !== "ask" && this.o.classifier) {
            try {
                const v = await this.o.classifier.classify({ toolName: tool.name, input, cwd: this.state.cwd, context: this.reviewContext(), sandboxed: sandbox, sensitive: decision.sensitive, once: tool.name.endsWith("PullRequest") }, signal);
                if (v.decision === "allow") return { tool, input, sandbox, auto: v.ms === undefined ? v.reason : `${v.reason} (reviewed in ${(v.ms / 1000).toFixed(1)}s)` };
                // Told why, the agent can take a safer way (the user decides once blocks pile up).
                if (v.decision === "block") {
                    void this.hooks("PermissionDenied", { tool_name: tool.name, tool_input: input, tool_use_id: call.id, reason: v.reason });
                    return { result: this.errorResult(call, blockedByReviewer(v.reason), undefined, quiet) };
                }
                classifierReason = v.reason;
                summary = v.summary;
            } catch (e) {
                if (isAbort(e, signal)) return { result: this.errorResult(call, "Interrupted", undefined, quiet) };
            }
        }

        if (settings.hooks?.PermissionRequest?.length) {
            const h = await this.hooks("PermissionRequest", { tool_name: tool.name, tool_input: input, ...(tool.category === "mcp" ? { mcp_server: mcpServerOf(tool.name) } : {}) }, signal);
            // continue: false ends the turn whatever the hook decided, as on every event.
            if (this.hookStop) return { result: this.errorResult(call, `Stopped by PermissionRequest hook: ${this.hookStop}`, undefined, quiet) };
            if (h?.permission?.behavior === "allow") {
                const approvedInput = h.updatedInput ? coerceInput(tool, h.updatedInput) : input;
                const err = h.updatedInput ? (isComputerTool(tool.name) ? await this.inputRefusal(tool, approvedInput, ctx) : validateInput(tool, approvedInput)) : undefined;
                if (err) return { result: this.errorResult(call, `A PermissionRequest hook changed the input to something invalid: ${err}`, undefined, quiet) };
                if (!h.updatedInput) return { tool, input, sandbox, auto: "hook" };
                if (writes(approvedInput)) return { result: this.errorResult(call, readOnlyRefusal(tool.name, String(approvedInput.command ?? "")), undefined, quiet) };
                // The hook answers for you, but not past a deny rule, and the new command gets its own sandbox.
                const again = this.o.checker.check(tool, approvedInput, mode, this.state.cwd);
                if (again.behavior === "deny") return { result: this.errorResult(call, again.reason ?? "Permission denied", undefined, quiet) };
                const hosts = isShellTool(tool.name) && again.sandbox && again.hosts?.length ? { allowedHosts: again.hosts } : {};
                return { tool, input: "allowedHosts" in hosts ? { ...approvedInput, ...hosts } : approvedInput, sandbox: again.sandbox, auto: "hook" };
            }
            if (h?.permission?.behavior === "deny") return { result: this.errorResult(call, h.permission.message || "Denied by a PermissionRequest hook", undefined, quiet), stop: h.permission.interrupt };
        }

        if (!this.o.host.askPermission) {
            return {
                result: this.errorResult(
                    call,
                    `Permission to use ${tool.name} was not granted (non-interactive session). ${decision.reason ?? ""} Allow it with --allowedTools, a permission rule, or --permission-mode.`.trim(),
                    undefined,
                    quiet,
                ),
            };
        }

        let preview: ToolDisplay | undefined;
        try {
            preview = oneLineSummary(await tool.preview?.(input, ctx));
        } catch {
            // preview is optional
        }
        // No reviewer ran (or it gave none): a long command gets a line from the model, but the popup never waits long for it.
        const command = isShellTool(tool.name) ? String(input.command ?? "") : "";
        if (!summary && command && needsSummary(command)) summary = await this.o.classifier?.summarize({ toolName: tool.name, input, cwd: this.state.cwd }, signal);
        if (signal.aborted) return { result: this.errorResult(call, "Interrupted by user", undefined, quiet) };
        // Whichever step wrote it (the summary model, the full review, a repeated block), none for an action it couldn't see whole.
        if (summary && !summaryFits(input)) summary = undefined;
        decision = this.o.checker.withGrant(tool, asked, decision, this.state.cwd);
        const answer = await this.o.host.askPermission({ tool, input, title, decision, preview, classifierReason, summary, agentLabel: this.o.isSubagent ? "sub-agent" : undefined, callId: call.id, ...(quiet ? { signal } : {}) });
        if (signal.aborted) return { result: this.errorResult(call, "Interrupted by user", undefined, quiet) };
        // The reviewer sent it to the user, who has now decided: its blocks count afresh.
        if (classifierReason !== undefined) this.o.classifier?.userDecided();
        if (answer.setMode) {
            const from = this.o.mode.get();
            this.o.mode.set(answer.setMode);
            this.noteModeChange(from, answer.setMode);
        }
        if (answer.rules?.length) {
            if (answer.scope === "session" || !answer.scope) this.o.checker.sessionAllow.push(...answer.rules);
            else {
                this.o.checker.sessionAllow.push(...answer.rules);
                this.o.host.saveRules?.(answer.rules, answer.scope);
            }
        }
        if (answer.allow) {
            // "Allow once" covers this call only. With a grant, this exact action and what the grant covers run unasked for the session.
            const grant = answer.grant ? decision.grant : undefined;
            this.o.checker.approve(tool, asked, this.state.cwd, { sandbox, grant });
            if (grant) this.o.checker.applyGrant(grant);
            return { tool, input, sandbox };
        }
        const fb = answer.feedback?.trim();
        // One of the session's own model is in the history with its result.
        if (served && !answer.unanswered) this.servedDeclined?.(declinedCall(tool.name, title, input), fb);
        if (fb) {
            return { result: this.errorResult(call, toolRefusal(fb), undefined, quiet) };
        }
        return {
            result: this.errorResult(call, toolRefusal(), undefined, quiet),
            stop: true,
        };
    }

    /** `served`: a call a backend made through Cavvy MCP server (no events; hook context is collected here). */
    private async runTool(call: ToolCallPart, tool: Tool<any>, input: any, signal: AbortSignal, auto?: string, sandboxed?: boolean, served?: string[]): Promise<ToolResultPart> {
        const quiet = Boolean(served);
        const started = Date.now();
        this.noteAction(tool, input);
        if (auto && !quiet) this.emit({ type: "tool_approved", id: call.id, reason: auto, sandboxed });
        let sandbox: Sandbox | undefined;
        if (sandboxed) {
            const kind = sandboxKind();
            // Approved on the condition that it's contained: never fall back to running it bare.
            if (!kind) return this.errorResult(call, "The sandbox this command was approved for isn't available. Run it with dangerouslyDisableSandbox: true to have it reviewed instead.", undefined, quiet);
            sandbox = { kind, policy: sandboxPolicy(this.o.checker.workspaceRoots(), { cavvyHome: cavvyHome() }) };
        }
        let result: ToolResult;
        const cwdBefore = this.state.cwd;
        try {
            result = await tool.run(input, { ...this.toolContext(call.id, signal, sandbox), lentAs: this.lentDecided.get(call), ...(this.cliDecidedCalls.has(call) ? { cliDecided: true } : {}) });
        } catch (e) {
            result = signal.aborted ? { content: "Interrupted by user", isError: true } : { content: `Tool error: ${redact((e as Error).message ?? String(e))}`, isError: true };
        }
        const durationMs = Date.now() - started;
        // Tools redact their own output; this catches any that print a secret (RequestSecret's) without doing so, before hooks, windows or the model.
        result = redactResult(result);
        // Its images fitted to what providers take, before anything shows or stores them.
        result = await fitToolImages(result);
        if (!this.o.isSubagent && this.state.cwd !== cwdBefore) void this.cwdChanged(cwdBefore);
        if (!result.isError && DIAGNOSED_TOOLS.has(tool.name) && this.state.lsp && !signal.aborted) result = await this.withDiagnostics(result, input, signal);
        // Succeeded: PostToolUse. Failed: PostToolUseFailure (a stopped tool runs neither, as in Claude Code).
        const event = result.isError ? "PostToolUseFailure" : "PostToolUse";
        if (this.o.settings().hooks?.[event]?.length && !signal.aborted) {
            const payload = result.isError
                ? { tool_name: tool.name, tool_input: input, tool_use_id: call.id, error: result.content.slice(0, 20_000), is_interrupt: false, duration_ms: durationMs }
                : { tool_name: tool.name, tool_input: input, tool_use_id: call.id, tool_response: { content: result.content.slice(0, 20_000), is_error: false }, duration_ms: durationMs };
            const h = await this.hooks(event, { ...payload, ...(tool.category === "mcp" ? { mcp_server: mcpServerOf(tool.name) } : {}) }, signal);
            if (h?.updatedToolOutput !== undefined) result = { ...result, content: redact(h.updatedToolOutput) };
            if (h?.blocked) result = { ...result, content: `${result.content}\n\n${event} hook feedback:\n${h.blocked}` };
            if (h?.additionalContext) (served ?? this.toolHookContext).push(`Context from a ${event} hook (${tool.name}):\n${h.additionalContext}`);
        }
        if (tool.name === "RequestSignIn") this.askedToSignIn((input as { target?: unknown }).target);
        else if (tool.name === "Bash") this.sawSignedOut((input as { command?: unknown }).command, result.content, Boolean(result.isError));
        if (!quiet) this.emit({ type: "tool_end", call, result, durationMs: Date.now() - started });
        return {
            type: "tool_result",
            toolCallId: call.id,
            toolName: call.name,
            content: result.content,
            images: result.images as ImagePart[] | undefined,
            isError: result.isError,
        };
    }

    /** The language server's news on an edited file, after the tool's result (and under it, for the user). */
    private async withDiagnostics(result: ToolResult, input: { file_path?: unknown }, signal: AbortSignal): Promise<ToolResult> {
        if (typeof input.file_path !== "string") return result;
        const abs = expandPath(input.file_path, this.state.cwd);
        if (!this.state.lsp!.handles(abs) || Bun.file(abs).size > MAX_FILE_CHARS) return result;
        try {
            // From disk: what the result shows is redacted.
            const text = await readFile(abs, "utf-8");
            const report = await this.state.lsp!.afterEdit(abs, text, signal);
            if (!report) return result;
            return { ...result, content: `${result.content}\n\n${redact(formatForModel(report))}`, display: { ...result.display, diagnostics: redactedReport(report) } };
        } catch {
            return result;
        }
    }

    /**
     * The language server's news on files a backend changed itself (Codex has
     * no diagnostics of its own): a note for the model, and a line for the user.
     */
    private async diagnoseBackendEdits(paths: string[], signal: AbortSignal): Promise<string | undefined> {
        const lsp = this.state.lsp;
        if (!lsp || signal.aborted) return undefined;
        const root = this.state.projectRoot;
        const real = canonical(root);
        const files: { path: string; text: string }[] = [];
        for (const p of paths) {
            let abs = expandPath(p, this.state.cwd);
            // The backend names files by their real path; the servers know the project by the path it was opened at.
            if (!isInside(abs, root) && isInside(abs, real)) abs = join(root, relative(real, abs));
            if (!lsp.handles(abs)) continue;
            try {
                if (Bun.file(abs).size <= MAX_FILE_CHARS) files.push({ path: abs, text: await readFile(abs, "utf-8") });
            } catch {
                // gone (deleted, or moved again)
            }
        }
        if (!files.length) return undefined;
        const report = await lsp.afterEdits(files, signal).catch(() => undefined);
        if (!report || signal.aborted) return undefined;
        this.emit({ type: "notice", level: "info", message: `Diagnostics: ${summaryLine(report)} in ${report.files.map((f) => f.path).join(", ")}` });
        return redact(formatForModel(report));
    }

    /** Diagnostics that came after their edit stopped waiting, as a note for the model (and a line for the user). */
    private lateDiagnostics(): UserContent | undefined {
        const late = this.state.lsp?.takeLate();
        if (!late) return undefined;
        this.emit({ type: "notice", level: "info", message: `Diagnostics: ${summaryLine(late)} in ${late.files.map((f) => f.path).join(", ")}` });
        return reminder(redact(formatForModel(late)));
    }

    /**
     * What the developer asked for: their last few messages (prompts and the
     * slash commands they ran), plus the compaction summary when their
     * earlier messages were folded into one. The summary is the model's
     * writing, so the reviewer is told not to treat it as the developer's.
     */
    requestContext(): Pick<ReviewContext, "requests" | "summary"> {
        const requests: string[] = [];
        let summary: string | undefined;
        for (let i = this.session.messageCount - 1; i >= 0; i--) {
            const m = this.session.messages[i]!;
            if (m.role !== "user") continue;
            const kind = m.meta?.kind;
            // A long paste rides as an attachment, but it's what the developer asked for too.
            const text = () => [textOf(m), ...pastedTexts(m.content)].join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
            if (kind === "summary") {
                summary = text() || undefined;
                break;
            }
            if (requests.length < 3 && (kind === "prompt" || kind === "command" || !m.meta)) {
                const t = text();
                if (t) requests.unshift(kind === "command" && m.meta?.display ? `(ran ${m.meta.display})\n${t}` : t);
            }
            // Messages the developer sent while tools ran ride along with the results, with what they pasted
            // (in tool results, a pasted text only ever comes with one of them).
            if (requests.length < 3 && kind === "tool_results") {
                const sent = steeredTexts(m).filter(Boolean);
                const pasted = pastedTexts(m.content);
                if (sent.length || pasted.length) requests.unshift([sent.join("\n\n"), ...pasted].filter(Boolean).join("\n"));
            }
        }
        return { requests, summary };
    }

    private reviewContext(): ReviewContext {
        // The checker is the session's, shared with its sub-agents: so are the approvals.
        const approvals = this.o.checker.recentApprovals();
        if (this.o.parentRequests) return { ...this.o.parentRequests(), delegatedTask: this.o.delegatedTask, recentActions: [...this.recentActions], approvals };
        return { ...this.requestContext(), recentActions: [...this.recentActions], approvals };
    }

    private noteAction(tool: Tool<any>, input: any) {
        const i = (input ?? {}) as Record<string, unknown>;
        const what = i.command ?? i.file_path ?? i.notebook_path ?? i.url ?? i.pattern ?? i.path ?? i.query ?? JSON.stringify(input ?? {});
        this.recentActions.push(`${tool.name}: ${String(what).replace(/\s+/g, " ").slice(0, 300)}`);
        if (this.recentActions.length > 8) this.recentActions.shift();
    }

    // -----------------------------------------------------------------------
    // Sub-agents (Task tool, and tasks a backend delegates)

    private async runSubagent(callId: string, opts: { description: string; prompt: string; agentType?: string; model?: string; background?: boolean }, signal: AbortSignal): Promise<{ report: string; isError?: boolean; model?: string; background?: boolean }> {
        const agent = opts.agentType || "general-purpose";
        const def = loadAgents(this.state.projectRoot, this.projectTrusted()).find((a) => a.name === agent);
        const req: ChildRequest = { description: opts.description, prompt: opts.prompt, agent, model: opts.model, callId, def };
        // A one-shot run (-p) ends with this turn: nothing would be there to take a background result.
        if (def && (opts.background || def.background) && !this.oneShot) return this.startBackground(req, def, signal);
        // Only where a report can come by itself: else its result would have to wait for a next prompt that may not come.
        const ran = def && this.reportsBack ? await this.runWaited(req, def, signal) : await this.runChild(callId, req, signal);
        if ("id" in ran && ran.status === "running") return { report: `${taskReport(ran)}\n\n${WAIT_ENDED} ${TASK_REPORTS}`, model: ran.model, background: true };
        // It ended as the message came: this is its result, and nothing else brings it.
        if ("id" in ran) this.tasks().deliver(ran);
        const r = "id" in ran ? ran.result! : ran;
        if (r.status === "cancelled") return { report: "The sub-agent was interrupted by the user.", model: r.model };
        if (r.status === "failed") return { report: r.report, isError: true, model: r.model };
        return { report: r.report || "(The sub-agent finished without a report.)", model: r.model };
    }

    /** A Task the model waits on: its result, or the task it became when the user sent a message meanwhile (the model reads that first). */
    private async runWaited(req: ChildRequest, def: AgentDef, signal: AbortSignal): Promise<ChildResult | DelegatedTask> {
        // Taken before anything is awaited: a message that comes while it's being set up counts.
        const mark = this.tasks().mark();
        return this.tasks().runHeld({ ...req, model: req.model ?? (def.model && def.model !== modelRef(this.model) ? await this.typeModel(def.model) : modelRef(this.model)), writes: !def.readOnly && def.isolation !== "worktree" }, signal, mark);
    }

    /** The model an agent type's task runs on, for its row and report: the type's own where that's set up, else this one. */
    private async typeModel(own: string): Promise<string> {
        return (await this.o.helpers?.resolveModel?.(own)) ? own : modelRef(this.model);
    }

    /** Times every background task was stopped (stopBackground): a Task being set up meanwhile doesn't start. */
    private backgroundStops = 0;

    /** A Task in the background: it returns now, and the result comes with the next tool results or prompt. */
    private async startBackground(req: ChildRequest, def: AgentDef, signal: AbortSignal): Promise<{ report: string; isError?: boolean; model?: string; background?: boolean }> {
        // Taken before anything is awaited: a Stop (Esc, /tasks stop) while it's being set up means it doesn't start (#259).
        const generation = this.tasks().generation;
        const stops = this.backgroundStops;
        // (Nothing is awaited where it needn't be: a TaskStatus in the same response finds it.)
        const model = req.model ?? (def.model && def.model !== modelRef(this.model) ? await this.typeModel(def.model) : modelRef(this.model));
        if (signal.aborted) return { report: "The user stopped this turn while the background task was being set up, so it wasn't started.", isError: true, model };
        if (stops !== this.backgroundStops) return { report: "The user stopped the background tasks while this one was being set up, so it wasn't started.", isError: true, model };
        const t = this.tasks().start({ ...req, model, generation, writes: !def.readOnly && def.isolation !== "worktree" }, { status: "TaskStatus", cancel: "/tasks stop (the user's)" });
        if (typeof t === "string") return { report: t, isError: true, model };
        return { report: `Started background task ${t.id} "${t.description}" (${t.agent} on ${t.model}). ${TASK_REPORTS}`, model, background: true };
    }

    /** The TaskStatus tool: a background task's result or state, or all of them. */
    private async taskStatus(id: string | undefined, waitMs: number, signal: AbortSignal): Promise<{ text: string; isError?: boolean }> {
        const none = "No background tasks were started in this session.";
        if (!this.delegations) return { text: none, isError: Boolean(id) };
        return taskStatusText(this.delegations, id, waitMs, signal, this.delegations.mark(), none);
    }

    /**
     * Run a sub-agent on its own fresh session: on the model asked for, the
     * agent type's, or this agent's. It shares this agent's permission mode
     * (unless its definition sets one), rules and prompts (labeled with its
     * task), and its spend is added to this session's. What its definition
     * adds (src/agent/agents.ts) is set up here: a worktree, its own MCP
     * servers, hooks, skills and memory.
     */
    private async runChild(callId: string, req: ChildRequest, signal: AbortSignal, doing?: (d: TaskDoing) => void): Promise<ChildResult> {
        const started = Date.now();
        const fail = (report: string, model = req.model ?? modelRef(this.model)): ChildResult => ({ status: "failed", report, model, tokens: 0, durationMs: Date.now() - started });
        const type = req.agent || "general-purpose";
        const defs = req.def?.name === type && (req.def.source !== "project" || this.projectTrusted() !== false) ? [req.def] : loadAgents(this.state.projectRoot, this.projectTrusted());
        const def = defs.find((a) => a.name === type);
        if (!def) return fail(`Unknown agent type "${type}". Available: ${defs.map((d) => d.name).join(", ")}`);

        let model = this.model;
        let client = this.client;
        const ref = req.model || def.model;
        if (ref && ref !== modelRef(this.model)) {
            const r = await this.o.helpers?.resolveModel?.(ref);
            if (r) ({ model, client } = r);
            // An agent type's model that isn't set up falls back to this one; one asked for by name doesn't.
            else if (req.model) return fail(`Can't run a sub-agent on ${req.model}: ${parseModelRef(req.model) ? "that provider isn't set up here, or the model isn't known" : "it isn't a provider:model reference"}. Call ListModels to see the models that can run.`);
        }
        // Asked for (delegate's effort), else the agent type's, else the session's: each only where the model has it.
        const effort = req.effort ?? (def.effort && inheritedEffort(model, def.effort)) ?? inheritedEffort(model, this.o.settings().effort);
        const backend = isAgentBackend(client);
        const other = modelRef(model) !== modelRef(this.model);
        const maxTurns = def.maxTurns ?? DEFAULT_MAX_TURNS;
        /** What it couldn't set up, shown under it. */
        const notes: string[] = [];

        // Its own checkout: the agent works there, and it's removed afterwards if nothing changed.
        let worktree: AgentWorktree | undefined;
        if (def.isolation === "worktree") {
            try {
                worktree = await createAgentWorktree({ cwd: this.state.cwd, projectRoot: this.state.projectRoot, agent: def.name });
                // Its turn made the worktree its sub-agent works in: a place of its own (whose calls may name paths relative to it).
                this.turnSnapshots?.make([worktree.path]);
            } catch (e) {
                return fail(`Couldn't create a git worktree for the ${def.name} agent (it has isolation: worktree): ${redact((e as Error).message ?? String(e))}`);
            }
        }
        const cwd = worktree?.cwd ?? this.state.cwd;
        const projectRoot = worktree?.projectRoot ?? this.state.projectRoot;
        this.subCwd.set(callId, cwd);

        let servers: AgentServers | undefined;
        if (def.mcpServers?.length && backend) notes.push(`mcpServers apply to agents ${APP_TITLE} runs itself; on ${getProvider(model.provider)?.name ?? model.provider} it has the session's servers.`);
        else if (def.mcpServers?.length) {
            servers = await startAgentServers(def, { projectRoot: this.state.projectRoot, settings: this.o.settings(), has: (name) => this.tools.some((t) => fromServers(t.name, [name])), signal }).catch((e) => {
                notes.push(`Its MCP servers didn't start: ${redact((e as Error).message ?? String(e))}`);
                return undefined;
            });
            notes.push(...(servers?.notes ?? []));
        }

        const exclude = new Set(["Task", "TaskStatus", "Monitor", "ListModels", "TodoWrite", "AskUserQuestion", "RequestSecret", "RequestSignIn", "ExitPlanMode", ...SERVER_TOOL_NAMES, ...CRON_TOOL_NAMES, ...SESSION_TOOL_NAMES, ...SUGGEST_TOOL_NAMES, ...NOTE_TOOL_NAMES, ...THEME_TOOL_NAMES]);
        let tools = this.tools.filter((t) => !exclude.has(t.name));
        // Run native search through the very same allow/deny lists. Its name stands in only for this check.
        const native = model.provider === this.model.provider && this.nativeSearch(this.o.settings());
        if (native) tools.push(WebSearchTool);
        // Its own servers' tools (their names never match a configured server's: startAgentServers refuses those).
        if (servers?.tools.length) tools = [...tools, ...servers.tools];
        if (def.readOnly) tools = tools.filter((t) => EXPLORE_TOOLS.has(t.name) || (t.category === "mcp" && t.readOnly === true));
        if (def.tools?.length) {
            const allow = new Set(def.tools);
            // The servers it names, and the file tools its memory needs, come with it; a server it lists tools of gets only those.
            const named = [...(servers?.referenced ?? []), ...(servers?.started ?? [])].filter((name) => !def.tools!.some((a) => fromServers(a, [name])));
            tools = tools.filter((t) => allow.has(t.name) || [...allow].some((a) => mcpToolMatches(a, t.name)) || fromServers(t.name, named) || (def.memory && MEMORY_TOOLS.has(t.name)));
        }
        if (def.disallowedTools?.length) {
            const deny = def.disallowedTools;
            tools = tools.filter((t) => !deny.includes(t.name) && !deny.some((d) => mcpToolMatches(d, t.name)));
        }

        // A task's tools are otherwise fixed at launch. A change of setting can take search away,
        // never give a delegated task a new search tool.
        const search = tools.includes(WebSearchTool);
        const withoutSearch = search ? tools.filter((t) => t !== WebSearchTool) : tools;
        const childTools = !search || native ? withoutSearch
            : () => searchMode(this.o.settings(), this.client) === "tool" ? tools : withoutSearch;

        // What goes in its system prompt besides its own: the skills it preloads, its memory, its servers' instructions.
        const extra: string[] = [];
        for (const name of def.skills ?? []) {
            const skill = findSkill(name, this.state.projectRoot, this.projectTrusted());
            if (skill) extra.push(`# Skill: ${name}\n\n${skill.body}`);
            else notes.push(`Skill "${name}" wasn't found, so it wasn't loaded.`);
        }
        // The main checkout's, not a worktree's: what it learns outlives the worktree.
        const memoryDir = def.memory ? agentMemoryDir(def.memory, def.name, this.state.projectRoot) : undefined;
        if (def.memory && memoryDir) {
            const dir = memoryDir;
            const readable = def.memory === "user" || (this.projectTrusted() ?? isTrusted(this.state.projectRoot));
            if (def.memory === "local") keepLocal(dir);
            extra.push(agentMemoryPrompt(def.memory, dir, readable ? readAgentMemory(dir) : undefined));
        }
        if (servers?.instructions) extra.push(servers.instructions);
        const own = [def.prompt, ...extra].filter(Boolean).join("\n\n");
        // Each worktree's path and branch are new: they come after what every agent of the type shares (and caches).
        const checkout = worktree && `# Your worktree\nYou work in a git worktree of your own, ${worktree.path}, on branch ${worktree.branch} (from ${worktree.base.slice(0, 12)}). Make your changes there. When you're done, commit them on that branch; the main agent will review and merge it. If you change nothing, the worktree is removed.`;

        const system = await buildSystemPrompt({
            cwd: projectRoot,
            model,
            replaceCore: own ? `${SUBAGENT_CORE}\n\n${own}` : SUBAGENT_CORE,
            append: def.readOnly ? EXPLORE_APPEND : undefined,
            includeGit: false,
            projectFiles: this.projectTrusted(),
            ...(checkout ? { checkout: { project: this.state.projectRoot, note: checkout } } : {}),
        });
        const session = Session.create(projectRoot, { persist: false, system });
        // Not saved itself: a Claude Code or Codex session it runs on is recorded in this one.
        session.runsFor = this.session;
        for (const provider of ["claude-code", "codex"]) session.setAccount(provider, this.session.accountId(provider));
        // Prompts and progress name the model when it isn't this agent's.
        const label = other ? `${req.description} (${modelRef(model)})` : req.description;
        const parentHost = this.o.host;
        let lastError: string | undefined;
        const parentMode = this.o.mode;
        /** Background shells it starts (in the shared list): stopped with it if it's stopped. */
        const shellsStarted = new Set<string>();
        const computer = (this.state.computer ??= new ComputerSession()).fork();
        /** Its last step, and what it waits for the user to approve (the first, where several wait). */
        let lastStep: TaskDoing["step"];
        const asks = new Set<{ title: string }>();
        const oneLine = (title: string) => {
            const s = redact(title).replace(/\s+/g, " ").trim();
            return s.length > DOING_CHARS ? `${s.slice(0, DOING_CHARS - 1)}…` : s;
        };
        const tellDoing = () => {
            const [first] = asks;
            doing?.({ ...(lastStep ? { step: lastStep } : {}), ...(first ? { asking: first.title } : {}) });
        };
        const askUser = parentHost.askPermission && (async (p: PermissionRequest): Promise<PermissionResponse> => {
            const waiting = { title: oneLine(p.title) };
            asks.add(waiting);
            tellDoing();
            try {
                // Withdrawn too when its CLI no longer waits for the answer (a stricter mode restarted its turn).
                const asked = p.signal ? AbortSignal.any([signal, p.signal]) : signal;
                return await untilAborted(parentHost.askPermission!({ ...p, agentLabel: backend && p.agentLabel ? nestedAgentLabel(label, p.agentLabel) : label, signal: asked }), asked, { allow: false });
            } finally {
                asks.delete(waiting);
                tellDoing();
            }
        });
        const instructions = backend ? [BACKEND_SUBAGENT, own, checkout, def.readOnly ? BACKEND_READ_ONLY : ""].filter(Boolean).join("\n\n") : undefined;
        // An ACP agent takes no system prompt of ours: it's told with its task. Before it, so one that starts with a slash
        // isn't run as the agent's own command: Antigravity's /goal keeps its first line alone.
        const toldWithTask = agentCli(model.provider)?.protocol === "acp";
        const child = new Agent({
            ...this.o,
            session,
            model,
            client,
            tools: childTools,
            isSubagent: true,
            systemPrompt: undefined,
            settings: () => {
                const parent = this.o.settings();
                return { ...parent, effort, hooks: withAgentHooks(parent.hooks, def.hooks) };
            },
            parentRequests: () => this.requestContext(),
            delegatedTask: req.prompt,
            // At the speed the parent runs at (not fast where the parent's model has none and shows standard),
            // on its own model if that one has fast mode.
            parentFastMode: () => this.fastMode(),
            subagent: { type, description: req.description, parentSessionId: this.session.meta.id },
            readOnly: def.readOnly,
            sessionMode: backend && def.readOnly ? (this.o.sessionMode ?? (() => parentMode.get())) : undefined,
            // A read-only agent on Claude Code or Codex runs in a mode where they ask before changing anything (and Cavvy refuses).
            // In auto, Codex's is its read-only auto mode: reads run in its read-only sandbox without asking. Claude Code's
            // stays in default, where every command comes to Cavvy, which runs read-only ones without asking. Antigravity's
            // is the session's.
            // One whose definition sets a mode runs in it, unless the session's is bypass, auto or plan (childMode).
            mode: backend && def.readOnly
                ? { get: () => readOnlyBackendMode(parentMode.get(), model.provider), set: () => {} }
                : def.permissionMode
                  ? { get: () => childMode(parentMode.get(), def.permissionMode), set: () => {} }
                  : this.o.mode,
            memoryDir,
            maxTurns,
            // Claude Code and Codex use their own system prompts: this goes on top.
            appendSystemPrompt: toldWithTask ? undefined : instructions,
            inheritNativeSearch: native && search,
            toolState: {
                cwd,
                projectRoot,
                // What it has read: the parent's files, unless it works in a checkout of its own.
                fileState: worktree ? new Map() : new Map(this.state.fileState),
                todos: [],
                shells: trackShells(this.state.shells, shellsStarted),
                // Its commands are the session's: marked as its own are (what they leave running is found by it).
                session: this.state.session,
                fileHistory: this.state.fileHistory,
                // Its Bash sees the secrets the user gave this session (only the main agent can ask for one).
                secrets: this.state.secrets,
                // Same servers, its own record of what it edited and was told.
                lsp: this.state.lsp?.fork(),
                // Its pages are the session's tabs.
                browser: this.state.browser,
                // And its device, the session's.
                simulator: this.state.simulator,
                // The apps the session uses are open to it, but where it is in them is its own.
                computer,
                lends: this.state.lends,
            },
            host: {
                emit: (e) => {
                    if (e.type === "notice" && e.level === "error") lastError = e.message;
                    const did = e.type === "subagent" ? e.event : e;
                    if (doing && did.type === "tool_start") {
                        lastStep = { title: oneLine(did.title), at: Date.now() };
                        tellDoing();
                    }
                    // What its own sub-agents do (Codex's, say) is named as theirs, under this one, as they ask.
                    const step: AgentEvent = { type: "subagent", parentId: callId, label, event: e.type === "subagent" ? { ...e, label: nestedAgentLabel(label, e.label) } : e };
                    // Where it writes is the turn's work as much as the parent's own calls.
                    this.noteReach(step);
                    parentHost.emit(step);
                },
                // A stopped sub-agent's prompt is withdrawn (declined), so it can stop rather than wait for an answer.
                // A backend's own sub-agent (one of Codex's) asks as itself, under this one.
                askPermission: askUser,
                saveRules: parentHost.saveRules,
                ui: {},
            },
        });
        let reason: TurnEndReason;
        this.children.add(child);
        for (const n of notes) parentHost.emit({ type: "subagent", parentId: callId, label, event: { type: "notice", level: "warn", message: n } });
        try {
            const starting = await this.hooks("SubagentStart", { agent_id: session.meta.id, agent_type: type, description: req.description }, signal);
            if (starting?.additionalContext) child.addReminder(`Context from a SubagentStart hook:\n${starting.additionalContext}`);
            // continue: false: it doesn't start at all (and the parent's turn ends too).
            if (starting?.stop) {
                lastError = `Stopped by SubagentStart hook: ${starting.stop}`;
                reason = "blocked";
            } else reason = await child.run([{ type: "text", text: toldWithTask && instructions ? `${reminder(instructions).text}\n\n${req.prompt}` : req.prompt }], { signal });
        } catch (e) {
            reason = signal.aborted ? "aborted" : "error";
            lastError ??= redact((e as Error).message ?? String(e));
        } finally {
            this.children.delete(child);
            // Nothing takes a sub-agent's later turns: the CLI process kept for it goes, with what it left running
            // (Claude Code runs a sub-agent's turns on its per-run path, untilQuiet, so it has none). Before its servers
            // close, so nothing still running there finds them gone.
            await child.releaseBackends();
            await servers?.close().catch(() => undefined);
            computer.dispose();
        }
        // Stopped: so is what it left running (a watcher writing files, say), even where the shell itself has exited.
        if (signal.aborted) await Promise.all([...shellsStarted].map((id) => this.state.shells.get(id)?.kill().catch(() => undefined)));
        // Its worktree goes if it left nothing there, and nothing it started still runs in it.
        let worktreeText = "";
        if (worktree) {
            const busy = [...shellsStarted].some((id) => this.state.shells.get(id)?.exitCode === null);
            const outcome: WorktreeOutcome = busy ? { removed: false, error: "A background shell it started is still running there, so the worktree is kept." } : await finishAgentWorktree(worktree).catch(() => ({ removed: false, error: "Git couldn't tell whether it has changes, so it was kept." }));
            worktreeText = worktreeNote(worktree, outcome);
        }
        // Fold the child's spend into the parent session's totals.
        let tokens = 0;
        let cost = 0;
        for (const u of session.usageRecords) {
            this.session.recordUsage(u.model, u.usage, u.cost, u.unknown);
            tokens += u.usage.inputTokens + u.usage.outputTokens + (u.usage.cacheReadTokens ?? 0) + (u.usage.cacheWriteTokens ?? 0);
            cost += u.cost;
        }
        // A backend's: its answer, then what it did ("[Codex used: …]").
        const report = backend ? (child.backendReport ?? "") : assistantText(session.messages).trim();
        const result = (status: ChildResult["status"], text: string): ChildResult => ({ status, report: [text, worktreeText].filter(Boolean).join("\n\n"), model: modelRef(model), tokens, cost: cost || undefined, durationMs: Date.now() - started });
        switch (reason) {
            case "aborted":
                return result("cancelled", report ? `It was stopped. Its last message:\n${report}` : "It was stopped before it reported anything.");
            case "error":
            case "blocked":
                return result("failed", `The sub-agent stopped with an error${lastError ? `: ${lastError}` : "."}${report ? `\nIts last message:\n${report}` : ""}`);
            case "denied":
                return result("failed", `The user declined one of its actions, which stopped it.${report ? ` Its last message:\n${report}` : ""}`);
            case "max_turns":
                return result("done", `${report}\n\n(It stopped at its limit of ${maxTurns} model turns.)`.trim());
            default:
                return result("done", report);
        }
    }
}

/** How much of a running task's step is told to whoever asks how it's going. */
const DOING_CHARS = 160;

/** The user said no to a call an agent CLI asked about, with what they said, if anything, and what was shown with it. */
type Declined = (call: string, words?: string, reason?: string) => void;

/** The call they declined, with its command whole: a title can leave it out, or cut it. */
function declinedCall(name: string, title: string, input: Record<string, unknown>): string {
    const command = typeof input.command === "string" ? input.command : "";
    return !command ? title : name === "Bash" ? `Bash(${command})` : `${title}: ${command}`;
}

/** How much of what a backend did its turn's note keeps in the history, and in a sub-agent's report. */
const ACTIONS_CHARS = 16_000;
const REPORT_ACTIONS_CHARS = 2_000;

/**
 * The note after a backend's turn in the history, "[Codex used: Bash(…),
 * Edit(…)]": every action, each on one line and clipped, up to a length.
 * It's how other models, /export and a reopened session know what it did.
 * Another session's agent reads it as counts (peers.ts notedTools).
 */
export function backendActionsNote(name: string, actions: string[], maxChars = ACTIONS_CHARS): string {
    const shown: string[] = [];
    let used = 0;
    for (const a of actions) {
        const one = a.replace(/\s+/g, " ").trim();
        const t = one.length > 200 ? `${one.slice(0, 199)}…` : one;
        if (shown.length && used + t.length + 2 > maxChars) break;
        shown.push(t);
        used += t.length + 2;
    }
    const more = actions.length - shown.length;
    return `[${name} used: ${shown.join(", ")}${more ? `, and ${more} more` : ""}]`;
}

/** How long a stopped task's name in the user's notice can be: one short line. */
const STOPPED_NAME_CHARS = 60;

/**
 * The user's notice for background tasks a backend's run stopped (BackendResult.backgroundStopped, each
 * "background command: …"): "Stopped 2 background tasks", and each task's name on one short line (its
 * description, or the start of its command). Each name is redacted whole before it's cut: a secret cut
 * short isn't one the redactor knows. The cut is between words, so none is left half shown.
 */
export function stoppedTasksNotice(stopped: string[]): { text: string; details: string[] } {
    const agents = stopped.every((s) => s.startsWith("sub-agent: "));
    const details = stopped.map((s) => {
        const one = redact(s.replace(/^(?:sub-agent|background (?:command|monitor|task)): /, "")).replace(/\s+/g, " ").trim();
        if (one.length <= STOPPED_NAME_CHARS) return one;
        const cut = one.slice(0, STOPPED_NAME_CHARS - 1);
        // Cut inside a word: that word goes (all of it, when the name is one word).
        const whole = one[STOPPED_NAME_CHARS - 1] === " " ? cut : cut.replace(/\S+$/, "");
        return `${whole.trimEnd()}…`;
    });
    return { text: `Stopped ${stopped.length} background ${agents ? "sub-agent" : "task"}${stopped.length === 1 ? "" : "s"}`, details };
}

/** What the main agent hears when a task it started in the background (or delegated, on a backend) has ended. */
function taskEndedNote(t: DelegatedTask, delegated: boolean): string {
    return `${delegated ? `A task you delegated (with the ${MCP_SERVER_NAME} delegate tool)` : `A sub-agent you started in the background (Task ${t.id})`} has ended. Its result:\n\n${taskReport(t)}`;
}

/** The tools an agent with memory keeps it with, even when its definition's tools list leaves them out. */
const MEMORY_TOOLS = new Set(["Read", "Write", "Edit"]);

const BACKEND_SUBAGENT = `You are working as a sub-agent of ${APP_TITLE}: another agent gave you one self-contained task. Complete it, then reply with a final report. The other agent sees only your last message, so make it complete: findings, file paths with line numbers, what you changed (if anything), and anything left unresolved. Don't commit, push or make changes outside the task's scope.`;
const BACKEND_READ_ONLY = "This task is read-only: read, search and run read-only commands, but don't change any files, and don't run tests, builds or scripts; those will be refused. Report what should be changed or run instead.";

/** Stands in for a backend tool Cavvy has no tool of its own for (rules still match its name). */
/** A CLI's TodoWrite list as the session's to-dos; undefined when it isn't one. */
function todoItems(v: unknown): TodoItem[] | undefined {
    if (!Array.isArray(v)) return undefined;
    const out: TodoItem[] = [];
    for (const t of v) {
        if (!t || typeof t.content !== "string" || !["pending", "in_progress", "completed"].includes(t.status)) return undefined;
        out.push({ content: t.content, status: t.status, ...(typeof t.activeForm === "string" ? { activeForm: t.activeForm } : {}) });
    }
    return out;
}

function backendTool(name: string, title?: string, readOnly = false): Tool<any> {
    return {
        name,
        description: "",
        parameters: { type: "object" },
        category: name.startsWith("mcp__") ? "mcp" : "execute",
        readOnly,
        title: () => title ?? name,
        run: async () => ({ content: "" }),
    };
}

/** A tool's result with every known secret taken out, as the model, hooks and windows see it. */
function redactResult(r: ToolResult): ToolResult {
    const d = r.display;
    const display = d && { ...d, summary: d.summary && redact(d.summary), body: d.body && redact(d.body), diff: d.diff && { path: d.diff.path, before: redact(d.diff.before), after: redact(d.diff.after) } };
    return { ...r, content: redact(r.content), display };
}

/**
 * Mark the call the user declined and redact output, including sub-agents'
 * tool output and what they say. Leave the backend's own result untouched.
 */
function shownBackendEvent(e: AgentEvent, refused?: Set<string>): AgentEvent {
    if (e.type === "activity") return { ...e, text: e.text === undefined ? undefined : redact(e.text) };
    if (e.type === "tool_progress") return { ...e, text: redact(e.text) };
    if (e.type === "tool_end") {
        const result = redactResult(e.result);
        if (refused?.delete(e.call.id) && result.isError) result.declined = true;
        return { ...e, result };
    }
    if (e.type === "subagent") return { ...e, event: e.event.type === "text" ? { ...e.event, text: redact(e.event.text) } : shownBackendEvent(e.event, refused) };
    return e;
}

/** How a sub-agent's own sub-agent is named (in its permission prompts, and in the GUI): under the one whose it is. */
function nestedAgentLabel(parent: string, label: string): string {
    return `${parent} › ${label}`;
}

/**
 * The mode a read-only agent on an agent CLI runs in, under the session's mode. Antigravity has no read-only mode, and
 * its plan mode asks before every command: there it's the session's, and the agent is told to only read.
 */
export function readOnlyBackendMode(mode: PermissionMode, provider: string): PermissionMode {
    const cli = baseCli(provider);
    if (cli === "antigravity" && mode !== "acceptEdits") return mode;
    if (mode === "plan") return "plan";
    return mode === "auto" && cli === "codex" ? "auto" : "default";
}

/** A call that only reads (Read, Grep, a read-only command, as the permission check takes them): it can't have changed a worktree it names. */
function readsOnly(e: Extract<AgentEvent, { type: "tool_start" }>): boolean {
    const tool = e.tool;
    const input = (e.call.input ?? {}) as Record<string, unknown>;
    try {
        // An agent CLI's calls come by name alone (Claude Code's, Codex's and ACP agents' are shown as Cavvy's tools).
        if (!tool) return CLI_READS.has(e.call.name) || (SHELL_TOOL.test(e.call.name) && typeof input.command === "string" && isReadOnlyCommand(input.command));
        return tool.category === "read" || isReadOnly(tool, input) || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? "")));
    } catch {
        return false;
    }
}

/**
 * Where a recorded call (a transcript's tool block) may have written, as a turn's reach counts it (reachFrom): none
 * for one that only reads; an edit's file; anything else's folder (`here`, when known) and the paths it names. For
 * telling who else wrote in a folder while a turn ran (Engine.othersIn).
 */
export function writesOf(call: { id?: string; name: string; input?: Record<string, unknown>; category?: string }, here?: string): { files: string[]; named: string[] } {
    const none = { files: [], named: [] };
    if (call.category === "read" || call.category === "network" || SPAWNS_AGENT.has(call.name) || MOVES.has(call.name)) return none;
    const e: Extract<AgentEvent, { type: "tool_start" }> = { type: "tool_start", call: { type: "tool_call", id: call.id ?? "", name: call.name, input: call.input ?? {} }, title: call.name };
    if (readsOnly(e)) return none;
    const moved = ranIn(e, here);
    here = moved.here;
    const files = editedBy(moved.e, here);
    return files.length ? { files, named: [] } : { files: [], named: [...(here ? [here] : []), ...reachedBy(moved.e, here)] };
}

/** An agent CLI's tools that only read or look things up, by the names its calls are shown with. */
const CLI_READS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "WebFetch", "WebSearch", "BashOutput", "TaskOutput", "TodoWrite", "ToolSearch", "Sleep"]);

/** The calls that start a sub-agent (Cavvy's, Claude Code's). */
const SPAWNS_AGENT = new Set(["Task", "Agent", DELEGATE_TOOL]);

/**
 * Where a command runs: a shell command that begins by moving (`cd <folder> && …`, as Codex shows one run elsewhere) runs
 * there, the rest of it read from there (the call, without the move).
 */
function ranIn(e: Extract<AgentEvent, { type: "tool_start" }>, here?: string): { e: Extract<AgentEvent, { type: "tool_start" }>; here?: string } {
    const command = (e.call.input as { command?: unknown } | undefined)?.command;
    if (!SHELL_TOOL.test(e.call.name) || typeof command !== "string") return { e, here };
    const m = /^\s*cd\s+("[^"$`]*"|'[^']*'|[^\s;&|$`'"]+)\s*&&\s*/.exec(command);
    if (!m) return { e, here };
    const dir = m[1]!.replace(/^(["'])(.*)\1$/, "$2");
    const at = isAbsolute(dir) ? dir : here ? resolve(here, dir) : undefined;
    return { e: { ...e, call: { ...e.call, input: { ...(e.call.input as Record<string, unknown>), command: command.slice(m[0].length) } } }, here: at ?? here };
}

/** The calls that only move the agent to another worktree: they write nothing there. */
const MOVES = new Set(["EnterWorktree", "ExitWorktree"]);

/** The tools that write one file, at the path they name: what they change is that file and nothing else. */
const FILE_EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/**
 * What a writing call reaches (TurnSnapshots.reach): a file edit, just its file; anything else, the folder it runs in
 * (`here`, when known) and every path it names, since what it changes there can't be told from its input.
 */
function reachFrom(snapshots: TurnSnapshots, e: Extract<AgentEvent, { type: "tool_start" }>, here?: string) {
    ({ e, here } = ranIn(e, here));
    const files = editedBy(e, here);
    if (files.length) snapshots.reach(files, "file");
    else snapshots.reach([...(here ? [here] : []), ...reachedBy(e, here)]);
}

/** The files a call that writes just them names (FILE_EDITS), absolute or relative to `here`. */
function editedBy(e: AgentEvent, here?: string): string[] {
    if (e.type !== "tool_start" || !FILE_EDITS.has(e.call.name)) return [];
    const input = (e.call.input ?? {}) as Record<string, unknown>;
    const out: string[] = [];
    // One change of several files (Codex's): all of them.
    const many = e.files ?? [];
    for (const v of [...["file_path", "notebook_path", "filePath", "path"].map((k) => input[k]), ...many]) {
        if (typeof v !== "string" || !v) continue;
        // As the file tools take it: ~/… is the home folder.
        if (v.startsWith("~/")) out.push(join(homedir(), v.slice(2)));
        else if (v.startsWith("~")) continue;
        else if (isAbsolute(v)) out.push(v);
        else if (here) out.push(resolve(here, v));
    }
    return out;
}

/** The paths a tool call names (absolute, or relative to `here` when that's known), a sub-agent's nested ones too; none for one that only reads. */
function reachedBy(e: AgentEvent, here?: string): string[] {
    if (e.type === "subagent") return reachedBy(e.event);
    if (e.type !== "tool_start" || readsOnly(e)) return [];
    const input = (e.call.input ?? {}) as Record<string, unknown>;
    const out = toolPaths({ name: e.call.name, input }, undefined, here);
    const named = (v: unknown) => {
        if (typeof v === "string" && v && !isAbsolute(v) && !v.startsWith("~") && here) out.push(resolve(here, v));
    };
    // An agent CLI's own tools name theirs their own way too (ACP's filePath, filepath, target_file; OpenCode's parentDir).
    for (const k of ["file_path", "notebook_path", "path", "cwd", "workdir", "filePath", "filepath", "target_file", "parentDir"]) {
        const v = input[k];
        if (typeof v === "string" && isAbsolute(v)) out.push(v);
        else named(v);
    }
    // A command's other paths too (`printf … > /a/worktree/file`, `--out=dir/file`): read or written, its words don't
    // say which, but a turn whose commands only read is left out already (readsOnly).
    if (typeof input.command === "string" && SHELL_TOOL.test(e.call.name)) {
        for (const w of shellWords(input.command)) {
            const p = w.replace(/^(?:[A-Za-z0-9_-]*=|\d*[<>]+[&|]?|&>>?)/, "");
            if (!p.includes("/") || /[$`]/.test(p)) continue;
            if (isAbsolute(p)) out.push(p);
            else named(p);
        }
    }
    return out;
}

/** The tools whose `command` is a shell's (toolPaths). */
const SHELL_TOOL = /^(Bash|Shell|shell|exec_command)$/;

/** The server of an MCP tool's name (mcp__server__tool). */
function mcpServerOf(name: string): string | undefined {
    return name.match(/^mcp__(.+?)__/)?.[1];
}

/** A StopFailure hook's matcher value: what kind of error ended the turn. */
export function errorType(message: string): string {
    const m = message.toLowerCase();
    if (/rate.?limit|\b429\b|usage limit|too many requests/.test(m)) return "rate_limit";
    if (/overloaded|\b529\b/.test(m)) return "overloaded";
    if (/\b401\b|\b403\b|unauthori[sz]ed|authentication|invalid (api )?key|not (signed|logged) in/.test(m)) return "authentication_failed";
    if (/billing|credit|\b402\b|payment|quota/.test(m)) return "billing_error";
    if (/\b5\d\d\b|server error|internal error|bad gateway|unavailable/.test(m)) return "server_error";
    if (/output token limit|max.?tokens/.test(m)) return "max_output_tokens";
    return "unknown";
}

/**
 * The events Claude Code runs Cavvy's hooks for itself, over its control
 * protocol: its tool calls, sub-agents, compactions, worktrees and cd. The
 * Cavvy keeps the rest (prompts, Stop, the session's start and end,
 * permission prompts, notifications, the files it watches), so none runs twice.
 */
export const CLAUDE_CODE_HOOK_EVENTS: HookEvent[] = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "PermissionDenied", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "CwdChanged", "WorktreeCreate", "WorktreeRemove"];

export function backendOwnedHooks(s: Settings): BackendTurn["hooks"] {
    const out: NonNullable<BackendTurn["hooks"]> = {};
    for (const e of CLAUDE_CODE_HOOK_EVENTS) if (s.hooks?.[e]?.length) out[e] = s.hooks[e];
    // SessionStart after Claude Code compacts (its own auto-compaction too): Claude Code runs it, so its context reaches its model.
    const compact = (s.hooks?.SessionStart ?? []).filter((h) => matcherFn(h.matcher)("compact")).map((h) => ({ ...h, matcher: "compact" }));
    if (compact.length) out.SessionStart = compact;
    return Object.keys(out).length ? out : undefined;
}

/** Whether the user trusted the folder themselves (not for the session only); no when that can't be read. */
function userTrusts(dir: string): boolean {
    try {
        return trustedByUser(dir);
    } catch {
        return false;
    }
}
