// Agent backends: providers that run a whole coding agent rather than answer
// single model requests. Claude Code and Codex are run as the user's own
// installed CLIs, signed in by the user through those CLIs. Cavvy never
// sees, reads or stores their credentials; it starts the official program,
// sends it the prompt, shows what it does and answers its permission prompts.

import type { UserQuestion } from "../agent/question";
import type { ReportedCompactAt } from "./compact-at";
import type { AgentEvent, TurnEndReason } from "../agent/agent";
import type { NativeGoal } from "../agent/goal";
import type { ImagePart, ModelInfo, PdfPart, ProviderClient, Usage } from "../providers/types";
import type { PermissionMode } from "../permissions/modes";
import type { Effort } from "../config/settings";
import type { ApprovedMcpServers } from "../mcp/manager";
import type { ToolDisplay } from "../tools/types";
import type { HookConfig } from "../config/settings";
import type { HookEvent, HookOutcome, HookResult } from "../agent/hooks";
import type { Skill } from "../agent/skills";
import type { ClaudeAgentDefinition } from "./claude-agents";
import type { AnsweredQuestion, NoticeData, PlanLimits } from "../server/protocol";
import type { BackgroundTaskInfo } from "./live/info";

/** A permission prompt raised by the backend's own permission system. */
export interface BackendPermission {
    /** One of Cavvy's own served tools that only reads (schedule_list, models): checked as read-only, so Plan allows it. */
    readOnly?: boolean;
    /**
     * Asked by a background sub-agent of the CLI's (its work outlives the turn): the turn's end or Esc doesn't
     * withdraw it; the session's end does.
     */
    background?: boolean;
    /**
     * Aborts when the request no longer matters (a background sub-agent's turn ended, or the backend stopped waiting
     * for the answer), withdrawing the prompt.
     */
    signal?: AbortSignal;
    /** Cavvy tool whose rules apply: Bash, Edit, Write, Read, WebFetch, mcp__server__tool, or the backend's own name. */
    toolName: string;
    /** Input in that tool's shape (command, file_path, url, …). */
    input: Record<string, unknown>;
    /** Shown in the prompt when Cavvy has no tool of that name. */
    title?: string;
    /** Why the backend asks. */
    reason?: string;
    /** A preview Cavvy can't compute itself (a patch). */
    preview?: ToolDisplay;
    /** More files the same change writes: deny rules for any of them refuse it, and only rules covering all of them approve it. */
    otherPaths?: string[];
    /**
     * Access the request would open up (Codex's extra permissions): a deny
     * rule for any of these paths refuses it, plan mode refuses it, and it's
     * never approved without asking.
     */
    widens?: { read: string[]; write: string[] };
    /**
     * The backend asks about every command (Codex in untrusted mode), or
     * holds every call (Grok's gate), so the ask says nothing of its own: a
     * command, read, search or listing Cavvy would run without asking for
     * its own models is approved. False: it does say something.
     * Left out, a read-only agent's asks count as saying nothing (they come
     * from Cavvy's own rule).
     */
    asksAlways?: boolean;
    /** One of the backend's own sub-agents asks (Codex's): the prompt says which, and a no stops only it. */
    agentLabel?: string;
    /** The call it asks about, as its tool_start names it: its row waits while it asks. */
    callId?: string;
    /** What PreToolUse hooks said of it (the backend ran them before asking): allow approves it unless a rule denies it. */
    hookDecision?: "allow" | "ask";
    /**
     * A command the backend runs in this folder, outside the session's (Grok; Codex's come as `cd <folder> && …`):
     * asked about, whatever the rules say, but in Bypass, where it's checked as run there.
     */
    elsewhere?: string;
    /**
     * The CLI asked while running in its own bypass mode (Claude Code) because the user said to: a hook or a rule of
     * theirs (usersOwnAsk, claude-code.ts). So this one is theirs to answer, in Bypass too.
     */
    ownBypassAsk?: boolean;
    /** The backend asked only because PreToolUse hooks needed to see it: approve what the mode allows. */
    hooksOnly?: boolean;
    /**
     * The agent CLI runs in its own counterpart of the session's mode (Claude Code in every mode, Codex's and Grok's
     * own reviewers in auto), which decided this needs the user: Cavvy adds nothing of its own mode. Its deny rules
     * and protections refuse, its allow rules and session choices approve, hooks have their say, and otherwise the
     * user is asked. (In bypass, whatever any backend asks about runs but a catastrophic command: see
     * Agent.backendPermission.)
     */
    ownMode?: boolean;
    /** Decided as in this mode, not the session's: Auto picked during a turn, whose CLI has its reviewer from the next one (Grok). */
    asMode?: PermissionMode;
    /**
     * One of the backend's own the mode doesn't decide (Grok's bookkeeping, its plan file in plan mode): deny
     * rules and Cavvy's protections refuse it, as in bypass; otherwise it's approved without asking. A change to
     * Cavvy's or git's configuration is decided as any other.
     */
    exempt?: boolean;
    /**
     * With `exempt`: this file, the input's file_path, is the backend's own plan file (Grok's, under its home, for the
     * session Cavvy opened), as it checked: not taken for the agent's configuration, though its home is.
     */
    planFile?: string;
    /** The backend's sub-agent asking, by its type (a Cavvy agent Claude Code runs natively): its own mode applies. */
    agentType?: string;
    /**
     * Which of the backend's own sub-agents asks, by its task ("Map auth"), where the backend says (Claude Code's
     * agent_id): the prompt says so, as it does for Cavvy's. Unlike agentLabel, what a no does is the backend's.
     */
    asker?: string;
    /**
     * The CLI's own ask, from a CLI that runs as it does on its own (Antigravity): the user's to answer, with Allow and
     * Deny. Cavvy's rules, mode and hooks decide none of it; the rest of this is only how it's shown.
     */
    native?: boolean;
    /**
     * Its input isn't all of the call (the backend cut some of it, as Grok's gate does a long one): a yes covers this
     * call only, never remembered, and "don't ask again" isn't offered.
     */
    incomplete?: boolean;
}

export type PermissionAnswer =
    | {
          allow: true;
          /** The user switched modes from the prompt ("allow all edits"). */ mode?: PermissionMode;
          /** A PermissionRequest hook approved this input in place of the one asked about (already checked against the rules). */
          updatedInput?: Record<string, unknown>;
      }
    | {
          allow: false;
          message: string;
          /** End the turn: the user wants to say what to do instead. */
          stop: boolean;
          /** The message is the user's own words (they declined and said what to do instead). */
          fromUser?: boolean;
      };

export interface BackendQuestion extends UserQuestion {
    /**
     * The agent's own question, not an MCP server's form: its answer can carry what the user attached, named in it as
     * text, and goes in the conversation for the next model (src/agent/asked.ts). A form's goes to its server only.
     */
    attach?: boolean;
}

/** A queued message as a prompt of its own: its text (attached text files framed in), its images, and PDFs for a backend that reads them. */
export interface BackendPrompt {
    text: string;
    images: ImagePart[];
    documents: PdfPart[];
    /** As BackendTurn's: the user's message as typed, which its $names are read from, and what follows it in `text`. */
    request?: string;
    requestAfter?: string;
}

/**
 * A message drained to steer with (TurnSink.drainQueued): its text, and the images and PDFs (for a backend
 * that reads them) attached to it, which the backend sends beside its text. They belong to this message alone,
 * however many say the same words.
 */
export interface SteerMessage {
    /** The host's for this message alone (TurnSink.undelivered hands it back by it, never by its words): kept on any copy. */
    id?: number;
    text: string;
    images: ImagePart[];
    documents: PdfPart[];
    /**
     * For one with attachments (it comes alone): it's still the host's until the backend has it. The backend calls
     * this once: true once it's gone (Codex accepted its turn/steer; written to Claude Code's stdin), and the host
     * records it then; false when it doesn't go (refused, the turn ended or was stopped first), and the host keeps
     * it queued, attachments and all, to go as a prompt of its own. Never given to undelivered().
     */
    settle?(sent: boolean): Promise<void>;
}

/** Something a backend reports about the session rather than a turn: its background work, a notice when no turn runs. */
export type SessionEvent =
    /** `accountId`: the account the CLI process reporting it signed in with (it can differ from the session's selection now). */
    | { type: "background_task"; task: BackgroundTaskInfo; accountId?: string }
    | { type: "notice"; level: "info" | "warn" | "error"; message: string; /** What it is, for the GUI to draw (#426); `message` stays the whole of it, as text. */ data?: NoticeData }
    /** Something the CLI did outside any turn (a background sub-agent's steps, its Agent call ending): shown where it belongs (by its call's id). */
    | { type: "event"; event: AgentEvent };

/** A turn the CLI started by itself (a background task's report, a goal's next step), for the host to adopt as a wake turn. */
export interface BackendWake {
    /** The agent CLI it's in. */
    provider: string;
    /** The turn, as the backend names it (BackendTurn.adopt). */
    ref: string;
    /** What it's about, for the wake's row: "Background task finished: Map auth". */
    label?: string;
    /**
     * What the background work it reports said (a finished command's output, a sub-agent's report), redacted:
     * shown, and told to the session's model, when the session can't take the turn over (it's on another model).
     */
    report?: string;
}

/**
 * What a backend asks of Cavvy about the session, whichever turn is running or none (a background
 * sub-agent's permission prompt between turns): permissions, questions, the mode, hooks, usage, its own
 * session id, plan limits, session-level events and wakes. Bound once a live session (#219); the per-turn
 * backends get one with each turn.
 */
export interface SessionHost {
    /** Cavvy's permission mode now (it can change during a turn). */
    mode(): PermissionMode;
    /** Fast mode now: a sub-agent's follows its session, which can change during its turn. BackendTurn.fastMode otherwise. */
    fastMode?(): boolean;
    /** The effort now, for a turn the backend starts between the session's. BackendTurn.effort otherwise. */
    effort?(): Effort | undefined;
    permission(req: BackendPermission): Promise<PermissionAnswer>;
    /** One answer list per question; undefined when the user dismissed them. `shown`: gets the answers as the chat shows them. */
    askQuestions(questions: BackendQuestion[], shown?: (answers: AnsweredQuestion[]) => void): Promise<string[][] | undefined>;
    /** Whether someone can answer a question here (not in a sub-agent or a non-interactive run). Left out: yes. */
    canAsk?(): boolean;
    approvePlan(plan: string): Promise<{ approved: boolean; mode?: PermissionMode; feedback?: string; handoff?: boolean }>;
    /** The backend changed modes itself (a plan was approved). */
    setMode(m: PermissionMode): void;
    /** Tokens and spend for this turn; `cost` 0 when it's covered by the user's plan. */
    usage(u: Usage, opts: { contextTokens?: number; contextWindow?: number }): void;
    /** The context as the backend works (from its last request), before the turn's usage comes; nothing is counted. `window`: its size, until the usage says it. */
    context?(contextTokens: number, window?: number): void;
    /** Where the CLI says it compacts by itself (compact-at.ts). */
    compactsAt?(r: ReportedCompactAt): void;
    /** The backend's own session or thread id, and whether its handshake offered native forks. */
    sessionId(id: string, canFork?: boolean): void;
    /** The plan's usage limits, as the CLI reported them (`partial`: only some windows; `full`: all of the account's, replacing what was known). */
    limits?(limits: PlanLimits, partial: boolean, full?: boolean): void;
    /** Run Cavvy's hooks for something the backend did (Codex's items). */
    hooks?(event: HookEvent, payload: Record<string, unknown>): Promise<HookOutcome | undefined>;
    /** Run one hook handler the backend called back for (Claude Code's hook_callback), with the backend's input. */
    hookHandler?(event: HookEvent, h: HookConfig, input: Record<string, unknown>, signal: AbortSignal): Promise<HookResult>;
    /** Session-level news: a background task started, changed or ended; a notice outside any turn. */
    emitSession?(e: SessionEvent): void;
    /** The CLI started a turn by itself: the host starts a wake turn that adopts it (BackendTurn.adopt). */
    onWake?(w: BackendWake): void;
    /** Whether the session is on screen: what only shows there can be looked at less often while it isn't. */
    onScreen?(): boolean;
}

/** Where one turn's events go, and what the turn takes in while it runs (messages to steer with). */
export interface TurnSink {
    /** Ask alongside the turn. When the work ends, the question alone is waiting. What's asked and answered goes in the conversation, as askQuestions' does. */
    askWhileWorking?(question: BackendQuestion, whileWorking: AbortSignal): Promise<string[] | undefined>;
    emit(e: AgentEvent): void;
    /** Messages the user typed while the backend was working. If any are drained,
     * consume and record preceding output before recording the queued prompt. `live`: whether the
     * backend can still take them, checked before they're taken (their hooks run first). */
    drainQueued(progress?: () => BackendResult, live?: () => boolean): SteerMessage[] | Promise<SteerMessage[]>;
    /**
     * For when the CLI is between its turns, waiting only on background work: nothing is mid-step, so
     * the next message the user queued goes now as a prompt of its own, whatever its mode, with what's
     * attached (drainQueued's rules are for a running step). Undefined when none can: held ones, and
     * commands and `!commands` (Cavvy runs those itself, after the run). Records the output before
     * it, as drainQueued does. `live`: whether the backend can still send it (not stopped, its CLI not gone),
     * checked last before it's taken; from then to the send nothing is awaited.
     */
    drainWaiting?(progress?: () => BackendResult, live?: () => boolean): Promise<BackendPrompt | undefined>;
    /** A drained message is an event a watch raised (others' words, such as a PR comment), not the user's. */
    fromWake?(text: string): boolean;
    /** The words the user typed of a drained message of theirs, which it starts with: what a hook added follows. */
    requestOf?(text: string): string | undefined;
    /** Called when a message to steer with arrives mid-turn, for a backend that can take it at once (Codex). Returns the unsubscribe. */
    onQueued?(listener: () => void): () => void;
    /**
     * Drained messages the backend never received (its turn ended before it took
     * them). They're in the transcript already; the host saves them for the next
     * turn, so they reach it even after a restart, with their images (a prompt's,
     * kept by the backend: #438). Never a queued message with attachments: that
     * stays queued until it goes (SteerMessage.settle).
     */
    undelivered?(messages: SteerMessage[]): void;
    /**
     * The CLI has these drained messages now, so its next request carries them: it said so (Claude Code's
     * command_lifecycle, Codex's and Grok's answer), or they're written to one that doesn't say (OpenCode, Antigravity).
     * Its model hasn't read them: until steersRead.
     */
    steered?(messages: SteerMessage[]): void;
    /**
     * Its model has them now, or never will: Claude Code said "started" or "cancelled", Codex gave their item, one over
     * ACP began a response after the one they came in.
     */
    steersRead?(messages: SteerMessage[]): void;
    /**
     * Files the backend changed (absolute paths): the language servers' new
     * problems in them, as a note for the model, or undefined when there's
     * nothing new. The user is told either way (a notice). For a backend
     * without diagnostics of its own (Codex).
     */
    diagnose?(paths: string[]): Promise<string | undefined>;
}

export interface BackendTurn {
    /** The CLI config folder selection; omitted means its Default account. */
    accountId?: string;
    prompt: string;
    /** With a /goal command as the prompt: what Cavvy would have put before it (the conversation so far), kept apart. */
    goalContext?: string;
    /**
     * The prompt isn't the user's at all (a turn for wakes: an event a watch raised, others' words): Claude Code
     * reads it as written, with no @mention expansion or slash command, and records it as not the user's.
     */
    synthetic?: boolean;
    /**
     * What Cavvy put before the user's words at the start of `prompt` (the conversation so far, its notes to the
     * model). A backend that sends blocks sends it as one of its own before theirs: Claude Code reads only the last
     * text block as what the user typed (a /command), so others' words in it aren't taken as the user's.
     */
    preamble?: string;
    images: ImagePart[];
    /** PDFs, for a backend that reads them (Claude Code); others get a note in the prompt instead. */
    documents?: PdfPart[];
    cwd: string;
    model: ModelInfo;
    mode: PermissionMode;
    effort?: Effort;
    fastMode?: boolean;
    appendSystemPrompt?: string;
    /** Grace for Claude Code background shells without a timeout of their own, and monitors (seconds, default 1800). */
    backgroundWaitSec?: number;
    /**
     * Run on the session's live CLI process, kept between turns (#219), rather than one process per turn: the
     * agentCli.liveSessions setting (on unless it's false). A backend without live sessions ignores it.
     */
    liveSessions?: boolean;
    /**
     * Nothing of the turn goes to the CLI before this settles (the folder's snapshot as the prompt found it): its process
     * can start meanwhile. Only on a live process, of a backend that says it `holdsPrompt`.
     */
    held?: Promise<unknown>;
    /** Start a turn that tells the CLI when a background command it started ends after its turn (Codex; default true). */
    wakeOnBackgroundCommand?: boolean;
    additionalDirectories: string[];
    /** The user trusts this folder's configuration. */
    trusted: boolean;
    /**
     * Cavvy's skills (src/agent/skills.ts), for the backend to hand its
     * CLI so the CLI runs them itself (src/backends/native-skills.ts).
     */
    skills?: readonly Skill[];
    /** The user's message as typed: its /name or $name are read from this. `prompt` ends with it and then `requestAfter`. */
    request?: string;
    /** What follows the user's message in `prompt`: its attached files' text and Cavvy's notes, which name no skills. */
    requestAfter?: string;
    /** Enabled Cavvy plugins' folders, for a backend that loads them itself (Claude Code's --plugin-dir). */
    pluginDirs?: string[];
    /** Snapshot of the MCP manager’s folder and approved definitions; absent means strict MCP isolation. */
    approvedMcpServers?: ApprovedMcpServers;
    /** Cavvy's deny and ask rules, and the root their paths are relative to. */
    rules: { deny: string[]; ask: string[]; root: string };
    /** Cavvy's hooks the backend runs itself, at its own lifecycle points (Claude Code). */
    hooks?: Partial<Record<HookEvent, HookConfig[]>>;
    /** Stop after this many model turns (Claude Code). */
    maxTurns?: number;
    /** Continue this backend session (from an earlier turn). */
    resumeId?: string;
    /** It's shared with a forked session: continue a copy of it (a new id), never the session itself. */
    forkSession?: boolean;
    /**
     * Cavvy's MCP server, with its tools for delegating to other
     * providers' models (src/agent/delegation.ts). The backend attaches it
     * for the turn without putting the token in its arguments or environment.
     */
    orchestrator?: OrchestratorServer;
    /**
     * A read-only sub-agent (explore). Its mode asks before any change and
     * Cavvy refuses them; the backend also turns off what could change
     * files without asking (Claude Code's edit tools, its user allow rules and
     * sandbox auto-approval for commands, MCP servers from its own config).
     */
    readOnly?: boolean;
    /**
     * Cavvy's agent definitions for Claude Code to run with its own
     * Agent tool (src/backends/claude-agents.ts). Codex ignores them.
     */
    agents?: Record<string, ClaudeAgentDefinition>;
    signal: AbortSignal;
    /** Cavvy session (or child agent) the turn belongs to: a live CLI process is kept per key. */
    sessionKey: string;
    /**
     * The Cavvy session whose commands these are (a sub-agent's are its session's): the CLI's process is started with
     * it in its environment, which the commands it runs inherit, so what one leaves running can be found
     * (src/util/session-processes.ts).
     */
    processMark?: string;
    /**
     * Send nothing: the CLI started this turn itself (BackendWake.ref), and this run takes its events
     * until it ends. Only for a backend with adoptsTurns.
     */
    adopt?: string;
    /**
     * Nothing will take a report after this turn (-p, the SDK runner, a Cavvy sub-agent): the turn itself should
     * wait for the work it leaves in the background. A backend may run it on a process of its own with the per-turn
     * path's bounded wait (backgroundWaitSec, #193's timeouts, servers stopped at the answer), as Claude Code does
     * (#219 PR 4); one that ignores it ends the turn at its answer, and what's left in the background stops at release.
     */
    untilQuiet?: boolean;
    /** The session's side: permissions, usage, background tasks, wakes. */
    session: SessionHost;
    /** This turn's events and steering. */
    sink: TurnSink;
}

export interface OrchestratorServer {
    /** The server's name, as the backend's tools see it (mcp__<name>__<tool>). */
    name: string;
    url: string;
    /** The Authorization header (holds the token). */
    authorization: string;
    tools: string[];
    /** Each tool's argument names: a call naming others isn't one of these tools (served-tools.ts). */
    inputKeys?: Record<string, string[]>;
    /**
     * The tools that run Cavvy's checks (rules, mode, hooks) themselves when called: a backend can let the CLI's call
     * of one go unasked. The others (delegate, schedules, watches) are checked as any tool call, before they run.
     */
    checksItself?: string[];
    /** The tools that only read (their readOnlyHint): checked as read-only (BackendPermission.readOnly). */
    readOnly?: string[];
    /**
     * The tools the CLI's own mode decides on, as it does its own commands, where the others are approved ahead: it
     * asks (SessionHost.permission), has its reviewer judge the call, or lets it through. A call that comes was let through.
     */
    cliDecides?: string[];
    /** For the backend's system prompt, where its MCP server instructions don't reach the model. */
    instructions: string;
    /** How long a call may take, in seconds (a delegate call can wait an hour). */
    toolTimeoutSec: number;
}

export interface BackendResult {
    reason: TurnEndReason;
    /** The assistant's text over the whole turn. */
    text: string;
    /** Its answer: what it said last, without the narration on the way (what a sub-agent reports). Text when not given. */
    answer?: string;
    /** What the backend did, e.g. Bash(npm test). */
    actions: string[];
    error?: string;
    /** Background work stopped by this run, for a durable next-prompt reminder. */
    backgroundStopped?: string[];
    /** The session in resumeId couldn't be resumed (gone, or another folder's). */
    resumeFailed?: boolean;
    /** With resumeFailed: it was a fork, which the CLI can't make (its fork starts a new session, as it should). */
    forkUnsupported?: boolean;
    /**
     * Known not to have reached the CLI's session: an error before the prompt went (its process didn't start or
     * exited first, it isn't signed in where that's checked before the prompt goes), the CLI's own no (Codex answering
     * turn/start with an error), or a stop (aborted) before the prompt was sent. Not set when the CLI took the prompt
     * and then failed (it keeps that prompt in its session, #407), nor when that isn't known (Codex gone while
     * turn/start waited for its answer): those count as delivered.
     */
    refused?: boolean;
    /** It stopped on the plan's usage limit; `resetsAt` (ms) when the backend said when that lifts. */
    limit?: { resetsAt?: number; /** The window that's reached ("5-hour"), when known. */ window?: string };
    /** Stopped, but the CLI didn't say so in time (the user is told): it may still be at it, and take no prompt. */
    unanswered?: boolean;
}

export interface AgentBackendClient extends ProviderClient {
    readonly agentBackend: true;
    runTurn(t: BackendTurn): Promise<BackendResult>;
    /** Compact the backend session with the backend's own compaction. */
    compact(t: Omit<BackendTurn, "prompt" | "images"> & { instructions?: string }): Promise<BackendResult>;
    /** The user changed the permission mode while a turn runs. */
    setMode(m: PermissionMode): void;
    /**
     * They changed it with no turn of the agent's running here. Only for a backend whose CLI works on by
     * itself under a mode of its own: a turn it starts (Claude Code, Codex), or a sub-agent left working (Codex). The
     * others go by the session's mode as each turn starts.
     */
    setIdleMode?(): void;
    /** It can take over a turn its CLI started by itself (BackendTurn.adopt). */
    readonly adoptsTurns?: boolean;
    /**
     * On its live process, it can start its CLI while a turn's prompt is held, and send the prompt after (BackendTurn.held).
     * Not where the CLI has hooks of its own that run as it starts: they can write in the folder.
     */
    holdsPrompt?(cwd: string, accountId?: string): boolean;
    /** Start a new session's live process now, for a first prompt being typed: nothing goes to the model. Only where it `holdsPrompt`. */
    startAhead?(t: BackendTurn): Promise<void>;
    /**
     * Ask for background tasks of a session to stop (these, or every one): how each went. A stop counts once
     * the task is reported not running (SessionEvent background_task); none here means the backend can't.
     */
    stopBackground?(sessionKey: string, ids?: string[]): Promise<Record<string, BackgroundStop>>;
    /** Restart a session's live CLI process (it didn't answer an interrupt): what runs under it stops. */
    restart?(sessionKey: string): Promise<void>;
    /**
     * The session switched to another model (#412): the CLI's own goal, if it's going on, is paused in the CLI kept
     * for the session, so it starts no turns of its own for it, and one it started for it is stopped. Its background
     * work goes on. Returns the goal as paused, or undefined when there was none going on (or no CLI running). Throws
     * when the CLI didn't take the pause.
     */
    pauseGoal?(sessionKey: string): Promise<NativeGoal | undefined>;
    /**
     * A wake the session won't take over (it's on another model) that carries no report (a Claude Code monitor's
     * event: only the turn it starts sees its output): what that turn said, once it has ended (however long that
     * takes), or undefined for a
     * turn this backend doesn't have. Its events go nowhere else.
     */
    wakeReport?(w: BackendWake): Promise<string | undefined>;
    /**
     * Cavvy is done with this session (closed, cleared or replaced, Cavvy quitting) or sub-agent
     * (its run is over): stop the CLI process kept for it. What ran in it stopped with it, and is reported so
     * (SessionEvent background_task, status stopped, withProcess), as any loss of the process is. A session
     * already let go records nothing more: its log keeps those tasks running, so when it's opened again they
     * show as stopped when Cavvy quit, and the agent is told (src/agent/background.ts).
     */
    release?(sessionKey: string): Promise<void>;
    /** Stop every live CLI process it keeps (the client is dropped, or Cavvy quits), reported as release's are. */
    shutdown?(): Promise<void>;
}

/**
 * How a request to stop a background task went (see src/backends/live/tasks.ts StopResult). `ended`: it had
 * already ended on its own (before the stop, or while it was pending), so the stop wasn't what ended it.
 */
export type BackgroundStop = "stopped" | "timeout" | "failed" | "not_stoppable" | "unknown" | "ended";

/**
 * An ended turn as a backend keeps it for what comes between turns (wakes, a restart): its settings, host and sink,
 * without what it sent (the prompt, its images and files), which would otherwise stay in memory until the next turn.
 */
export function settledTurn(t: BackendTurn): BackendTurn {
    return { ...t, prompt: "", images: [], documents: undefined, request: undefined, requestAfter: undefined, preamble: undefined, goalContext: undefined };
}

export function isAgentBackend(c: ProviderClient | undefined): c is AgentBackendClient {
    return Boolean(c && (c as Partial<AgentBackendClient>).agentBackend === true);
}

/** Model info for a backend: the backend manages context, tools and pricing itself. */
export function backendModel(provider: string, id: string, name?: string, extra: Partial<ModelInfo> = {}): ModelInfo {
    return { provider, id, name, supportsTools: true, supportsImages: true, supportsReasoning: true, ...extra };
}
