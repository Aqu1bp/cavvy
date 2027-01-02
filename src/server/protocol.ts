// The GUI protocol: what Cavvy server and the GUI say to each other over
// the WebSocket. Shared by both sides, so it must stay pure TypeScript: no
// Bun, Node or DOM imports (the GUI bundles this file).
//
// Requests:  client -> { id, method, params }      server -> { id, result } | { id, error }
// Events:    server -> { event }                   (session timelines, sidebar updates, notifications)

import type { RpcFailure } from "./rpc-error";
import type { PermissionInfo, PermissionOption, ToolCategory } from "../permissions/approval-info";
export type { PermissionOption } from "../permissions/approval-info";
import type { ScheduleAction, ScheduleInfo } from "../agent/schedule-info";
export type { ScheduleAction, ScheduleInfo } from "../agent/schedule-info";
import type { NotifyKind } from "../agent/turn-end";
import type { SuggestionNote } from "../agent/suggestion-notes";
import type { DiagnosticReport } from "../lsp/diagnostics";
import type { BackgroundTaskInfo } from "../backends/live/info";
import type { TodoItem as TodoEntry } from "../transcript/steps";

export type { BackgroundTaskInfo } from "../backends/live/info";

/**
 * How a request to stop a background task went: stopped by it, not confirmed in time, refused, can't be stopped
 * alone, no such task, or it had already ended on its own (it keeps its own outcome).
 */
export type BackgroundStopResult = "stopped" | "timeout" | "failed" | "not_stoppable" | "unknown" | "ended";
import type { McpApprovalInfo, McpListInfo, McpServerInfo, McpServerStatus } from "../mcp/info";
import type { PluginListing, PluginScope } from "../plugins/info";
import type { Scheme as ThemeScheme, ThemeEntry } from "../themes/format";
import type { GhActed, GhAction, GhChoices, GhFiles, GhGuide, GhIssue, GhList, GhPull, GhView } from "./github/types";
export type * from "./github/types";

export const PROTOCOL_VERSION = 1;

import type { AttachedFrom, TextSource } from "../util/attachment";
export { ATTACH_LIMITS, type AttachedFrom } from "../util/attachment";

// Lives in src/util because provider serializers use it too and cannot import server code.
export { MEDIA_BUDGET, base64Size } from "../util/media";

/** A paste longer than this (characters or lines) becomes a "Pasted text" attachment instead of filling the box. */
export const LONG_PASTE = { chars: 4000, lines: 80 };

/** A file as it travels: its bytes and the name it was given. The server decides what it is. */
export interface WireFile extends TextSource {
    name: string;
    data: string /* base64 */;
}

/** What a prompt shows of an attached file: never its contents. */
export interface FileChip {
    name: string;
    kind: "text" | "pdf" | "saved";
    size: number;
    lines?: number;
    pasted?: boolean;
    from?: AttachedFrom;
}

import type { PermissionMode as PermissionModeId } from "../permissions/mode-list";
export type { PermissionModeId };
/** "persistent": only where a model's effortLevels has it. */
export type EffortLevel = import("../config/effort").Effort;
export type ToolCategoryId = ToolCategory;

/** A deleted session that session.restore can still put back. */
export interface TrashedSessionSummary {
    id: string;
    title: string;
    cwd?: string;
    projectName?: string;
    deletedAt: number;
    /** The server it was deleted on, for a window on the user's own computer (none: this machine's own). */
    machine?: string;
}

/** What's deleted on the user's servers, and the servers that didn't say (not answering, or too old to list). */
export interface ServersTrash {
    rows: TrashedSessionSummary[];
    silent: string[];
}

export { MODE_LABELS } from "../permissions/mode-list";

// ---------------------------------------------------------------------------
// Diffs

export interface DiffLine {
    t: "ctx" | "add" | "del";
    text: string;
    /** Line numbers in the old / new file. */
    a?: number;
    b?: number;
}

export interface DiffHunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: DiffLine[];
}

export interface FileDiff {
    path: string;
    status: "added" | "modified" | "deleted";
    added: number;
    removed: number;
    hunks: DiffHunk[];
    /** Hunks were cut to keep the message small. */
    truncated?: boolean;
    /** Not text, too big, or not saved: no hunks. */
    note?: string;
}

// ---------------------------------------------------------------------------
// Timeline: a session as the GUI draws it. Built live from agent events and
// rebuilt from the saved transcript on open, in the same shape.

/** "queued": the call has fully arrived and waits for another call in its response to finish before it runs. */
export type ToolStatus = "streaming" | "queued" | "running" | "awaiting" | "ok" | "error" | "denied";

export interface TextBlock {
    t: "text";
    id: string;
    text: string;
}

export interface ThinkingBlock {
    t: "thinking";
    id: string;
    /** Empty when `omitted`. */
    text: string;
    /** Its text wasn't sent (a finished turn sent whole: it's read only opened): session.block has it. */
    omitted?: true;
    startedAt?: number;
    durationMs?: number;
}

export interface SubagentInfo {
    label: string;
    tools: ToolBlock[];
    toolCount: number;
    tokens: number;
    startedAt: number;
}

/** A question the agent asked and what the user answered, as the chat shows it. `attached`: what came with it, by name. */
export interface AnsweredQuestion {
    question: string;
    answer: string;
    attached?: string;
}

export interface ToolBlock {
    t: "tool";
    id: string;
    name: string;
    title: string;
    category?: ToolCategoryId;
    /** The call's input, with long strings cut. */
    input?: Record<string, unknown>;
    status: ToolStatus;
    summary?: string;
    output?: string;
    outputTruncated?: boolean;
    diff?: FileDiff;
    /** What the language server found after an edit. */
    diagnostics?: DiagnosticReport;
    /** What the user answered, when it asked them: a row for each. */
    answers?: AnsweredQuestion[];
    images?: number;
    /** Its result's images, kept (session.toolImage): what the model looked at. */
    imageKeys?: string[];
    /** Live output while it runs (a shell command's tail). */
    progress?: string;
    /** Characters of input received while the model writes the call. */
    receiving?: number;
    /** The background shell a BashOutput or KillShell call is about: what it runs, and since when. */
    job?: { label: string; startedAt: number };
    startedAt?: number;
    durationMs?: number;
    /** Who approved it without asking: "sandboxed", "hook", or the auto-mode reviewer's reason. */
    approval?: string;
    sandboxed?: boolean;
    /** No longer sent: what a sub-agent does is its AgentRun's, which the call's row opens. */
    sub?: SubagentInfo;
    /** It runs a sub-agent: a Task call, or a task Claude Code or Codex delegated to another model. */
    agent?: boolean;
}

/**
 * A sub-agent of the session, for the bar above the input and its activity
 * view: a Task call, or a task Claude Code or Codex delegated to another
 * provider's model. Its id is the call that started it.
 */
export interface AgentRun {
    id: string;
    /** The turn the call is in. */
    turnId: string;
    /** A delegated task's id (task-1): what stops it. Task sub-agents stop with the turn. */
    taskId?: string;
    /** A sub-agent's own sub-agent (a delegated Codex task's, say): the agent whose activity has the call that started it. */
    parentId?: string;
    description: string;
    /** "general-purpose", "explore", or a custom agent type. */
    agentType: string;
    /** provider:model, when it isn't the session's own. */
    model?: string;
    effort?: EffortLevel;
    /** The instructions it was given (cut when long). */
    prompt?: string;
    status: "running" | "waiting" | "done" | "failed" | "stopped";
    startedAt: number;
    endedAt?: number;
    toolCount: number;
    tokens: number;
    /** What it's doing now: a tool's title, "Thinking", "Writing". */
    activity?: string;
    /** What it said and did, oldest first: its text, tool calls and notices (the most recent ones). */
    blocks: Block[];
    /** How many earlier blocks were dropped to keep the list short. */
    dropped?: number;
    report?: string;
    /** The last block of its earlier turns, when it started another (Codex's, messaged after it answered): its report is from what follows. */
    turnAfter?: string;
    /** From before the session was reopened: nothing of it runs. Only its call and result are known, unless a backend's turn ran it (then its steps are kept too). */
    replayed?: boolean;
    /**
     * Only what the list of sub-agents shows of it: its steps, its instructions and its report come with its turn
     * (session.turns), or on their own (session.agent). A session sends all of them only for the turns it sends.
     */
    partial?: true;
}

export interface NoticeBlock extends NoticeData {
    t: "notice";
    id: string;
    level: "info" | "warn" | "error";
    /** What it says (under `title`, when it has one). Plain text; `code` in backticks reads as code. */
    text: string;
    /** One short line each, folded under the text (TurnNotice.details). */
    details?: string[];
}

/**
 * What a notice is, beyond its text (#426), so it's drawn as what it is rather than as a sentence. Every field is
 * optional: a notice from before these (a plain string) is an info line, a warning or an error by its level.
 */
export interface NoticeData {
    /** A question of Codex's the user answered: a row, as a call's (ToolBlock.answers). */
    answered?: AnsweredQuestion;
    /** What the notice shows, where it isn't the message as said (a titled warning's body; Codex's words, without "Codex: "). */
    text?: string;
    /** The agent CLI that said it ("claude-code", "codex"): its logo is the icon, in place of a "Codex:" prefix. */
    source?: string;
    /** A short title (a warning's pill, an error card's sentence): `text` is then what folds under it. */
    title?: string;
    /** A link the CLI gave with it (its docs). */
    link?: string;
    /** An account switch: one line between turns. */
    account?: NoticeAccount;
    /**
     * Tasks a switch's restart stopped, said after its line was no longer the latest (a message came since): a line
     * of their own, which switches nothing.
     */
    stopped?: NoticeStopped;
    /** A plan limit: reached (warn), on credits (warn, `credits`), or stopping the turn (error). */
    limit?: NoticeLimit;
    /** The agent CLI compacted its context: a rule across the column, as Cavvy's own compaction is. */
    compacted?: true;
    /** An event the agent asked to be woken for joined the running turn: the bell, as a wake that starts a turn has. */
    wake?: true;
}

/** A background task an account switch's restart stopped. */
export interface StoppedTask {
    /** Its description (Claude Code's Bash `description`), or its command, cut short (Codex's have no description). */
    label: string;
    /** The whole command, when it isn't the label. */
    command?: string;
}

/**
 * A session's switch to another account of an agent CLI. Switches with no message between them are one notice,
 * the latest (Session.recordSwitch), with every task they stopped.
 */
export interface NoticeAccount {
    provider: string;
    /** The CLI's name ("Claude Code"). */
    cli: string;
    /** The account's display name. */
    name: string;
    /**
     * native: the same CLI session goes on, resumed natively (the account shares its history). returned: the earlier
     * thread this account finds is picked up again. handoff: a new thread is handed the conversation.
     */
    how: "native" | "returned" | "handoff";
    /** A handoff from a native session the new account can't resume. */
    dropped?: true;
    stopped?: StoppedTask[];
}

/** Background tasks an account switch's restart stopped, on a line of their own (NoticeData.stopped). */
export interface NoticeStopped {
    provider: string;
    /** The CLI's name ("Claude Code"). */
    cli: string;
    tasks: StoppedTask[];
}

/** A plan limit an account of an agent CLI reached. */
export interface NoticeLimit {
    provider: string;
    accountId: string;
    /** The account's display name. */
    name: string;
    /** The window that's reached ("5-hour", "Weekly"), when known. */
    window?: string;
    /** When it resets (ms), when known. */
    resetsAt?: number;
    /** Past it, turns go on, billed to credits. */
    credits?: true;
}

/** "resumed", "new thread": how a switch's conversation goes on, in a word. */
export function switchWord(how: NoticeAccount["how"]): string {
    return how === "handoff" ? "new thread" : "resumed";
}

/** What a switch's word means, for its tooltip and a screen reader. */
export function switchMeaning(a: NoticeAccount): string {
    const said =
        a.how === "native"
            ? "Same session, resumed: this account shares its history."
            : a.how === "returned"
              ? "Its earlier thread on this account is picked up again, with what happened since."
              : `New thread: this conversation was handed over${a.dropped ? " (this account doesn't share the earlier thread)" : ""}.`;
    return `Switched to ${a.cli} · ${a.name}. ${said}`;
}

/** The tasks a switch stopped, for a tooltip: each by its description, then its command (Codex's are their command). */
export function stoppedTasksTip(provider: string, tasks: StoppedTask[]): string {
    const line = (t: StoppedTask) => (provider === "codex" ? `$ ${t.command ?? t.label}` : t.command ? `${t.label}\n  $ ${t.command}` : t.label);
    return ["Stopped by the switch's restart:", ...tasks.map(line)].join("\n");
}

/** A switch as one line of text (the terminal, a copy, find): "Codex · Second · resumed", then what it stopped. */
export function accountNoticeText(a: NoticeAccount): string {
    const line = `${a.cli} · ${a.name} · ${switchWord(a.how)}`;
    const stopped = a.stopped ?? [];
    if (!stopped.length) return line;
    return `${line}\n${stoppedText(stopped)}`;
}

/** What a switch stopped, in a line: "Stopped: <its description>", or "3 tasks stopped". */
export function stoppedText(tasks: StoppedTask[]): string {
    return tasks.length === 1 ? `Stopped: ${tasks[0]!.label}` : `${tasks.length} tasks stopped`;
}

/**
 * A CLI's model catalog (its models, and their effort and speed options) is listed by its starting account only:
 * said where a session on another account picks a model.
 */
export function catalogSentence(cli: string, source: string, selected: string): string {
    return `${cli}'s model list, with each model's effort and speed options, comes from its starting account (${source}); ${selected} may not offer all of them.`;
}

export interface CompactBlock {
    t: "compact";
    id: string;
    summary: string;
    auto: boolean;
    /** Compacted while idle, before the prompt cache expired. */
    idle?: boolean;
}

/** Heads a conversation brought in from a Claude Code or Codex session. */
export interface ImportedBlock {
    t: "imported";
    id: string;
    /** "Claude Code" or "Codex". */
    source: string;
    /** When that session started. */
    startedAt?: number;
    /** Its earlier messages that weren't brought in. */
    omitted: number;
}

export interface ShellBlock {
    t: "shell";
    id: string;
    command: string;
    output: string;
    exitCode?: number | null;
    running: boolean;
}

export type Block = TextBlock | ThinkingBlock | ToolBlock | NoticeBlock | CompactBlock | ImportedBlock | ShellBlock | PeerBlock;

/** A message from the agent in another session that joined this turn: who sent it, and what it said. */
export interface PeerBlock {
    t: "peer";
    id: string;
    from: { id: string; title: string };
    text: string;
}

export type TurnStatus = "running" | "done" | "aborted" | "error" | "denied" | "max_turns" | "blocked";

export interface TurnPrompt {
    text: string;
    images?: number;
    /** A hash of the images (session.promptImages has them): the same key, the same images. Turn ids aren't kept across a reopen. */
    imagesKey?: string;
    /** Each image's width and height as shown (0, 0 when unknown): its place is kept while it's fetched. */
    imageSizes?: [number, number][];
    files?: FileChip[];
    /** Started by a slash command (/init, /review, custom commands, one its agent CLI runs itself). */
    command?: boolean;
    /** Started by a schedule, not the user: what it is ("Scheduled (every 10m)"). */
    scheduled?: string;
    /** Started by an event the agent asked to be woken for (a watched pull request, a monitor), not by the user. */
    wake?: boolean;
    /**
     * A wake that is the agent CLI's own turn, reporting on its background work (a command, a sub-agent, a monitor
     * ended): the GUI shows no row for it, and `text` as a line of the turn's work.
     */
    background?: true;
    /** A wake that is a message from the agent in another session: who sent it (`text` is the message). */
    from?: { id: string; title: string };
    /** Position of the prompt in the session's messages, when it can be rewound to. */
    index?: number;
    /**
     * Sent while a turn ran and joined it at its next step: the turn before ended for it, and this one carries
     * on its work (the GUI keeps their work open together until the last of them ends).
     */
    steered?: boolean;
}

export interface Turn {
    id: string;
    /** Stable file-history checkpoint whose raw snapshots describe this turn. */
    snapshotId?: number;
    prompt?: TurnPrompt;
    blocks: Block[];
    status: TurnStatus;
    startedAt?: number;
    endedAt?: number;
    /** Before the last compaction: shown, but no longer in the model's context. */
    archived?: boolean;
    /**
     * Sent with its work folded (session.open's and session.turns' `fold`): its tools without what only their opened rows
     * show (outputs, diffs past their first change, long inputs). session.turn has it whole, as its work is shown.
     */
    folded?: true;
    /** From a Claude Code or Codex session started elsewhere: shown, can't be rewound to. */
    imported?: boolean;
    /**
     * Where the message that started it sits in the session file: its segment
     * (compactions before it) and position there. Kept after a compaction, unlike
     * prompt.index; a search hit finds its turn by it.
     */
    pos?: { seg: number; index: number };
}

// ---------------------------------------------------------------------------
// Interactions: things the agent waits on the user for.

export interface PermissionInteraction extends PermissionInfo {
    kind: "permission";
    id: string;
    toolId?: string;
    diff?: FileDiff;
    preview?: string;
    /** The sub-agent asking (an AgentRun id), when one is. */
    agentId?: string;
}

export interface QuestionInteraction {
    /** The agent is still working and can take the answer as it goes. */
    nonblocking?: boolean;
    kind: "question";
    id: string;
    toolId?: string;
    question: string;
    options: { label: string; description?: string }[];
    multi: boolean;
    /** Send a form value exactly as typed. Keep abandoned values out of chat drafts. */
    formText?: boolean;
    /** Images and files can go with the answer. */
    attach?: boolean;
}

export interface PlanInteraction {
    kind: "plan";
    id: string;
    toolId?: string;
    plan: string;
}

/** The agent asks the user to type in a secret (RequestSecret). `name` and `purpose` are the model's words. */
export interface SecretInteraction {
    kind: "secret";
    id: string;
    toolId?: string;
    /** The environment variable it becomes. */
    name: string;
    purpose: string;
}

/**
 * Cavvy asks before something an agent set in motion that spends money or can't be taken back (creating a server,
 * deleting one). Asked in every permission mode: no mode, rule or reviewer answers it for the user.
 */
export interface ConfirmInteraction {
    kind: "confirm";
    id: string;
    toolId?: string;
    /** The question, without its mark: "Create a server for $12/month". */
    title: string;
    /** What it's about, as label and value: Name, Where, Size, System. */
    facts?: [string, string][];
    /** Commands that run on yes, as they'll run. */
    commands?: string[];
    /** The buttons: the one that goes ahead, one that asks for something else ("Change…"), and the way out. */
    yes: string;
    other?: string;
    no: string;
    /** Yes destroys something. */
    danger?: boolean;
}

/** One sign-in in a card that offers several (a new server's): what it is, and whether it's done. */
export interface SignInRow {
    target: string;
    name: string;
    /** "in": signed in (as `who`, when its CLI says). "none": its CLI isn't installed there. */
    state: "out" | "in" | "none";
    who?: string;
}

/**
 * Cavvy asks the user to sign in to something (RequestSignIn, or a feature that found it signed out) and runs
 * that sign-in itself. The card changes while it waits: the same id, sent again with what's new.
 */
export interface SignInInteraction {
    kind: "signin";
    id: string;
    toolId?: string;
    /** The server it happens on, by its name here. Left out: the machine this session runs on. */
    machine?: string;
    /** More than one to sign in to: the list, shown while `step` is "list". */
    rows?: SignInRow[];
    /** What is being signed in to now: its recipe's id and its name ("GitHub"). */
    target?: string;
    name?: string;
    /**
     * - list: `rows`, each with its own Sign in.
     * - ask: Sign in, Use a token (`canToken`), Later.
     * - browser: the CLI waits for the browser (`url` to open it again; `open`: nothing opened it, so the card must).
     * - code: `code` to enter at `url`.
     * - paste: the page at `url` gives a code to paste back.
     * - token: a masked field (`tokenUrl`: where to make one).
     * - typed: the CLI asks at a prompt; `term` is what it shows.
     * - command: nothing Cavvy can run itself; `command` is for the user to run in a terminal.
     */
    step: "list" | "ask" | "browser" | "code" | "paste" | "token" | "typed" | "command";
    /** One line under the question, where the risk is real ("Agents there can push as you"). */
    warning?: string;
    canToken?: boolean;
    /**
     * The page ends by calling this port on the CLI's machine, which isn't the one with the browser: the window brings
     * it over (servers.forward) and says so (action "port") before the link is offered.
     */
    forward?: number;
    url?: string;
    /** `url` without its scheme and query, to show ("github.com/login/device"). */
    site?: string;
    open?: boolean;
    code?: string;
    /** The code is no longer good: a new one is needed. */
    expired?: boolean;
    tokenUrl?: string;
    term?: string;
    command?: string;
    /** The terminal was opened with `command`: Done is offered. */
    ran?: boolean;
    /** May be kept for next time (a sign-in Cavvy didn't know). */
    canSave?: boolean;
    /** The CLI's own words on why it didn't work. */
    error?: string;
    /** The sign-in command ended without signing in: Try again starts it over. Without it, an error is about what was just entered, and the field still takes another. */
    ended?: boolean;
    /** Something is running that the card waits for (checking, sending the code). */
    busy?: boolean;
    /** Came from a list: Back returns to it. */
    back?: boolean;
}

export type SignInAction =
    | { action: "start" | "token" | "back" | "later" | "retry" | "ran" }
    | { action: "pick"; target: string }
    /** A pasted code or a token. */
    | { action: "submit"; value: string }
    /** Typed at the CLI's prompt. */
    | { action: "keys"; value: string }
    /** The user says they've run the command; `save` keeps it for next time. */
    | { action: "done"; save?: boolean }
    /** The window brought the card's `forward` port over, or couldn't (`error`). */
    | { action: "port"; error?: string };

export type Interaction = (PermissionInteraction | QuestionInteraction | PlanInteraction | SecretInteraction | SignInInteraction | ConfirmInteraction) & {
    /** When it was asked (ms since the epoch): how long it's been waiting, whenever the session is opened. */
    since?: number;
};

export type InteractionResponse =
    | { kind: "permission"; choice: PermissionOption["id"]; feedback?: string }
    /** `images`, `files`: what's attached to the answer, as session.send carries them (where the question takes them). */
    | { kind: "question"; answers?: string[]; images?: { mediaType: string; data: string }[]; files?: WireFile[] }
    | { kind: "plan"; approved: boolean; mode?: PermissionModeId; feedback?: string }
    /** No value: declined. The value goes to the session's memory and nowhere else. */
    | { kind: "secret"; value?: string }
    /** A step in the card, not an answer: the card stays until the sign-in is over. */
    | ({ kind: "signin" } & SignInAction)
    | { kind: "confirm"; choice: "yes" | "other" | "no" };

// ---------------------------------------------------------------------------
// Session state

export interface ModelSummary {
    ref: string;
    provider: string;
    providerName?: string;
    id: string;
    name: string;
    /** For an alias ("default"): the model the CLI listed it as, on account `resolvedFor` (ModelInfo). */
    resolvedModel?: string;
    resolvedFor?: string;
    contextWindow?: number;
    maxOutput?: number;
    pricing?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    pricingEstimated?: boolean;
    supportsImages?: boolean;
    supportsPdf?: boolean;
    supportsReasoning?: boolean;
    effortLevels?: EffortLevel[];
    /** The one it runs at when none is asked for, where its provider says (Codex). */
    defaultEffort?: EffortLevel;
    supportsFastMode?: boolean;
    deprecated?: boolean;
    /** Its provider was removed or turned off: it can't run until another model is picked. */
    unavailable?: true;
    /**
     * false: a message sent while it works can't join the running turn (its agent CLI takes none mid-turn), so it
     * waits for the turn's end, and nothing offers to steer. Missing: it can (Cavvy's own models, Claude Code, Codex).
     */
    steers?: false;
}

export type { TodoEntry };

export type SessionStatus = "idle" | "running" | "waiting" | "error";

/** One MCP resource as the composer's @ menu shows it; `mention` is what goes after the @. */
export interface McpResourceInfo {
    server: string;
    uri: string;
    name: string;
    title?: string;
    description?: string;
    mention: string;
}

export interface McpStatus {
    name: string;
    status: McpServerStatus;
    tools: number;
    /** Resources (and templates) and prompts it offers, when it offers any. */
    resources?: number;
    prompts?: number;
    error?: string;
    source: "settings" | "project";
    /** A project server's approval (no fingerprint: session.mcp has that). */
    approval?: McpApprovalInfo;
}

/** The latest plan the session presented (ExitPlanMode), answered or not: its id is the tool call's (or the request's). */
export interface PlanRef {
    id: string;
    title: string;
    at: number;
}

/**
 * A plan taken to a new worktree, recorded in both sessions: in the planning
 * session as "to" (where it went), in the new one as "from" (where it came from).
 */
export interface PlanLink {
    role: "from" | "to";
    /** The other session's id. */
    session: string;
    /** The planning session's title, when the link was made. */
    title?: string;
    /** The planning session's folder. */
    folder: string;
    /** The new worktree. */
    path: string;
    branch: string;
    /** What the branch started from, as the user named it (the commit when they didn't). */
    base?: string;
    at: number;
    /** The plan it carried out: the planning session's ExitPlanMode call (PlanRef.id). Missing from older links. */
    plan?: string;
}
export type { McpApprovalInfo, McpListInfo, McpServerInfo, McpServerStatus };

/**
 * A task an agent suggested (SuggestTask / suggest_task), shown as a card the user starts or dismisses. Its id is the
 * tool call's. pending: waiting for the user. starting: a window claimed it and is starting it (session.suggestion
 * "claim"). started: a session took it. dismissed: the user set it aside (Restore puts it back to pending).
 */
export type SuggestionStatus = "pending" | "starting" | "started" | "dismissed";

export interface SuggestionState {
    id: string;
    title: string;
    /** The new session's first message, as the agent wrote it. Missing on older resolved ones (not sent). */
    prompt?: string;
    /** One sentence: what the agent saw, and where. */
    why: string;
    /** What the agent proposed for the new session; the card preselects it when the target machine has it. */
    hint?: { model?: string; effort?: EffortLevel };
    /** When it was suggested, ms. */
    at: number;
    state: SuggestionStatus;
    /** Set once started. */
    started?: SuggestionStarted;
    /** The last Start that failed (it went back to pending): what to show. Cleared by the next claim. */
    failed?: string;
    /** starting: when it was claimed, ms. A minute on with no started or failed (its window gone), claim may take it over. */
    claimedAt?: number;
    /** Where its turn is (as Turn.pos), so a window can go to its card in turns it hasn't fetched. Missing from older servers. */
    pos?: { seg: number; index: number };
}

export type { SuggestionNote };

/** A task waiting for the user, as the Suggested page lists it: its card (SuggestionCard) is asked for when it's opened. */
export interface SuggestionRow {
    /** The session its agent suggested it in, and its id there. */
    session: string;
    id: string;
    title: string;
    /** When it was suggested, ms. */
    at: number;
    /** The repository's main checkout. */
    project: string;
    /** Its session's title, shortened. */
    from?: string;
    /** The server its session is on; none: the machine asked. */
    machine?: string;
    /** What the agent that sorted the list says of it; none: suggested since. */
    note?: SuggestionNote;
}

/** What the Suggested page lists. `silent`: the servers that didn't answer: theirs aren't known, which isn't none. */
export interface SuggestionList {
    rows: SuggestionRow[];
    silent: string[];
    /** Sessions sorting a project's tasks now. */
    sorting?: SuggestionSort[];
}

export interface SuggestionSort {
    session: string;
    project: string;
    /** As SuggestionRow.machine. */
    machine?: string;
}

/** A suggested task as the message box's @ offers it. */
export interface SuggestionMatch {
    title: string;
    /** Nothing is left to do: why. */
    done?: string;
}

/** One waiting task with what its card starts from, read without opening its session. */
export interface SuggestionCard {
    suggestion: SuggestionState;
    from: SuggestionFrom;
}

/** The suggesting session, as a card needs it. */
export interface SuggestionFrom {
    title: string;
    cwd: string;
    model?: string;
    effort?: EffortLevel;
    /** Its folder is in a Git repository: a new worktree can be made there. */
    git: boolean;
}

/** Where a suggestion went. */
export interface SuggestionStarted {
    sessionId: string;
    /** The machine it runs on, as the window that started it names it; none: the suggesting session's own. */
    machine?: string;
    title: string;
    cwd: string;
    worktree?: { path: string; branch: string };
    at: number;
    /** It started, but its first message wasn't sent (StartTaskResult.failed). */
    problem?: string;
}

/** Where a session came from, when it was started from a suggestion: in its state, and its file. */
export interface SuggestedBy {
    /** `<suggesting session id>#<suggestion id>`: tasks.start's idempotency key. */
    key: string;
    /** The suggesting session's id. */
    session: string;
    /** Its title, when the task was started. */
    title: string;
    /** Its machine, as the starting window names it; none: the same machine as this session. */
    machine?: string;
}

/** Start a suggested task: a session on this machine (the target), attributed to the user. */
export interface StartTaskParams {
    /** The folder, on this machine. */
    cwd: string;
    /** The session's title. */
    title: string;
    /** Its first message, sent as the user's. */
    prompt: string;
    /** "provider:model". */
    model: string;
    effort?: EffortLevel;
    /** In a new managed worktree of the folder's repository, on an automatic branch `fix/<slug>` (`-2`, `-3` if taken). */
    worktree?: boolean;
    /** A managed worktree an earlier attempt made (StartTaskResult.worktree.path), to start in instead of making one. */
    resume?: string;
    origin: SuggestedBy;
}

/**
 * Checks fail before anything is made, as an RpcError with one of these codes (needs_trust carries the folder):
 * no_folder, needs_trust, model_unavailable, effort_unavailable, not_git, worktree_failed. Once the session is made:
 * model_unavailable, send_failed, or blocked (a UserPromptSubmit hook refused the prompt; its reason is the message),
 * and the session goes. `failed` is only for failures after something was kept: the worktree (resume it), or the
 * session too (open it).
 */
export type StartTaskCode = "no_folder" | "needs_trust" | "model_unavailable" | "effort_unavailable" | "not_git" | "worktree_failed" | "send_failed" | "blocked";

export interface StartTaskResult {
    sessionId?: string;
    title: string;
    cwd: string;
    worktree?: { path: string; branch: string };
    /** A session from an earlier call with the same origin key: nothing new was made. */
    existing?: true;
    failed?: { message: string; code?: StartTaskCode | string; folder?: string };
}

/**
 * session.suggestion's actions. claim: pending → starting, refused (RpcError) unless pending or a claim a minute old
 * with no word since (claimedAt: a repeat tasks.start on the same machine finds the session it made) ("not_pending"), or while
 * another Cavvy process (a terminal) holds the session ("held": "Close this session in the terminal to start it.").
 * started / failed: after tasks.start (failed goes back to pending, with the message); with the claim's claimedAt (send it), refused
 * ("superseded") when another window has taken the claim over since; once one has, only a matching claimedAt is taken. Each machine finds only its own earlier start: a
 * start taken over onto another machine can make a second session. dismissed: from pending.
 * pending: Restore, from dismissed.
 */
export type SuggestionAction =
    | { action: "claim" }
    | { action: "started"; started: SuggestionStarted; claimedAt?: number }
    | { action: "failed"; message: string; claimedAt?: number }
    | { action: "dismissed" }
    | { action: "pending" };

/**
 * A queued message: "steer" joins the running turn at its next step, "queue" waits for it to end,
 * "turn" must wait (images, files, commands), "held" waits for the user: it came back after a restart, or the
 * session's CLI account was removed (queuedWhy says so; picking an account sends it).
 */
export type QueuedMode = "steer" | "queue" | "turn" | "held";

/** What a message sent while a turn runs does (the followUpBehavior setting, or the opposite key). */
export type FollowUpMode = "steer" | "queue";

/** A /goal set in the session (src/agent/goal.ts): it keeps working, turn after turn, until a check finds the condition holds. */
export interface GoalState {
    condition: string;
    /** active: working or about to; checking: the check is running; waiting: on background tasks or a retry; paused: until the user's next message. */
    state: "active" | "checking" | "waiting" | "paused";
    /** When it was set (or restored), ms. */
    since: number;
    /** Turns checked so far. */
    turns: number;
    /** Tokens spent since it was set. */
    tokens: number;
    /** The last check's reason. */
    lastReason?: string;
    /** Why it's paused or waiting. */
    note?: string;
    /** When a retry is due (waiting), ms. */
    retryAt?: number;
    /** Who checks: a separate model, the working model's own report, or the agent CLI's own /goal (Claude Code, Codex). */
    judge: "model" | "self" | "native";
    /** judge "native": the CLI that keeps the goal ("Claude Code"), and whether it can be paused (Codex's can). */
    by?: string;
    canPause?: boolean;
}

/**
 * Another worktree of the session's repository, which the agent moved into: Claude Code's EnterWorktree (or a turn it
 * began there), Cavvy's own EnterWorktree, a cd. The header shows its branch, and the diff reader opens on it.
 */
export interface WorkingIn {
    /** As `git worktree list` gives it. */
    path: string;
    branch?: string;
    /** Its commit, when it's on none (detached HEAD). */
    head?: string;
    /**
     * SessionState.workedIn: the session made it on a branch of its own from the main branch (worktree-owners.ts) and
     * no turn of its recorded what it changed there (a session from before turns did): that branch stands for its work,
     * counted whole against the main branch. Unset once a turn has: then it's what its turns changed there, like
     * anywhere else. Left out by older servers.
     */
    owned?: true;
}

export interface SessionState {
    accounts?: Record<string, string>;
    /**
     * The CLI (its provider id) whose account this session used was removed, and messages wait for the user to pick
     * another (#410): the model picker opens on its accounts. Unset once one is picked, or nothing waits.
     */
    accountNeeded?: string;
    id: string;
    cwd: string;
    projectName: string;
    /** As SessionSummary.from: here too, as one not sent yet is in no list. */
    from?: string;
    title?: string;
    createdAt: number;
    /** Saved to disk (after the first message). */
    persisted: boolean;
    trusted: boolean;
    /** The branch of the session's own folder. */
    branch?: string;
    /** The other worktree of the session's repository the agent works in now; unset while it works in the session's own folder. */
    workingIn?: WorkingIn;
    /**
     * The other worktree the session's latest work is in (TurnSnapshots.workedIn), when its last turn that changed
     * anything changed it there and not in its own folder, unless the agent works in another one (workingIn): the
     * header names it, with what the session changed there.
     */
    workedIn?: WorkingIn;
    /**
     * The session's own folder is a worktree it made on a branch of its own (a new chat's own worktree) and none of its
     * turns has ended yet: that branch's Branch view stands for its work, and is what the title bar, the side panel and
     * the diff reader count. Unset once a turn has ended: they count This session, as in any folder.
     */
    ownBranch?: true;
    model?: ModelSummary;
    /** The model id the CLI said it served for the model (an alias's resolution, on the session's account); unset until its first usage. */
    servedModel?: string;
    mode: PermissionModeId;
    bypassAllowed: boolean;
    effort?: EffortLevel;
    fastMode?: boolean;
    status: SessionStatus;
    busy: boolean;
    /** The spinner line: what it's doing right now. */
    activity?: { label: string; since: number; detail?: string; /** An idle compaction: what the user does next takes over from it. */ idle?: boolean };
    contextTokens: number;
    /**
     * Context, in tokens, at which this session compacts on its own: an agent CLI's auto-compact setting for
     * this model and account (Claude Code's /autocompact window, Codex's model_auto_compact_token_limit), where Claude
     * Code says it compacts by itself, or Cavvy's own threshold. Absent when compaction is off here, or the CLI decides.
     */
    compactAt?: number;
    cost: number;
    /** Some usage had no known price: `cost` leaves it out (it isn't free). */
    costUnknown?: boolean;
    tokensIn: number;
    tokensOut: number;
    todos: TodoEntry[];
    queued: string[];
    /** Each queued message's id, in the same order (for session.dequeue). */
    queueIds: number[];
    /** What each queued message carries besides its text ("report.log, 1 image"), "" for nothing. */
    queuedAttached?: string[];
    /** What each queued message will do (missing from older servers: all "steer"). */
    queuedModes?: QueuedMode[];
    /** Why each queued message can't join a running turn ("" when it can): a command, or what it carries. */
    queuedWhy?: string[];
    interactions: Interaction[];
    mcp: McpStatus[];
    /** Files this session's edit tools changed (the Changes panel). */
    filesChanged: number;
    /** Counts each edit its tools made, to a file already changed too: what shows the changes reads again on it. Not sent by older servers. */
    edits?: number;
    /** Background shells started by the agent. */
    shells: { id: string; command: string; running: boolean; exitCode: number | null; startedAt: number; /** Started by Monitor: its lines wake the agent. */ monitor?: { description: string; events: number; expiresAt: number } }[];
    /** What the agent is watching in the background (pull requests): each wakes it when there's news. */
    watches?: WatchInfo[];
    /**
     * The session's background work, whoever runs it: an agent CLI's background sub-agents, shells and monitors,
     * the tasks it delegated to other models, and Cavvy's own background shells and monitors. Running ones,
     * and those that stopped when Cavvy quit (lost) until the agent is told. Missing from older servers.
     */
    backgroundTasks?: BackgroundTaskInfo[];
    plan?: PlanRef;
    planLinks?: PlanLink[];
    /** Tasks its agent suggested, oldest first (none rewound away). */
    suggestions?: SuggestionState[];
    /** Started from another session's suggestion. */
    suggestedBy?: SuggestedBy;
    /** Forked from this session (its title then). */
    forkOf?: { id: string; title: string };
    /** Its side chat, while one is open (session.sideChat), and whether it's working or waiting on the user. */
    sideChat?: { id: string; status?: SessionStatus };
    /** A side chat's: the session it's about. Never listed with the sessions. */
    sideOf?: string;
    /** The names of the secrets the user gave this session (never their values). */
    secrets: string[];
    /** Its schedules (/loop, cron jobs, the resume after a usage limit), soonest first as the server keeps them. */
    schedules: ScheduleInfo[];
    /** The session's /goal, while one is set. */
    goal?: GoalState;
    /** The orchestrated work it leads or works on (docs/orchestrate.md). */
    orchestrate?: WorkView | WorkMemberView;
}

/** How a task of orchestrated work stands. */
export type WorkTaskState = "waiting" | "working" | "checking" | "merging" | "done" | "failed" | "cancelled";

export interface WorkTask {
    id: string;
    title: string;
    state: WorkTaskState;
    /** The tasks it waits for. */
    needs?: string[];
    /** Its agent's chat now: the worker's, or the one checking it. */
    session?: string;
    /** The server it runs on; none: the lead's machine. */
    machine?: string;
    /** "provider:model". */
    model?: string;
    /** What its agent does now, in a few words. */
    activity?: string;
    since?: number;
    endedAt?: number;
    added?: number;
    removed?: number;
    /** Its agent waits for the user. */
    asks?: true;
    /** The user stopped its agent. */
    held?: true;
    /** Waits for a usage limit, until then. */
    until?: number;
    /** Tried again then, after an error. */
    retryAt?: number;
    /** Its machine can't be reached: it starts over on another one then. */
    movesAt?: number;
    /** How often a check sent it back. */
    rounds?: number;
    /** Why it failed, or what its agent waits for. */
    note?: string;
}

/** A machine the work's agents run on. */
export interface WorkMachine {
    /** The server's name; "" the lead's machine. */
    name: string;
    agents: number;
    /** How many it takes at once. */
    most: number;
    /** How busy its processor is, 0 to 1. */
    load?: number;
    away?: "reconnecting" | "offline";
    /** Why the work doesn't use it. */
    problem?: string;
}

/** Orchestrated work, as its lead's window shows it. */
export interface WorkView {
    role: "lead";
    state: "working" | "paused" | "done" | "stopped";
    /** Why it's paused. */
    note?: string;
    branch: string;
    since: number;
    endedAt?: number;
    tasks: WorkTask[];
    machines?: WorkMachine[];
    /** The whole is being checked against the user's words. */
    checking?: { session?: string; asks?: true };
    /** The user stopped the lead: it waits for them, and its team goes on. */
    held?: true;
    until?: number;
    retryAt?: number;
    /** What's left for the user. */
    left: string[];
    added?: number;
    removed?: number;
    /** The pull request it made. */
    pr?: string;
    /** The lead's turn it ended with, by its place (Turn.pos, "seg:index"): how it ended shows under it. */
    endTurn?: string;
}

/** The same work, in one of its agents' chats. */
export interface WorkMemberView {
    role: "worker" | "checker";
    lead: { id: string; title: string };
    task?: string;
    machine?: string;
    held?: true;
    /** Its task is done and merged: what comes next is the lead's. */
    done?: true;
    team?: WorkView;
}

/** A machine orchestrated work can use, as Home offers it. */
export interface WorkPlace {
    /** The server's name; "" this machine. */
    name: string;
    cores: number;
    memoryGb: number;
    /** How many agents it takes at once. */
    most: number;
    /** Why it can't be used. */
    problem?: string;
}

/** Which turns to include when a window opens a chat, imports it or opens a fork. */
interface SessionFirstPage {
    last?: number;
    budget?: number;
    fold?: boolean;
    /** The window can apply history.counts after a first page with provisional totals. */
    historyCounts?: boolean;
}

export interface SessionSnapshot {
    state: SessionState;
    turns: Turn[];
    agents: AgentRun[];
    seq: number;
    /** Whose `seq` it is: the session as the server has it read in now (session.open's `since`). */
    epoch?: string;
    /** Turns before these that weren't sent (session.open's `last`): session.turns has them.
     * A first page returned while older segments load has a lower bound until history.counts. */
    earlier?: number;
    /** Sub-agents not sent (finished, of those turns): session.agentList has them. */
    agentsMore?: AgentsMore;
    /** A fork still being made (session.fork's `soon`): how it will look. Not watched: session.open it. */
    making?: true;
}

/**
 * What a window that had the session open missed while its connection was down (session.open's `since`): the ops
 * after its `seq`, in order, and the `seq` they come to. In place of a snapshot when they're all still to be had.
 */
export interface SessionResumed {
    resumed: true;
    seq: number;
    ops: SessionOp[];
}

/** How many of its sub-agents a window hasn't been sent, and how many of those failed (its Finished fold counts them). */
export interface AgentsMore {
    count: number;
    failed: number;
}

/** Turns before one a window has (session.turns), as they are when sent: later ops apply to them too. */
/** Where Find found a query in a turn (session.find): the turn, the part ("prompt", or a block's id), which match in it, and where the turn is. */
export interface SessionFindMatch {
    turnId: string;
    part: string;
    n: number;
    pos?: { seg: number; index: number };
    /** In the turns the window holds a gap for (SessionView.gap), after its turn `after`: not before the window's first. */
    gap?: true;
}

export interface SessionTurnsPage {
    turns: Turn[];
    /** Turns before these, still not sent. */
    earlier: number;
    /**
     * Turns between the last of these and `before` not sent (`upTo` kept to a page around the one asked for): the
     * window has a gap there, filled a page at a time (`after`).
     */
    skipped?: number;
    seq: number;
    /** The sub-agents of these turns, whole (the window had only what its list shows of them: AgentRun.partial). */
    agents?: AgentRun[];
}

/** A change to a session's timeline or state. Applied identically on both sides (applyOp). */
export type SessionOp =
    | { op: "state"; patch: Partial<SessionState> }
    | { op: "turn"; turn: Turn }
    | { op: "turn.patch"; turnId: string; patch: Partial<Omit<Turn, "blocks" | "id">> }
    /** A turn taken back (a steer its CLI never took). */
    | { op: "turn.remove"; turnId: string }
    | { op: "block"; turnId: string; block: Block; parent?: string }
    | { op: "block.patch"; turnId: string; blockId: string; patch: Partial<Block>; parent?: string }
    | { op: "block.remove"; turnId: string; blockId: string }
    | { op: "append"; turnId: string; blockId: string; field: "text" | "progress" | "output"; text: string }
    /** `earlier`: turns before these that weren't sent (session.turns has them), as a long session opens. */
    | { op: "reset"; turns: Turn[]; agents?: AgentRun[]; earlier?: number; agentsMore?: AgentsMore }
    /** The whole chat, once a first open has built its older segments. Each window has its own page of it. */
    | { op: "history.counts"; turns: number; agents: number; failed: number }
    /** A sub-agent started (or replaced, with the same id). */
    | { op: "agent"; agent: AgentRun }
    | { op: "agent.patch"; id: string; patch: Partial<Omit<AgentRun, "id" | "blocks">> }
    /** Adds a block to a sub-agent's activity, or replaces the one with that id. */
    | { op: "agent.block"; id: string; block: Block }
    | { op: "agent.block.patch"; id: string; blockId: string; patch: Partial<Block> }
    | { op: "agent.append"; id: string; blockId: string; field: "text" | "progress"; text: string };

// ---------------------------------------------------------------------------
// Sidebar

export interface SessionSummary {
    id: string;
    cwd: string;
    projectName: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    messages: number;
    status: SessionStatus;
    /** The first pending request, including sessions no client has open. */
    waitingKind?: Interaction["kind"];
    /** Start of the visible turn, independent of its current tool or activity. */
    turnStartedAt?: number;
    pinned: boolean;
    archived: boolean;
    /** Set aside: done with for now, listed apart from the sessions still in play. */
    settled: boolean;
    /** Snoozed: out of the list until then (or until it needs you), under Snoozed. */
    snoozedUntil?: number;
    /** Its last turn didn't finish: stopped, or cut off when Cavvy quit or stopped while it worked. */
    stopped?: true;
    /** It woke from a snooze and hasn't been opened since. */
    woke?: true;
    /**
     * It was at work (or waiting on the user) when its machine was last heard from, and that machine can't be heard
     * now: being reached again, or not. What it does meanwhile isn't known (`status` says idle).
     */
    away?: "reconnecting" | "offline";
    /** When a window last showed it with something new to see, by its machine's clock: before `updatedAt`, it's unread. */
    seenAt?: number;
    /** Never settled by itself (Settings → General, "Settle idle sessions after"). */
    neverSettle?: true;
    /** The model it last used ("provider:id"). */
    model?: string;
    /** Loaded in the server right now. */
    live: boolean;
    /** The folder it was started from, when that isn't its own: Cavvy made it a worktree there. Listed under that project. */
    from?: string;
    /** Started with other models from one prompt (runs.start). */
    run?: RunMember;
    /** It leads orchestrated work that isn't over: how much of its plan is done. */
    team?: { done: number; of: number; paused?: true };
    /** Suggested tasks waiting for the user (pending); set for loaded sessions only. */
    suggested?: number;
    /**
     * The server it runs on; none: the user's own computer. Never sent: a window that lists every machine's sessions
     * sets it, from where it heard of each (gui/src/components/OtherMachines.tsx).
     */
    machine?: string;
    /** Never sent: the row a window shows for a fork it shows before it's made (gui/src/state/app.ts forkSession). */
    making?: true;
}

export interface SessionLists {
    sessions: SessionSummary[];
    archived: SessionSummary[];
    seq: number;
    /** A remote client may keep this exact answer as the starting point for its next list. */
    version?: string;
    /** Present only for a matching version. Start with that list, drop these ids, then put in the rows above. */
    changes?: { from: string; removed: string[] };
    /** Just the first screen. Ask again without `front` for everything else. */
    partial?: true;
}

export type RunOutcome = "working" | "done" | "stopped";

/** A session's place in a run: which run, and which of its models it is. */
export interface RunMember {
    id: string;
    /** The prompt's start, as the run's sessions are grouped under. */
    label: string;
    /** The folder it was started from. */
    cwd: string;
    model: string;
    modelName: string;
    /** Its place among the run's models, from 0, in the order they were sent to: the same however its sessions are listed. */
    order?: number;
    /** Latest result, kept when the session unloads or the server restarts. */
    outcome?: RunOutcome;
}

/** How a provider is paid for: the user's plan (Claude Code, Codex), on this machine, or per token through a key. */
export type Billing = "plan" | "local" | "api";

export const MIN_MODELS = 2;
export const MAX_MODELS = 4;

/** Check the same known capabilities before sending a comparison and before starting any worktrees. */
export function comparisonMediaProblem(model: Pick<ModelSummary, "name" | "supportsImages" | "supportsPdf">, images: boolean, pdf: boolean) {
    if (pdf && model.supportsPdf === false) return `${model.name} can't read PDFs. Remove the PDF or pick another model.`;
    if (images && model.supportsImages === false) return `${model.name} can't read images. Remove the image or pick another model.`;
}

/** The same prompt to 2-4 models, each in a new worktree of `path`'s repository from its HEAD. */
export interface StartRunParams {
    path: string;
    /** "provider:id" refs. */
    models: string[];
    text: string;
    images?: { mediaType: string; data: string }[];
    files?: WireFile[];
    mode?: PermissionModeId;
    /** The branch every worktree starts from, by its full name (as session.create's `worktree.from`); none: the folder's commit. */
    from?: string;
    /** The user agreed to more than two paid-API models. */
    confirmPaid?: boolean;
}

/** One per model, in the order asked: started, or why not (with the worktree, when one was made). */
export type RunResult =
    | { model: string; modelName: string; ok: true; sessionId: string; branch: string; path: string }
    | { model: string; modelName: string; ok: false; error: string; branch?: string; path?: string };

/** A conversation started in the Claude Code or Codex CLI, offered for import. */
export interface CliSessionInfo {
    source: "claude-code" | "codex";
    id: string;
    /** The CLI's own title, else the first prompt (cut short). Redacted. */
    title: string;
    startedAt?: number;
    updatedAt: number;
    /** Prompts and replies; at least this many when `partial`. */
    messages: number;
    partial: boolean;
    model?: string;
    /** The Cavvy session that already holds it. */
    cavvyId?: string;
    /** Changed in the last couple of minutes: it may still be open in a terminal. */
    recent: boolean;
}

export interface CliSourceInfo {
    source: "claude-code" | "codex";
    /** "Claude Code" or "Codex". */
    name: string;
    /** Turned on in Settings → Providers (import needs it). */
    enabled: boolean;
    /** Sessions of this folder not listed. */
    more: number;
    /** Ones already in Cavvy not listed (they have a limit of their own). */
    moreInCavvy: number;
}

export interface CliSessionsList {
    sources: CliSourceInfo[];
    /** Both sources, newest first; ones already in Cavvy have `cavvyId` (and don't count toward the limit). */
    sessions: CliSessionInfo[];
}

/** A message that matched a search of every session's text. */
export interface SessionSearchHit {
    id: string;
    title: string;
    cwd: string;
    projectName: string;
    archived: boolean;
    /** The segment (compactions before it) and position of the matched message, as Turn.pos has them. */
    seg: number;
    index: number;
    role: "user" | "assistant";
    /** A short stretch of the message around the match, redacted. */
    snippet: string;
    /** Where the match is in the snippet (absent when redaction swallowed it). */
    match?: [number, number];
    /** When the matched message's turn started, or the session's last change when that isn't known. */
    at: number;
    /** The server it's on, when it isn't the machine that was asked (a search on the user's computer looks on its servers too). */
    machine?: string;
}

/**
 * Lower case that keeps every position where it was ("İ" stays as it is
 * rather than turning into two characters) and doesn't depend on the letters
 * around it, so where a match is found in the folded text is where it is in
 * the original. Server search and the GUI's find bar both match with it.
 */
export function foldCase(s: string): string {
    let l = s.toLowerCase();
    if (l.length !== s.length) {
        l = "";
        for (const ch of s) {
            const x = ch.toLowerCase();
            l += x.length === ch.length ? x : ch;
        }
    }
    // Σ lowers to ς at the end of a word and σ elsewhere: "ΟΣ" in "ΟΣΑ" must still match.
    return l.includes("ς") ? l.replace(/ς/g, "σ") : l;
}

export interface SessionSearchResult {
    hits: SessionSearchHit[];
    /** The time or size budget ran out before every session was read. */
    partial: boolean;
    /** A machine did not answer. Unlike a partial scan this does not trigger another round. */
    unavailable?: boolean;
    /** A newer search from the same window replaced this one; its hits are dropped. */
    stale?: boolean;
    /** These are this machine's own: its servers hadn't answered yet. Asked again with `rest`, theirs come with them. */
    pending?: boolean;
}

export interface ProjectInfo {
    path: string;
    name: string;
    exists: boolean;
    trusted: boolean;
    /** Configuration that trusting the folder would turn on. */
    needsTrust: string[];
    /** Nothing to turn on, but the user hasn't said they trust it: edits aren't checked for errors until they do. */
    askTrust?: boolean;
    branch?: string;
    git: boolean;
    /** The project the folder belongs to: a worktree's is its repository's main checkout, any other folder is its own. An older server doesn't say. */
    project?: string;
    /** A new session here can have a worktree of its own (session.create's `worktree`). An older server doesn't say. */
    ownWorktree?: true;
    /**
     * What that worktree starts from with nothing picked, when it isn't the folder's own commit (worktree.baseRef
     * "fresh"): origin/main, say. Said with startMode. An older server (no `project`) may start one elsewhere without
     * saying, and starts none from a branch picked (session.create's `worktree.from`).
     */
    worktreeFrom?: string;
    /** The mode a session made here starts in when none is asked for (projects.inspect and projects.trust say; an older server doesn't). */
    startMode?: PermissionModeId;
    openedAt?: number;
}

export interface WorktreeInfo {
    path: string;
    branch?: string;
    head?: string;
    detached: boolean;
    current: boolean;
    exists: boolean;
    /** Empty string means locked/prunable without a reason. */
    locked?: string;
    prunable?: string;
    /** The repository's main worktree (Git lists it first). */
    main: boolean;
    /** Inside <main worktree>/.claude/worktrees/, where Cavvy creates them and may remove them. */
    managed: boolean;
}

/** A sub-agent working in a worktree, by the paths its recent tool calls name. */
export interface WorktreeAgent {
    id: string;
    /** The session whose sub-agent it is. */
    sessionId: string;
    description: string;
    /** Waiting for an answer (a permission), not running. */
    waiting: boolean;
}

/** One of a session's repository's worktrees, as the diff reader lists them to look at. */
export interface SessionWorktreeInfo extends WorktreeInfo {
    /** The running sub-agents of the sessions loaded in the server that work in it. */
    agents?: WorktreeAgent[];
    /** What `ahead` and `behind` count from: the branch the Branch view compares with by default. */
    base?: string;
    /** Commits on its HEAD that `base` doesn't have. */
    ahead?: number;
    /** Commits on `base` that its HEAD doesn't have. */
    behind?: number;
    /** When its HEAD commit was made (ms since the epoch). */
    committedAt?: number;
}

/** Removed, or not yet: these ignored files (the first few of `total`) would be deleted with it. */
export type RemoveWorktreeResult = { removed: true } | { removed: false; ignored: string[]; total: number; confirm: string };

/** A worktree on a new branch; without `location` it goes in <main worktree>/.claude/worktrees/<folder>. */
export interface CreateWorktreeParams {
    /** A folder in the repository (any of its worktrees). */
    path: string;
    branch: string;
    /** Branch or commit to start from; the folder's HEAD when omitted. */
    base?: string;
    /** One path segment; the branch name with "/" as "-" when omitted. */
    folder?: string;
    /** An absolute path the user chose elsewhere: it mustn't exist yet, and its parent must. */
    location?: string;
    /** Run the project's setup script in the new worktree (the dialog's choice); nothing runs when it's absent. */
    setup?: boolean;
    /** The exact setup preview accepted at Create time; setup is skipped if it no longer matches. */
    setupScript?: Pick<ProjectScript, "id" | "command">;
}

export interface CreateWorktreeResult {
    path: string;
    branch: string;
    /** The setup script may start, once, from this window: scripts.run with `setup: ticket`, soon. */
    setup?: { ticket: string; script: ProjectScript };
    /** Setup was asked for but won't run, and why (the worktree was created all the same). */
    setupError?: string;
}

/** What the New worktree dialog says about the setup script. */
export interface SetupInfo {
    /** The repository's main checkout: trusting it lets the setup script run. */
    main: string;
    /** The script marked to run in each worktree created from the GUI, if any. */
    script?: ProjectScript;
    /** Trusted by the user (not only for having nothing to protect). */
    trusted: boolean;
}

/** The modes a plan can be carried out in: the plan card's Approve choices. */
export const IMPLEMENT_MODES = ["acceptEdits", "default", "auto"] as const;
export type ImplementMode = (typeof IMPLEMENT_MODES)[number];

/** A session's plan, and what the plan dialogs start from. */
export interface PlanInfo {
    /** What session.implementPlan and session.savePlan take as `toolId`. */
    id: string;
    plan: string;
    title: string;
    /** Still waiting for an answer on the plan card. */
    pending: boolean;
    cwd: string;
    /** Set when the session's folder is in a Git repository. */
    git?: {
        /** The main worktree's root: new worktrees go in <main>/.claude/worktrees/. */
        main: string;
        /** A free branch name made from the plan's title. */
        branch: string;
        /** The folder's current branch, or its commit when detached. */
        base: string;
    };
    /** Why there's no worktree to make, when there isn't. */
    notGit?: string;
    mode: ImplementMode;
    /** Why that mode was picked, in a few words. */
    modeWhy: string;
    /** Where Save plan writes by default (a free name). */
    savePath: string;
    /** The Cavvy home, the other folder (with the session's) plans may be saved in. */
    home: string;
}

export interface ImplementPlanParams {
    id: string;
    /** PlanInfo.id; the latest plan when omitted. */
    toolId?: string;
    branch: string;
    base?: string;
    folder?: string;
    mode: ImplementMode;
    /** A managed worktree an earlier attempt made (on `branch`), to start the session in instead of making one. */
    resume?: string;
}

/** The worktree, and the new session in it; `failed` when the worktree was made but the session couldn't start. */
export interface ImplementPlanResult {
    path: string;
    branch: string;
    sessionId?: string;
    failed?: { message: string; code?: string; folder?: string };
}

/** Whether archiving a session can also remove the managed worktree it works in. */
export interface ArchiveOffer {
    /** None: the session isn't in a managed worktree, and archives as it always has. */
    worktree?: { path: string; branch?: string; main: string };
    removable: boolean;
    /** Why the worktree would be kept. */
    reason?: string;
    /**
     * Nothing in it would be lost (no changes, no commits, no ignored files, still at its base), Cavvy made it, and the
     * `worktree.cleanup` setting is "auto": archiving removes it, and its branch, without asking (session.archive's `unused`).
     */
    unused?: true;
}

export type ArchiveResult =
    /** `kept`: why the worktree stays. `closed`: the server closed the session (the window should let go of it). */
    | { archived: true; removed: boolean; kept?: string; code?: string; worktree?: string; main?: string; closed?: boolean }
    /** Nothing done yet: these ignored files would be deleted (removal needs `confirm` as deleteIgnored). */
    | { archived: false; ignored: string[]; total: number; confirm: string };

export interface AccountInfo {
    invalid?: boolean;
    id: string;
    name: string;
    folder: string;
    managed: boolean;
    signedIn?: boolean;
    description?: string;
    email?: string;
    plan?: string;
    /** Signed in with an API key: usage is billed to that key, so there's no plan to show. */
    apiKey?: boolean;
    /** Not signed in, but usable on its free models (OpenCode): offered a sign-in all the same. */
    free?: boolean;
    /** A Cavvy-made account's folder keeps some entries of its own instead of linking Default's. */
    sharing?: string;
}

export interface ProviderInfo {
    id: string;
    name: string;
    kind: string;
    configured: boolean;
    /** Where the key comes from: env, keychain or file; "gcloud" for Vertex; "local" for keyless servers. */
    source?: string;
    masked?: string;
    keyUrl?: string;
    local?: boolean;
    custom?: boolean;
    search?: boolean;
    requiresKey: boolean;
    /** Used through the user's own installed CLI and plan (Claude Code, Codex) instead of a key. */
    agentCli?: {
        accounts?: AccountInfo[];
        defaultAccount?: string;
        installed: boolean;
        /** The program it runs (its saved path, else the one on PATH): an instance without a path of its own runs it too. */
        path?: string;
        /** The CLI's own sign-in command, for when it isn't signed in. */
        signIn: string;
        /** Cavvy can run that sign-in itself and show it in the window (providers.signIn); the others' is in a terminal. */
        signInHere?: true;
        install: string;
        /** Settings can install it, in a terminal (CliInfo.installCommand). */
        installable?: boolean;
        /** Its install by sync is running there now, or failed with this. */
        installing?: boolean;
        installError?: string;
        /** What the plan is called in buttons ("Claude subscription", "ChatGPT plan"). */
        plan: string;
        /** It can have accounts besides Default (false: an ACP agent, with its own sign-in only). */
        multiAccount?: boolean;
        /** It reports plan limits (false: there's no plan row to show). */
        planLimits?: boolean;
        /** The environment variables it's started with. A secret's value is never sent: only that it's set. */
        env?: AgentEnvVar[];
        /** Its named instances (src/providers/instances.ts), each a provider of its own in the model picker. */
        instances?: AgentInstanceInfo[];
    };
}

/** What a window shows of a CLI's sign-in: a sign-in card's steps, without what a session adds. */
export type CliSignInView = Omit<SignInInteraction, "kind" | "id" | "toolId" | "machine">;

/** A CLI's sign-in started from a window (providers.signIn). */
export interface CliSignIn {
    provider: string;
    /** How it stands now; left out as it ends. */
    view?: CliSignInView;
    /** in: signed in, and turned on. later: the user put it off. stopped: no window was left to show it. */
    end?: "in" | "later" | "stopped";
    /** It's signed in, but couldn't be turned on: why. */
    error?: string;
}

/** A folder the user has worked in with Claude Code or Codex in a terminal, offered as a first project. */
export interface SuggestedProject {
    path: string;
    name: string;
    /** When it was last used there. */
    at: number;
    /** The CLIs whose history has it. */
    from: string[];
}

/** A named instance of an agent CLI: "Claude Code · OpenRouter". */
export interface AgentInstanceInfo {
    /** Its provider id (claude-code@openrouter). */
    id: string;
    /** Its own name ("OpenRouter"). */
    name: string;
    path?: string;
    args?: string[];
    env: AgentEnvVar[];
    /** Model ids offered besides the ones the CLI lists. */
    models?: string[];
}

/** What a named instance is set up with, as Settings sends it. */
export interface AgentInstanceInput {
    name: string;
    path?: string;
    args?: string[];
    env?: AgentEnvVar[];
    models?: string[];
}

/** An environment variable an agent CLI is started with (src/providers/agent-env.ts). */
export interface AgentEnvVar {
    name: string;
    /** Left out for a secret: the saved value stays when it's saved again without one. */
    value?: string;
    secret?: boolean;
}

export interface ProviderModels {
    provider: string;
    providerName: string;
    status: "ok" | "cached" | "error" | "offline" | "no-key";
    error?: string;
    billing: Billing;
    models: ModelSummary[];
}

/** Account ids are local metadata, independent of a CLI's private account identity. */
export const planLimitKey = (provider: string, accountId = "default") => JSON.stringify([provider, accountId]);

export interface CommandInfo {
    name: string;
    description: string;
    args?: string;
    custom?: boolean;
    /** A skill (SKILL.md): runs as /name, and $name mentions it in a prompt. */
    skill?: boolean;
    /** Answered without the model (/compact, /loop): a message with attachments is refused, as they'd be lost. */
    noAttachments?: boolean;
}

/** One window of a plan's usage limits (five hours, a week), as an agent CLI reported it. */
export interface LimitWindow {
    /** Stable key: Claude Code's window name (five_hour), Codex's limit and slot (codex:primary). */
    id: string;
    /** "5-hour", "Weekly". */
    label: string;
    /** 0-100; absent when the CLI didn't say. */
    usedPercent?: number;
    /** When it resets (ms since the epoch), when known. */
    resetsAt?: number;
    /** At its limit (true), said not to be (false), or not said (then a full window is taken to be). */
    reached?: boolean;
    /** When this window was last reported (ms), when it's older than the plan's report (`at`): kept from an earlier one. */
    at?: number;
    /**
     * Only for a window that counts some models: Claude Code's (Weekly Fable, Opus, Sonnet), the family it covers, a
     * word of their model ids ("fable"); Antigravity's, its model group's name ("Gemini"). Reached, it stops those
     * models, not the plan (plan-meter.ts covers).
     */
    scope?: string;
    /** The ids of the models a window of some models counts, when the CLI lists them (Antigravity's groups): exactly those. */
    models?: string[];
    /**
     * Whether this window's limit is carried past by credits, as the report that named it said:
     * a Codex model's metered limit, a Claude Code rejection's window (PlanLimits.credits is the
     * plan's latest verdict). False stops there, whatever the plan's credits.
     */
    credits?: boolean;
}

/** The model an agent CLI last served an alias as ("default" → "claude-opus-5-5"), on an account. */
export interface ServedModel {
    provider: string;
    accountId: string;
    /** The model id asked for (an alias). */
    model: string;
    /** The model id the CLI said it served. */
    served: string;
}

/** Where the user's plan stands with an agent CLI (Claude Code, Codex): per account, not per session. */
export interface PlanLimits {
    provider: string;
    /** Local account id; omitted reports belong to the default account. */
    accountId?: string;
    windows: LimitWindow[];
    /** The CLI said a limit is reached (true) or that it isn't (false); absent when it didn't say. */
    reached?: boolean;
    /** When the reached limit resets (ms), when known. */
    resetsAt?: number;
    /**
     * Past a reached limit, turns go on, billed to credits: Codex's credits, Claude Code's extra
     * usage. False when the CLI said they won't (none, or a turn stopped on the limit anyway);
     * absent when it didn't say.
     */
    credits?: boolean;
    /** Account credits, independent of whether they can be spent. Kept in memory only. */
    creditBalance?: { amount: string; at: number };
    /** When it was reported (ms). */
    at: number;
}

/**
 * A reached limit that turns go on past, using credits: the plan's credits
 * carry them, and no reached window (`reachedNow`, by index: the meter's own
 * view of which still are) is another limit's that has none.
 */
export function usingCredits(l: PlanLimits, reached: boolean, reachedNow: (i: number) => boolean = (i) => Boolean(l.windows[i]?.reached)): boolean {
    // A window of some models (Fable's: scope) says only for those models (plan-meter.ts).
    return reached && l.credits === true && !l.windows.some((w, i) => w.credits === false && !w.scope && reachedNow(i));
}

/** The ranges the Usage view offers, in days. */
export const USAGE_DAYS = [1, 7, 30, 90] as const;
export type UsageDays = (typeof USAGE_DAYS)[number];

/** Tokens and cost of one provider's model over the range. */
export interface UsageRow {
    provider: string;
    providerName: string;
    /** The model id within the provider. */
    model: string;
    /** On a subscription (an agent CLI on its plan): the cost is what the API would have charged. */
    plan: boolean;
    /**
     * Its maker doesn't sell it by the token (Codex's own reviewer), so there is no price to find for it: its row says
     * so, and it isn't among the models whose price is still to come.
     */
    unlisted?: boolean;
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** USD, estimated from list prices (or as the provider reported it); the known part only. */
    cost: number;
    /** API-equivalent USD for usage covered by a plan (included in cost). */
    planEquivalent: number;
    /** Some of it had no known price: cost leaves that out (it isn't free). */
    unknown: boolean;
    /** UsageTotals.estimated. */
    estimated?: boolean;
}

/** Whose usage: Claude Code's or Codex's own records, another sign-in CLI on its plan ("plans": Antigravity, Grok, OpenCode), or a key's. */
export type UsageSource = "claude-code" | "codex" | "plans" | "api";
export interface UsageCostTypes { input: number; cacheRead: number; cacheWrite: number; output: number; unallocated: number }
export interface UsageTotals {
    inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
    cost: number; planEquivalent: number; unknown: boolean;
    /** Part of the cost is at an estimated price: a newer model, priced from a public list nobody has checked or like its family's latest. */
    estimated?: boolean;
    costByType: UsageCostTypes; cacheSavings: number;
}
export interface UsageSourceRow extends UsageTotals { source: UsageSource; label: string; sessions: number }
export interface UsageBucket extends UsageTotals {
    at: number; sessions: number;
    sources: Record<UsageSource, UsageTotals>;
}
export interface UsageAccountRow extends UsageRow { source: UsageSource; accountId: string }
/** Sparse detail for source/provider/model/account within each UTC hour or day. */
export interface UsageDetailBucket extends UsageAccountRow { at: number }

export interface UsageSummary {
    days: UsageDays;
    /** Start of the range (ms). */
    since: number;
    rows: UsageRow[];
    /** The rows added up (sessions apart: one can use several models). */
    totals: UsageTotals;
    sources: UsageSourceRow[];
    accounts: UsageAccountRow[];
    interval: "hour" | "day";
    series: UsageBucket[];
    buckets: UsageDetailBucket[];
    /** Existing #26 reports; also available via limits.get. */
    limits: PlanLimits[];
    /** Sessions with any usage in the range. */
    sessions: number;
    /** Records from before usage was dated, placed at their session's last activity. */
    approxDated: number;
    /** Legacy alias-only records lacking a recorded historical concrete model; may be unpriced. */
    approxPriced?: number;
    /** Why not everything was read (too many sessions, too much to read in time). */
    truncated?: string;
    /** Who each CLI account is signed in as, where its CLI has said (`source:accountId` to an email): the same one on two machines is one account. */
    who?: Record<string, string>;
    /** What each CLI account is shown as, where it isn't one the window can name itself (`source:accountId` to a name): one the user added, or another machine's ("Work on box"). */
    names?: Record<string, string>;
    /** Servers whose usage isn't in this: not connected, or no answer. The rest of the user's machines are counted (usage-machines.ts). */
    uncounted?: string[];
    /** Servers still being asked: this is this computer's own so far. Asked again with `rest`, theirs are added. */
    waiting?: string[];
}

/** A commit on main the installed desktop app doesn't have yet. */
export interface AppUpdateChange {
    hash: string;
    subject: string;
}

/** Whether the desktop app is behind: a checkout's build behind origin/main, or a downloaded one behind the latest release; and its update if one is running. */
export interface AppUpdateInfo {
    /** Why this copy can't update itself (not the installed desktop app, no record of the checkout it came from); nothing else is set. */
    unavailable?: string;
    /** The installed build's commit, short. */
    installed?: string;
    /** main's latest commit when last checked, short. */
    latest?: string;
    /** main has something the installed build doesn't. */
    available: boolean;
    /** Changes on main since the installed build, newest first: the first 20 of `behind`. */
    changes: AppUpdateChange[];
    behind: number;
    /** What's odd about the installed build, when there's no plain list: built with uncommitted changes, or from a branch. */
    note?: string;
    checkedAt?: number;
    checking: boolean;
    /**
     * An update running: since when, and the last line it printed. `restarting`: built and installed, Cavvy restarts
     * next. `progress`: a downloaded app's download, 0–1, while it comes.
     */
    updating?: { startedAt: number; line: string; restarting: boolean; progress?: number };
    /**
     * A downloaded Cavvy (a release build): it updates to Cavvy's latest release, not from main. `installed` and
     * `latest` are then versions, and `changes` is empty.
     */
    release?: boolean;
    /** The latest release's notes, when it's newer. */
    notes?: string;
    /** The latest release needs a newer macOS than this Mac's: the version it needs. */
    needsSystem?: string;
    /** The latest release is downloaded and checked: restarting Cavvy puts it in place. */
    ready?: boolean;
    /** The last check failed (couldn't fetch main, say): the rest is as of the fetch before. */
    error?: string;
    /** The last update failed, or installed without the app restarting: what happened. Cleared when one starts. */
    failed?: string;
    /** The last update's output. */
    log?: string;
}

export interface RewindTargetInfo {
    index: number;
    text: string;
    /** Files changed answering it: by anything (`whole`), or by Cavvy's own tools. */
    files: number;
    tracked: boolean;
    /** Everything that changed files answering it is covered, shell commands and agent backends included. */
    whole?: boolean;
    /** From before this session was forked: files changed then are restored from the original session, not here. */
    forked?: boolean;
    /** Agent backends that answered it (Claude Code, Codex): what they changed isn't tracked, so it isn't in `files`. */
    backends?: string[];
    /** When it was sent, where its turn is one the server has (the window's, and those read since). */
    at?: number;
}

export interface RewindPlanInfo {
    index: number;
    /** Passed back to session.rewind, which restores exactly this plan (or refuses if the conversation moved on). */
    planId: string;
    /** create: it was deleted since, so it's made again. `outside`: changed outside Cavvy, and restoring it can't be undone. */
    restore: { path: string; action: "write" | "delete" | "create"; outside: boolean }[];
    /** Files restored too that aren't listed in `restore` (a long list is cut). */
    more?: number;
    skipped: { path: string; reason: string }[];
    tracked: boolean;
    /** Every file changed since then is in `restore`, whoever changed it (shell commands, agent backends). */
    whole?: boolean;
    /** Why only Cavvy's own edits can be restored, where everything could have been (another session working in the folder, say). */
    refused?: string;
    /** From before the fork: `restore` has only what this session changed since. */
    forked?: boolean;
    /** Agent backends that answered since then: their changes to files aren't in `restore` (unless `whole`), and rewinding leaves them. */
    backends?: string[];
}

export interface RewindResult {
    restored: string[];
    failed: { path: string; error: string }[];
    text: string;
    images?: { mediaType: string; data: string }[];
    files?: WireFile[];
    /** Passed to session.rewindUndo to put the restored files back as they were. */
    undo?: string;
}

export interface ChangesInfo {
    files: FileDiff[];
    added: number;
    removed: number;
    tracked: boolean;
}

/**
 * Uncommitted: the working tree against HEAD. Branch: against where this branch left its base. Commit: one commit against its (first) parent.
 * Session: what the session's finished turns wrote in its own folder, as recorded: their own answers combined in order
 * (older servers refuse it).
 */
export type GitScope = "uncommitted" | "branch" | "commit" | "last-turn" | "turn" | "session";

/** A commit, as the review pane lists them (newest first). Subject and author are redacted. */
export interface GitLogEntry {
    sha: string;
    subject: string;
    author: string;
    /** Committed, in ms. */
    time: number;
    /** How many parents: 0 a root commit, 2 or more a merge (shown against its first). */
    parents: number;
}

export interface GitFileDiff extends FileDiff {
    /** What git would call it. Renames are exact ones (the same content under a new name). */
    change: "added" | "modified" | "deleted" | "untracked" | "renamed" | "typechange";
    /** A rename's old path. */
    from?: string;
    /** Not a plain file: a symbolic link (its target is diffed), a submodule, a repository inside this one, or a new folder of many files. */
    kind?: "link" | "submodule" | "repo" | "folder";
    /** Hunks left out to keep the reply small; ask again with this path to get them. */
    deferred?: boolean;
    /** Git runs this filter driver on the file; its diff, if any, is of the form stored in git. */
    filter?: string;
    /** `path` hides a registered value: send this instead of it to act on the file. */
    pathToken?: string;
    /** Lines in the new side, when there are hunks: whether there's more of the file after the last one. */
    lines?: number;
    /** Left out of a reply cut short (session.gitChanges' `lines`): where its first change is in the new side. */
    at?: number;
    /**
     * A session's or a turn's file: the folder no longer has it as the session left it. "changed": what's there is
     * something else (changed since, discarded, or on a branch the folder has left); "gone": nothing is there. An
     * exact comparison of the two versions: it says nothing of whose any line is.
     */
    since?: "changed" | "gone";
    /**
     * The file's changes kept apart rather than drawn as one: `hunks` is each piece's hunks one after the other, and
     * the file's counts are the pieces' sums. In the session's view, each as its turns recorded it, where something
     * else changed the file between them on or beside their lines (`between`); and work a turn committed on a branch
     * the folder then left, beside what it left in the folder.
     */
    pieces?: { label: string; hunks: number; added: number; removed: number; note?: string }[];
    between?: boolean;
}

/** What git says changed in a session's folder, whoever changed it. */
export interface GitChangesInfo extends ChangesInfo {
    files: GitFileDiff[];
    /** Asked with `names` (server-side only): every changed path, a moved file's old one too, uncapped and unread. */
    allNames?: string[];
    /** false: not a Git repository (or Git can't read it); `reason` says why. */
    repo: boolean;
    reason?: string;
    scope: GitScope;
    /**
     * The session's recorded turns, oldest first. For another worktree: those that changed files there, each with its
     * number in the session (`n`); left out by older servers.
     */
    turns?: { id: number; prompt: string; startedAt: number; endedAt?: number; n?: number }[];
    turnId?: number;
    /** Both snapshot trees were available for comparison; an empty diff is authoritative. */
    snapshotAvailable?: boolean;
    /**
     * A turn's: every file its edit tools wrote in the folder is one its snapshot reads, so `files` has what they did,
     * and none listed means they left nothing changed (an edit and its undo). Unset: some may be where Git doesn't look
     * (ignored), or it isn't known (an older server, a turn recorded before).
     */
    editsSeen?: true;
    incomplete?: boolean;
    notes?: string[];
    /** Short disclosure when external Git history (merges, pulls, rebases, branch switches, resets) was excluded. */
    setAside?: string;
    /** `branchToken`: the branch's name hides a registered value; send it (GitCommitHead) instead of the name. */
    head?: { branch?: string; sha?: string; branchToken?: string };
    /** Branch scope: the base branch and the commit this branch left it at. */
    base?: { ref: string; sha: string; refToken?: string };
    /** Branches to compare with, most recently changed first (local and remote, capped). */
    bases: string[];
    /** Beside `bases`, when a name there hides a registered value: its handle (send it as `baseToken`), else null. */
    baseTokens?: (string | null)[];
    /** What Cavvy treats as the main branch. */
    defaultBase?: string;
    defaultBaseToken?: string;
    /** Changed files not listed; `moreAtLeast` when even the count was cut short. */
    more: number;
    moreAtLeast?: boolean;
    /** A turn's: the other worktrees of the repository it worked in (TurnPlace), as they were when it ended. */
    places?: TurnPlace[];
    /** A turn's: who else in this app worked in the session's own folder while it ran: some of its files may be theirs. */
    others?: TurnOther[];
    /** Commit scope: the commit shown. */
    commit?: GitLogEntry;
    /**
     * The session's own folder's answers: whether the "session" scope has something to show (a recorded turn has
     * finished). Left out by older servers, which refuse that scope: the app then doesn't offer it.
     */
    sessionShown?: boolean;
}

/**
 * Another worktree of the session's repository that a turn worked in (it changed, or appeared, during the
 * turn): its branch against the main branch, committed or not, as the diff reader shows it there, when the
 * turn ended. Counts are missing when they couldn't be read in time.
 */
export interface TurnPlace {
    /** The worktree's folder, as `git worktree list` gives it. */
    path: string;
    /** It's the repository's main checkout, not a worktree added to it. */
    main?: true;
    branch?: string;
    /** The branch it's compared with. */
    base?: string;
    files?: number;
    added?: number;
    removed?: number;
    /** Commits on it since it left the base, or (with `from`) since the turn began. */
    commits?: number;
    /** The files with the most lines changed, the most first. `pathToken`: the name hides a registered value (GitFileDiff.pathToken). */
    top?: { path: string; change: "added" | "modified" | "deleted"; added: number; removed: number; pathToken?: string }[];
    /**
     * A worktree that was there before the turn: the commit its HEAD was at as the turn began. Its counts are of what
     * changed since then in the turn's files only, not of its whole branch (`base` is unset then).
     */
    from?: string;
    /** With `from`: the turn's files there (relative to it), for its review to show just them. Kept on the server: never sent. */
    paths?: string[];
    /**
     * With `from`: each of those files as it was when the turn began (`o`) and as the turn left it (`n`), [mode, blob],
     * kept in the session's store: its review shows them so, whatever later turns do there. Kept on the server: never sent.
     */
    frozen?: Record<string, { o?: [string, string]; n?: [string, string]; f?: string }>;
    /**
     * With `from`, where HEAD was moved there during the turn: the files the session's earlier turns left there that
     * the turn didn't change itself, each as it was when the turn ended (`n`, none when it's gone): as a move left it (a
     * switch away from the branch it was committed on took it out of the folder), or as it was. For the session's view
     * there, and for the turn after to start from. Not the turn's work: its own counts and review leave them out.
     * Kept on the server: never sent.
     */
    moved?: Record<string, { n?: [string, string] }>;
    /** With `from`: the turn's renamed files there, each to the path it had before. Kept on the server: never sent. */
    renamed?: Record<string, string>;
    /**
     * Who else in this app worked there while the turn ran (another session, or a sub-agent of one), where what the turn
     * did there can't be told from what they did (it ran a command there): some of its files may be theirs.
     */
    others?: TurnOther[];
    /** Short disclosure when external Git history in this worktree was excluded. */
    setAside?: string;
    /** Warnings for this worktree (e.g. three-way baseline conflicts or ambiguous resets). */
    notes?: string[];
    /** Where the worktree's HEAD reflog began as the turn began: for exact span slicing. Kept on the server: never sent. */
    startMark?: { gitDir: string; size: number };
    /** Where the worktree's HEAD reflog ended as the turn ended: for exact span slicing. Kept on the server: never sent. */
    endMark?: { gitDir: string; size: number };
    /** Recorded reset mode decisions (`base:theirs` -> apply/skip/ambiguous). Kept on the server: never sent. */
    resets?: Record<string, "apply" | "skip" | "ambiguous">;
}

/**
 * Who else wrote in a folder while a turn ran: `who`, the ones whose writes there can't be told from the turn's (they
 * ran commands); `files`, the files the others' edits named there (absolute), which are theirs.
 */
export interface OthersIn {
    who: TurnOther[];
    files: string[];
}

/** Another session of this app, or one of its sub-agents (`agentId`), as it was named then. */
export interface TurnOther {
    sessionId: string;
    agentId?: string;
    label: string;
}

/** A confirmation snapshot; the server rechecks the destination and HEAD before publishing. */
export interface GitPublishInfo {
    fingerprint: string;
    branch: string;
    remote: string;
    target: string;
    destination: string;
    ahead?: number;
    behind?: number;
    hasUpstream: boolean;
    base?: string;
    protected: boolean;
    defaultUnknown: boolean;
    gh: boolean;
    /** The GitHub CLI is here and only signed out: a sign-in is all that pull requests lack. */
    ghSignedOut?: boolean;
    prError?: string;
    title: string;
    body: string;
    compareUrl?: string;
    pr?: GitPrInfo;
}
/** A branch against its upstream, from what was last fetched (GitSyncInfo is read without the network). */
export interface GitSyncInfo {
    detached: boolean;
    branch?: string;
    /** "origin/main"; unset when the branch has none. */
    upstream?: string;
    ahead?: number;
    behind?: number;
    /** The upstream's branch was deleted on the remote. */
    gone?: boolean;
}
export interface GitPullResult {
    /** current: nothing to pull; pulled: fast-forwarded by `pulled` commits; diverged: commits on both sides, nothing changed. */
    result: "current" | "pulled" | "diverged";
    branch: string;
    upstream: string;
    ahead: number;
    behind: number;
    pulled?: number;
}
export interface GitBranchEntry {
    /** Local: "feature"; remote: "origin/feature". */
    name: string;
    upstream?: string;
    /** At the commit its upstream is at, as last fetched. */
    synced?: true;
    /** Last commit, ms. */
    at?: number;
    /** Checked out in this other worktree. */
    worktree?: string;
    /** That worktree's folder is gone (git lists it as prunable): git.switch removes the worktree, then switches. */
    worktreeGone?: true;
}
export interface GitBranchList {
    current?: string;
    /** The remote's main branch (origin/HEAD): "origin/main", say. */
    main?: string;
    local: GitBranchEntry[];
    remote: GitBranchEntry[];
    /** A new branch's name from the session's title (with the branch prefix), when no branch has it. */
    suggested?: string;
}
/** A repository's open pull requests (git.pullRequests). */
export interface GitPrListInfo {
    /** "owner/name" on github.com. */
    repo: string;
    prs: { number: number; title: string; branch: string; author: string; draft: boolean; fork: boolean; updatedAt?: number }[];
}
/** A pull request checked out in a worktree for a new session (git.prWorktree). */
export interface GitPrWorktree {
    path: string;
    branch: string;
    /** A worktree was already on that branch: it's used as it is. */
    reused?: boolean;
    /** The branch was there already (not checked out): it got a worktree, unchanged. */
    existing?: boolean;
    pr: { number: number; title: string; url: string; state: string };
}
export interface GitPublishRequest {
    fingerprint: string;
    action: "push" | "pr";
    confirmProtected?: boolean;
    base?: string;
    title?: string;
    body?: string;
    draft?: boolean;
}
export interface WatchInfo {
    id: string;
    /** "pull-request", "monitor", or "sign-in": one the user put off, which wakes the agent once they've signed in. */
    kind: string;
    label: string;
    url?: string;
    detail?: string;
}

export interface GitPrInfo {
    number: number;
    url: string;
    title: string;
    state: "open" | "draft" | "merged" | "closed";
    checks: number;
}

export interface GitCommitHead {
    branch?: string;
    /** Instead of `branch`, when its name was shown redacted (GitChangesInfo.head.branchToken). */
    branchToken?: string;
    detached: boolean;
    /** Full commit SHA, required for a detached HEAD snapshot. */
    sha?: string;
}

export interface GitCommitInfo {
    hash: string;
    subject: string;
    branch?: string;
}

export interface GitPrTextInfo {
    title: string;
    body: string;
    model: string;
}

export interface GitBranchNameInfo {
    branch: string;
    model: string;
}

export interface GitCommitMessageInfo {
    message: string;
    model: string;
}

/** The settings that hold a model: reset to unset when what they name is removed. */
export type ModelSettingName = "model" | "smallModel" | "reviewModel";

export interface GuiSettings {
    model?: string;
    /** What a new session starts on when `model` is unset, or names something that can't run now (read-only). */
    autoModel?: string;
    smallModel?: string;
    /** The auto-mode reviewer. Unset: Claude Sonnet 5.5 with an Anthropic key, else the session's model. */
    reviewModel?: string;
    effort?: EffortLevel;
    fastMode?: boolean;
    defaultMode?: PermissionModeId;
    showThinking?: boolean;
    /** Agents suggest tasks as cards (false turns it off; true, the default, is stored as unset). */
    suggestTasks?: boolean;
    autoCompact?: boolean;
    /** Compact long conversations left idle (true, the default: one-hour caches; "always": five-minute ones too). */
    idleCompaction?: boolean | "always";
    webSearch?: string;
    /** The Browser tools and pane (false turns them off; true, the default, is stored as unset). */
    browser?: boolean;
    /** The Simulator tools and pane (false turns them off; true, the default, is stored as unset). */
    simulator?: boolean;
    /** Agents may use this Mac's apps (off, the default, is stored as unset). */
    computerUse?: boolean;
    allowBypass?: boolean;
    /** Bypass can always be chosen here (one of the user's servers): the switch that allows it has nothing to do. */
    bypassAlways?: boolean;
    /** A message sent while a turn runs: steer it (default) or wait for it to end. */
    followUpBehavior?: FollowUpMode;
    /** "Open files with": an id from the server's editor list (src/server/editors.ts). */
    editor?: string;
    /** Sessions idle this many days are settled by themselves: 0 (off), 1, 3, 7 (the default) or 14. */
    autoSettleDays?: number;
    /** Keep the computer from idling to sleep while sessions work (default true). */
    keepAwake?: boolean;
    /** Set when keeping it awake can't work on this computer (nothing to run, not installed, or refused). */
    keepAwakeUnavailable?: boolean;
}

/**
 * A line Search in project found: its number (1-based) and the line, cut to a part around its first match when it's
 * long (`from`: the characters cut off its start), with where the matches are in that part (UTF-16 offsets).
 */
export interface SearchHit {
    line: number;
    preview: { text: string; ranges: [number, number][]; from?: number };
}

/** A file's hits, in line order; `more`: it has more than were sent. */
export interface SearchFileHits {
    path: string;
    hits: SearchHit[];
    more?: boolean;
}

/**
 * What Search in project found, by file (paths relative to the session's folder). `truncated`: it stopped at the cap
 * (or, the scan, at its most files); `timedOut`: at its time limit. `via`: ripgrep, git grep or Cavvy's own scan.
 * `skippedLarge`: files the scan didn't read for their size. `cancelled`: a newer search (or fs.searchCancel) stopped it.
 */
export interface ProjectSearchResult {
    files: SearchFileHits[];
    matches: number;
    truncated: boolean;
    via: "rg" | "git" | "js";
    timedOut?: boolean;
    skippedLarge?: number;
    cancelled?: boolean;
}

/**
 * A file of the session's, for the file viewer. `path`: absolute, as named; `rel`: from the session's folder. Text
 * comes whole up to a cap (`large` past it), an image as its bytes, anything else that isn't text as `binary`.
 * `version`: what a save of it names (fs.save); `rev`: what asking for it again names (fs.document's `have`).
 */
export type FileContent = { path: string; rel: string; size: number } & (
    | { kind: "text"; text: string; version?: string; rev?: string }
    | { kind: "image"; mediaType: string; data: string; rev?: string }
    | { kind: "binary" }
    | { kind: "large" }
);

/** An editor Cavvy knows, and whether it's on this machine (the server's). */
export interface EditorInfo {
    id: string;
    name: string;
    installed: boolean;
    /** It can open a file at a line (an app found only as a bundle can't). */
    lines: boolean;
}

// ---------------------------------------------------------------------------
// Project scripts: named shell commands per project, kept in the Cavvy home
// (never in the repository) and run only from the GUI, in a terminal tab.

export const SCRIPT_ICONS = ["play", "test", "lint", "build", "setup", "debug"] as const;
export type ScriptIcon = (typeof SCRIPT_ICONS)[number];
export const SCRIPT_LIMITS = { name: 40, command: 2000, perProject: 50 } as const;

export interface ProjectScript {
    id: string;
    name: string;
    /** One line, typed into the shell as if by hand. */
    command: string;
    icon?: ScriptIcon;
    /** Typed into a new terminal tab of each worktree created from the GUI (one script per project at most); only ever `true`. */
    runOnWorktreeCreate?: boolean;
}

export interface ProjectScripts {
    /** What the list is keyed by: a repository's main checkout (shared by its worktrees), or the folder. */
    project: string;
    scripts: ProjectScript[];
    /** The script run last here (the header button runs it). */
    lastUsed?: string;
    /** Entries in the file that can't be used as they are (edited by hand, say), kept there but neither shown nor run. */
    setAside?: { count: number; file: string };
}

// ---------------------------------------------------------------------------
// The browser (src/browser): a session's tabs, seen and driven from the GUI's Browser pane.

/** The modifier keys held during an input, as the bits of a BrowserInput's `modifiers` (Input.dispatchKeyEvent's). */
export const BROWSER_MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;

/** What a person did in the pane, in the page's CSS pixels. */
export type BrowserInput =
    /** `buttons`: MouseEvent.buttons (left 1, right 2, middle 4) held after the event. */
    | { kind: "mouse"; type: "move" | "down" | "up"; x: number; y: number; button?: "left" | "middle" | "right"; buttons?: number; clickCount?: number; modifiers?: number }
    | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number; modifiers?: number }
    | { kind: "key"; type: "down" | "up"; key: string; code: string; modifiers?: number }
    /** Text as it is (a paste, an input method's result), not keys. */
    | { kind: "text"; text: string };

/** Who drove a tab last: the agent, the person watching, or neither yet. Neither keeps the other out. */
export type BrowserOwner = "agent" | "human" | "none";

export interface BrowserTabInfo {
    id: number;
    title: string;
    url: string;
    loading: boolean;
    owner: BrowserOwner;
    canGoBack: boolean;
    canGoForward: boolean;
    crashed: boolean;
    /** The browser's own id for the tab: the desktop app shows that view of it in the pane (browser/host.ts). */
    targetId?: string;
    /** Why there's nothing to show of the page at `url`, in a line: it didn't load, or it crashed. */
    failed?: string;
    /** The last download the person started in the tab, refused (all are), counted: another is a new `id`. */
    download?: { id: number; name: string };
    /** A confirm or prompt waiting for an answer. */
    dialog?: { type: string; message: string; defaultPrompt?: string };
    /** A dropdown the person clicked in the pane: its options, which the pane lists (browser.choose picks one). */
    choice?: { id: number; label: string; options: { label: string; disabled?: boolean }[]; selected: number };
}

/**
 * Where a session's browser stands. `idle`: nothing started yet (it starts with the first page).
 * `unavailable`: there's no browser to start, and `error` says how to fix that. `crashed`: it ended unexpectedly;
 * the next page starts a new one.
 */
export interface BrowserState {
    status: "idle" | "starting" | "ready" | "unavailable" | "crashed";
    error?: string;
    tabs: BrowserTabInfo[];
    active?: number;
    /** When the agent last did something in it (not just read it). Missing: not yet, or an older machine. */
    agentAt?: number;
    /** On a server: this session's pages are open on the user's Mac (for viewers other than the lending Mac). */
    onMac?: boolean;
}

/** What the pane's address bar and tab strip can ask for. */
export type BrowserCommand = "goto" | "back" | "forward" | "reload" | "new_tab" | "switch_tab" | "close_tab";

/** Computer use on this machine: whether it can be offered (the user's own Mac), and which of macOS's permissions its helper has. */
export interface ComputerAccessState {
    available: boolean;
    control?: boolean;
    screen?: boolean;
}

// ---------------------------------------------------------------------------
// The simulator (src/simulator): Xcode's iOS simulators, seen and used from the GUI's Simulator pane.

export interface SimulatorDevice {
    udid: string;
    name: string;
    /** "iOS 27.0" */
    runtime: string;
    state: "booted" | "booting" | "shutting_down" | "shutdown";
    kind: "iphone" | "ipad";
}

/**
 * Where a session's simulator stands. `unavailable`: there are no simulators here (`error` says why). `off`: the
 * session has no device running. `booting`: its device is starting. `ready`: it runs, and `screen` is its size in
 * device pixels. `error`: its device runs, but Cavvy can't show or use it (`error` says why).
 */
export interface SimulatorState {
    status: "unavailable" | "off" | "booting" | "ready" | "error";
    error?: string;
    /** The session's device (also when it's off: the one the pane offers to start). */
    device?: SimulatorDevice;
    /** The devices that can be started, booted first. */
    devices: SimulatorDevice[];
    screen?: { width: number; height: number; scale: number };
    /** When the agent last did something on it (ms since the epoch). */
    agentAt?: number;
    /** What another tool has taken of its input (Cavvy's goes nowhere), until it's taken back (take_control). */
    inputCut?: SimulatorInputKind[];
    /** Another tool has taken over its input, and what it took couldn't be read. */
    inputUncertain?: boolean;
}

/** A device's own inputs: its touch screen, its hardware keyboard and its buttons. */
export type SimulatorInputKind = "touch" | "keyboard" | "buttons";

/** What a person did in the Simulator pane. A touch is at a fraction of the screen (0…1 each way); a key by KeyboardEvent.code. */
export type SimulatorInput =
    /** `tap`: down and up in one, for a window whose messages may be held up on the way. */
    | { kind: "touch"; phase: "down" | "move" | "up" | "tap"; x: number; y: number }
    | { kind: "key"; code: string; down: boolean }
    | { kind: "button"; name: "home" | "lock" }
    /** Text as it is (a paste, an input method's result), not keys. */
    | { kind: "text"; text: string };

/** What the pane can ask of its device: from its menu, and taking its input back from another tool. */
export type SimulatorCommand = "select" | "boot" | "shutdown" | "take_control";

// ---------------------------------------------------------------------------
// Events

// Servers: what the calls below hand back (src/servers/manager.ts makes them).

/**
 * What the user's own machine has for a session on a server that's lent its tools (src/tools/lent.ts). Its windows
 * show it in that session: the simulator there, and what's asked of the user here.
 */
export interface LentSession {
    /** There's something to lend it: this machine has simulators, and lends them. */
    offered: boolean;
    /** This machine lends its desktop app's browser to servers. */
    browserOffered?: boolean;
    /** The session here its calls run in, once there is one: what simulator.* and browser.* are asked of, and session.respond answers. */
    id?: string;
    /** What it waits for the user to allow here. */
    asks: Interaction[];
    /** Where its simulator would stand, while there's no session here for it: what the pane shows until the user or the agent uses one. */
    state?: SimulatorState;
    /** Where its browser stands on this Mac (idle while offered with no session yet, or the guest session's BrowserState). */
    browserState?: BrowserState;
}

/**
 * What a session's row in the list offers, which a window may ask of a session on another machine without being on
 * it (servers.relay). Anything else is done in a window that's on that machine: so is removing a session's worktree
 * as it's archived, which asks about folders on that machine.
 */
export const RELAYED_SESSION_METHODS = ["session.rename", "session.pin", "session.settle", "session.archive", "session.delete", "session.restore", "session.snooze", "session.neverSettle", "session.regenerateTitle"] as const;
/**
 * Asked the same way before a session there is archived, for a yes or no only: whether it works in a worktree, which
 * archiving from here keeps (the user is told so). Nothing of the worktree itself is passed on.
 */
export const RELAYED_ARCHIVE_OFFER = "session.archiveOffer";

/** Latest sync status from this machine to a server (src/servers/watch.ts). */
export interface ServerSyncStatus {
    state: "idle" | "syncing" | "synced" | "error";
    at?: number;
    error?: string;
    missingClis?: string[];
    needsSignIn?: { provider: string; accountId: string; name: string }[];
}

export interface ServerSyncItemResult {
    name: string;
    ok: boolean;
    summary?: string;
    error?: string;
    missingClis?: string[];
    needsSignIn?: { provider: string; accountId: string; name: string }[];
    warnings?: string[];
    /** Providers whose synced key was to leave the server and is still there. */
    keysLeft?: string[];
}

/** A server as a window lists it. */
export interface ServerSummary {
    name: string;
    destination: string;
    /** Connected to from this Cavvy right now. */
    connected: boolean;
    /** The Cavvy there is another build than this one, and not a newer one: updating it is offered. */
    behind?: boolean;
    /** A rented machine's cost, as its user agreed to it ("$12/month"). */
    cost?: string;
    /** An agent created it, and Cavvy knows how to delete it at its provider. */
    rented?: boolean;
    /** Kept in sync with this machine (ServerEntry.sync): on, off, or left out when it hasn't been asked. */
    syncOn?: boolean;
    /** The user has allowed SSH to fall back to an encrypted relay. */
    sshRelay?: boolean;
    /** Sync status when an error or pending sign-in needs attention. */
    sync?: ServerSyncStatus;
}

/**
 * Another machine's sessions, as this computer's Cavvy sees them through a connection of its own there
 * (src/servers/watch.ts), for the one list a window shows of every machine's sessions.
 */
export interface MachineOverview {
    name: string;
    /** needs-you: reaching it takes the user's word (its key isn't known, it runs another version). */
    /** disconnected: on the user's word, until they open it again. removed: it's no longer one of this Cavvy's servers. */
    state: "connecting" | "connected" | "unreachable" | "stopped" | "needs-you" | "disconnected" | "removed";
    /** Its sessions as last heard, the archived among them. While it isn't heard from, none of them is shown at work. */
    sessions: SessionSummary[];
    /** Still listing. Absence here says nothing about whether a session was deleted. */
    partial?: true;
    /** Connected, to a Cavvy that's another build than this one and not a newer one: updating it is offered. */
    behind?: boolean;
}

/** Why something on a server didn't happen, in words for the user: what, ssh's own line, and what to do. */
export interface ServerProblem {
    message: string;
    /** It refused this computer's keys, and says it takes a password too (Cavvy signs in with keys only): the command that asks for it once and puts the key there. */
    password?: string;
    detail?: string;
    fix?: string;
}

/** A host key this machine hasn't seen: shown, and saved only if the user says so (`servers.trust`). */
export interface UnknownHost {
    host: string;
    fingerprints: string[];
}

export type ConnectResult =
    /** Where a window reaches the server's Cavvy, and what signs it in there. */
    | { status: "connected"; url: string; token: string }
    | { status: "unknown-host"; unknown: UnknownHost }
    /** The Cavvy there speaks another version of the protocol than this one: `servers.update` brings it level. */
    | { status: "other-version" }
    /** Cavvy there was stopped on purpose, and this was a connection trying again by itself (`retry`): asked for by the user, it's started. */
    | { status: "stopped" }
    | { status: "failed"; problem: ServerProblem };

export type AddResult =
    /** `copy`: what the one-time copy would carry. `left`: what it won't ("2 MCP servers"), said even when there's nothing to copy. */
    | { status: "added"; name: string; note?: string; copy?: { what: string }; left?: string }
    | { status: "unknown-host"; unknown: UnknownHost }
    | { status: "failed"; problem: ServerProblem };

export type UpdateResult =
    | { status: "updated"; note?: string }
    /** Sessions there are working or waiting: updating stops them, so it's asked (`force`). */
    | { status: "busy"; working: number; waiting: number }
    | { status: "unknown-host"; unknown: UnknownHost }
    | { status: "failed"; problem: ServerProblem };

/** What a server has for agents, and what it lacks, as a window shows it. */
export interface ServerCheck {
    running: boolean;
    /** Runs the same build as this Cavvy. */
    current: boolean;
    clis: { id: string; product: string; installed: boolean; signedIn?: boolean; on?: boolean; install: string }[];
    git: boolean;
    gh: { installed: boolean; signedIn?: boolean };
    browser: boolean;
    /**
     * Starts again by itself after the server restarts; when not, the command that makes it so: `bootFix` is run on
     * the server, and `bootHere` says `cavvy servers boot <name>` is run on this computer (a Mac).
     */
    service: boolean;
    bootFix?: string;
    bootHere?: true;
    /** A Mac: how Xcode stands for iOS work there. */
    xcode?: "ready" | "missing" | "unopened" | "no-simulator";
}


export type ServerEvent =
    /** A step of what's being done to a server (servers.add, servers.update, servers.connect), for the window that asked. */
    | { type: "servers.progress"; name: string; text: string; percent?: number }
    /** A server this Cavvy is connected to came back, is being reached again, or is gone (to every window). */
    | { type: "servers.link"; name: string; state: "connected" | "reconnecting" | "stopped"; problem?: ServerProblem }
    /** How a server is reached changed, or its sessions were listed anew (servers.overview), to the windows that asked for them. */
    | { type: "servers.overview"; machine: MachineOverview; seq?: number }
    /**
     * One session on a server changed (`session`), went (`remove`: its id), is still there and no longer among
     * those listed here (`unlisted`), or was deleted here while the server was away and not there yet (`hidden`),
     * to the same windows.
     */
    | { type: "servers.session"; name: string; session?: SessionSummary; remove?: string; unlisted?: string; hidden?: string; seq?: number }
    /**
     * What a session on another machine has to tell its user, for one window to show: `name` is the server's, and
     * left out when it's this computer's own session, told to a window that's on a server. No `sessionId` ("") when
     * it's said for several at once (more of them ask than are passed on one by one). `lent`: it's this computer
     * that asks, for a session there that uses a tool it lends: the server itself says nothing of it.
     */
    | { type: "servers.notify"; name?: string; sessionId: string; kind: NotifyKind; title: string; body: string; lent?: true }
    /** What this machine has for a server's session that's lent its tools changed (offers.session), to its windows that are on that server. */
    | { type: "offers.session"; name: string; sessionId: string; lent: LentSession }
    /**
     * A session here calls a tool the connected machine lends (offers.set): that machine runs it, through its own
     * checks, and answers with offers.result. offers.cancel: the call was given up here.
     */
    | { type: "offers.call"; callId: string; tool: string; input: Record<string, unknown>; mode?: string; session: { id: string; title: string } }
    | { type: "offers.cancel"; callId: string }
    /** On a server, to the user's own computer: what a session here asks about the user's other machines' sessions (src/server/far-peers.ts). */
    | { type: "peers.call"; callId: string; op: string; params: Record<string, unknown> }
    /** A session's browser changed: its tabs, who drives them, or whether it runs (sent to the windows that have the session open). */
    | { type: "browser.state"; sessionId: string; state: BrowserState }
    /**
     * A frame of the current tab, for a window watching it (browser.watch), sent after it acknowledges receipt of the last (browser.ack).
     * `data`: a JPEG frame, base64 on the legacy RPC connection; `width` and `height`: the page's size in CSS pixels, which a click's coordinates are in.
     */
    | { type: "browser.frame"; sessionId: string; frameId: string; tab: number; data: string; width: number; height: number }
    /** A session's simulator changed: its device, whether it runs, the devices there are (sent to the windows that have the session open). */
    | { type: "simulator.state"; sessionId: string; state: SimulatorState }
    /**
     * A picture of the session's simulator screen, for a window watching it (simulator.watch), sent after it acknowledges the last
     * (simulator.ack). `data`: a JPEG, binary on the picture socket and base64 on the RPC connection; `width` and `height`:
     * the screen's size in device pixels (the picture may be smaller). `video`: `data` is one of a video's (HEVC, each NAL unit after
     * its length), for one that asked for it; `key` needs none before it, and `sets` are the parameter sets it's decoded with (base64).
     */
    | { type: "simulator.frame"; sessionId: string; frameId: string; data: Uint8Array | string; width: number; height: number; video?: { key: boolean; sets?: string[] } }
    /**
     * `pos`: where in the shell's output this ends (the window gives it back to
     * terminal.attach). `reset`: the window's screen is to be reset before `data`,
     * which replays all the output kept.
     */
    /** The phones let in, the pairing code on screen or who's connected changed (phones.state). */
    | { type: "phones.changed"; state: PhonesState }
    /** An agent added or removed a server (ServerAdd, ServerRemove): how many this machine knows now. */
    | { type: "servers.changed"; count: number }
    | { type: "terminal.data"; id: string; data: string; pos: number; reset?: boolean }
    | { type: "terminal.exit"; id: string; exitCode: number }
    /** Another connection with this window's key (a copy of the window) attached the terminal: it's shown there now. */
    | { type: "terminal.moved"; id: string }
    | { type: "session.ops"; sessionId: string; seq: number; ops: SessionOp[] }
    /** `seq` (here and on the servers' list events): its place among the changes to the lists a window keeps (Engine.listSeq). */
    | { type: "sessions.upsert"; session: SessionSummary; seq?: number }
    | { type: "sessions.remove"; id: string; seq?: number }
    /** Its runtime was closed under the window (a delete that failed): open it again for a fresh snapshot, keeping the draft and view. */
    | { type: "session.reload"; sessionId: string }
    | {
          type: "notify";
          sessionId: string;
          /** background: a background task ended on its own (task says which, and how). */
          kind: NotifyKind | "background";
          title: string;
          body: string;
          /** Names what it's about: one notification per tag (a background task's). */
          tag?: string;
          task?: { id: string; outcome: "done" | "failed" | "stopped" };
      }
    | { type: "toast"; level: "info" | "warn" | "error"; message: string }
    /** What goes back into the session's input box (unsent messages after an interrupt, a rewound prompt). */
    /** `after`: after what's typed in the composer (a steer handed back), not before it. */
    | { type: "draft"; sessionId: string; text: string; images?: { mediaType: string; data: string }[]; files?: WireFile[]; after?: true }
    | { type: "models.changed" }
    /** A CLI's sign-in started with providers.signIn, to the windows that asked: how it stands (`view`), or how it ended. */
    | ({ type: "providers.signIn" } & CliSignIn)
    /** A project's scripts changed (in any window); `project` is ProjectScripts.project. */
    | { type: "scripts.changed"; project: string }
    /** What the list says of suggested tasks changed, or a session began or stopped sorting them. */
    | { type: "suggestions.changed" }
    /** An agent CLI reported where the user's plan stands. */
    | { type: "limits"; limits: PlanLimits }
    /** A CLI served an alias as this model on this account (the model limits that cover it): ServedModel. */
    | { type: "served"; served: ServedModel }
    /** The keybindings file was saved, created or deleted. */
    | { type: "keybindings.changed"; keybindings: KeybindingsFile }
    /** A theme file in ~/.cavvy/themes was saved, added or deleted: the whole list, checked. */
    | { type: "themes.changed"; themes: ThemeEntry[] }
    /**
     * An agent asked to show a theme (or none, null). `entry`: the one it just saved, ahead of the folder's watch.
     * The window answers with themes.report under `request` once it's drawn it.
     */
    | { type: "theme.apply"; id: string | null; entry?: ThemeEntry; request: string; replaced?: ThemeReplaced }
    /** The desktop app's update state changed: a check finished, an update started, moved on or ended. */
    | { type: "app.update"; info: AppUpdateInfo };

// ---------------------------------------------------------------------------
// Requests

/** The project script a terminal was opened to run, which names its tab. */
export interface TerminalScript {
    id: string;
    name: string;
}

/** Safe display/selector metadata only: commands, environments and login output stay off persistence. */
export interface TerminalLogin {
    provider: string;
    accountId: string;
    name: string;
    /** One of the user's servers: the sign-in is the CLI's there, reached from this machine (not asked of a server). */
    server?: string;
    /** Installs the CLI there instead (its installCommand), in this terminal. */
    install?: boolean;
}

/** One of the window's terminals. `exitCode`: its shell has exited (it's kept, with its output, until closed). */
export interface TerminalInfo {
    id: string;
    cwd: string;
    script?: TerminalScript;
    login?: TerminalLogin;
    exitCode?: number;
}

/**
 * The keybindings file as it is on disk (`text` undefined: there's none).
 * Each window builds its own keymap from it: what `mod` means depends on the
 * computer the window runs on.
 */
export interface KeybindingsFile {
    path: string;
    text?: string;
    /** It exists but couldn't be read. */
    error?: string;
}

export type { ThemeEntry };

/** A theme of the user's an agent's theme was saved over (theme.apply): its name, and its file's text for Undo. */
export interface ThemeReplaced {
    name: string;
    text: string;
}

/** How a theme came out in a window, for the agent that asked for it (theme.apply). */
export interface ThemeReport {
    request: string;
    /** It's showing (false: the window couldn't find or load it). */
    shown: boolean;
    scheme?: ThemeScheme;
    /** How much of the theme's background lies over its scene so text reads, 0–1: on average, and where it's most. */
    veil?: number;
    veilMost?: number;
    /** Layers (by index in the look shown) that couldn't be drawn. */
    failed?: number[];
    /** The window rests the scene (reduced motion, or the theme's Animate is off). */
    still?: boolean;
    /** The window with the theme on, the app sketched over it with made-up text: a JPEG, in base64. */
    picture?: string;
}

export interface HelloResult {
    version: string;
    protocol: number;
    home: string;
    platform: string;
    homeDir: string;
    /** Who's signed in to this machine, and its name (the sidebar's profile). */
    user: string;
    host: string;
    /** The folder the server was started in, when it's a project. */
    startCwd?: string;
    /** How many servers this Cavvy knows (src/servers), when it has any: a window then shows them beside its own sessions. */
    servers?: number;
    /** The window asking is on another machine, across a network (`cavvy gui --server`): it asks for less at a time. */
    far?: boolean;
}

/** A phone this machine lets in (src/link). */
export interface PhoneInfo {
    /** Its public key. */
    id: string;
    name: string;
    addedAt: number;
    /** When it last connected. */
    seenAt?: number;
    connected: boolean;
}

/** `code`: the pairing code on screen, as its QR says it. */
export interface PhonesState {
    phones: PhoneInfo[];
    code?: { url: string; expiresAt: number };
}

/** Where a machine is found by a phone, and what it's called: `id` its public key, `platform` its icon. */
export interface MachineCardInfo {
    /** The phone can bring its sign-in on the first stream. */
    brings?: true;
    id: string;
    relay?: string;
    name: string;
    platform: string;
}

/** How late the server ran what was due, in ms, since `since` (ms since the epoch): over that many ticks, and the worst. */
export interface LoopLag {
    since: number;
    samples: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
    /** `cpuMs`: the CPU the server's thread used over that tick; `waits`, `preempted`: the process's switches (src/server/loop-lag.ts). */
    worst: { at: number; ms: number; cpuMs?: number; waits?: number; preempted?: number }[];
}

export interface ServerMemory {
    rssMB: number;
    /** The JS heap as its last collection left it (0 before the first). */
    heapMB: number;
    /** What the allocator holds now and at most so far (the heap's own, buffers, strings' storage, the runtime's). */
    mallocMB: number;
    mallocPeakMB: number;
    arrayBuffersMB: number;
    /** With `types`: a walk of the heap. */
    objects?: number;
    extraMB?: number;
    types?: [string, number][];
}

/** What an image is asked to fit in, in pixels: scaled down to it, never up. */
export interface ImageBox { width: number; height: number }

export interface Methods {
    // Servers: other machines this Cavvy runs on, reached over SSH (src/servers/manager.ts). Not offered by a
    // server's own Cavvy. A call that needs the user's word says so in its result; `trust` carries the answer to
    // an unknown host's key back: the fingerprints that were shown.
    /**
     * Only a server's own Cavvy takes these, from one of the user's machines connected to it: what that machine
     * lends the server's sessions (kinds: src/tools/lent.ts; none: nothing any more), and the result of a call the
     * server sent it (offers.call).
     */
    "offers.set": { params: { kinds: string[]; mode?: string }; result: null };
    "offers.browsing": { params: { sessionId: string; open: boolean }; result: null };
    "offers.result": { params: { callId: string; text: string; isError?: boolean; images?: { type: "image"; mediaType: string; data: string }[] }; result: null };
    /**
     * Only the user's own machine takes this, from its windows: what it has for a session on one of its servers
     * that's lent its tools. `open`: make a session here for it (`true` or `"simulator"` for the Simulator; `"browser"` for the browser).
     */
    "offers.session": { params: { name: string; sessionId: string; title?: string; open?: boolean | "simulator" | "browser" }; result: LentSession };
    /** The same machine, to the same windows: the sessions on that server it asks its user something for right now. */
    "offers.asking": { params: { name: string }; result: { sessionId: string; lent: LentSession }[] };
    /** Moves a server session's tabs from the server's Chrome to this Mac's desktop browser (same URLs and active tab). */
    "offers.moveBrowser": { params: { name: string; sessionId: string; title?: string; urls: string[]; active?: number }; result: { id: string; state: BrowserState } };
    /**
     * Only a server takes these, from the user's own machine (src/servers/sync.ts, sync-state.ts): files
     * (skills, commands, agents, memory, themes, keybindings) and structured state (settings, remote plugins,
     * provider topology, and opt-in Cavvy API keys / MCP secrets).
     */
    /** `digest`: the asking machine's files (filesDigest); null when this server's are the same. */
    "sync.files": { params: { digest?: string }; result: Record<string, string> | null };
    "sync.apply": { params: { files: { path: string; data: string; sha: string; exec?: boolean }[]; remove: string[] }; result: { written: number; removed: number } };
    /** `signIns`: also which CLIs there need signing in (needsSignIn), which takes starting each. */
    "sync.state": { params: { signIns?: boolean }; result: { digest?: string; missingClis: string[]; needsSignIn: { provider: string; accountId: string; name: string }[] } };
    "sync.applyState": { params: { digest: string; payload: unknown; signIns?: boolean }; result: unknown };
    /**
     * Sessions on the user's other machines (src/server/far-peers.ts). `peers.hub`: the user's own computer, connected
     * to this server, answers for every other machine (`peers.call` events), with `peers.result`. `peers.list`,
     * `peers.read`, `peers.send`: asked of a server by that computer, about the server's own sessions.
     */
    "peers.hub": { params: Record<string, never>; result: null };
    "peers.result": { params: { callId: string; result?: unknown; error?: string }; result: null };
    "peers.list": { params: { query?: string; limit: number }; result: unknown[] };
    "peers.read": { params: { id: string; turns?: number }; result: unknown };
    "peers.send": { params: { id: string; message: string; from: { id: string; title: string; mode: string } }; result: unknown };
    /** A new session on this server in `cwd`, started by a session on another machine (`from`), with `prompt` as its first message. */
    "peers.start": { params: { cwd: string; prompt: string; title?: string; model?: string; effort?: string; from: { id: string; title: string; mode: string } }; result: unknown };
    /** The phones this machine lets in. */
    "phones.state": { params: Record<string, never>; result: PhonesState };
    /** A new pairing code, good once, for two minutes; and off the screen again. */
    "phones.showCode": { params: Record<string, never>; result: PhonesState };
    "phones.hideCode": { params: Record<string, never>; result: null };
    /** No longer let in, here and on the user's servers: what it has open is cut now. */
    "phones.remove": { params: { id: string }; result: null };
    /** On a server, from the user's own computer: lets in a phone paired there. */
    "phones.allow": { params: { id: string; name: string; pairedAt?: number }; result: MachineCardInfo };
    /** On a server, from the user's own computer: the phones only it had let in go (the server is being removed there). */
    "phones.leave": { params: Record<string, never>; result: null };
    "servers.list": { params: Record<string, never>; result: { servers: ServerSummary[] } };
    /**
     * Each server's sessions, kept up to date from then on (servers.overview events) for the window that asks, which
     * is also told what sessions on machines no window is on have to say (servers.notify). Starts nothing on a server.
     */
    "servers.overview": { params: Record<string, never>; result: { machines: MachineOverview[]; /** Engine.listSeq, as the list was made. */ seq?: number } };
    /**
     * Something a session's row offers (rename, pin, settle, archive, delete, restore: RELAYED_SESSION_METHODS),
     * asked of a session on a server by a window that isn't on it. `params`: that call's own, with the session's id.
     * Nothing of the server's answer is passed on, but whether a session it's about to archive works in a worktree
     * (RELAYED_ARCHIVE_OFFER), and whether a session it deleted was never saved (no Undo).
     */
    "servers.relay": { params: { name: string; method: string; params: Record<string, unknown> }; result: { worktree: true } | { unsaved: true } | { title: string } | null };
    "servers.add": { params: { name: string; destination: string; port?: number; identityFile?: string; trust?: string[]; sync?: boolean }; result: AddResult };
    "servers.copy": { params: { name: string }; result: { took: string; left?: string } };
    "servers.sync": { params: { name?: string }; result: { results: ServerSyncItemResult[] } };
    "servers.setSync": { params: { name: string; on: boolean }; result: null };
    "servers.setSshRelay": { params: { name: string; on: boolean }; result: null | { relayUnconfirmed: true } };
    "servers.check": { params: { name: string }; result: ServerCheck };
    /**
     * `retry`: the window's connection trying again by itself. `renew`: the sign-in it was last given opened nothing.
     * `link`: for a connection of the window's own to that server, for one of its sessions opened in this window: the
     * window isn't on that server, so it's still told of that server's other sessions from here.
     */
    "servers.connect": { params: { name: string; trust?: string[]; retry?: boolean; renew?: boolean; link?: boolean }; result: ConnectResult };
    /** `stop`: though sessions there are working or waiting. `force`: that, and though it runs a newer build than this one. */
    "servers.update": { params: { name: string; force?: boolean; stop?: boolean; trust?: string[] }; result: UpdateResult };
    "servers.disconnect": { params: { name: string }; result: null };
    "servers.stop": { params: { name: string }; result: null };
    "servers.remove": { params: { name: string }; result: null };
    /** Undoes a `servers.remove` made since this Cavvy started. */
    "servers.restore": { params: { name: string }; result: null };
    /** Brings a server's port to this machine under the same number, for a sign-in whose page calls it (`target`: the sign-in, which this machine must know with that port); until `servers.unforward` or the window goes. */
    "servers.forward": { params: { name: string; port: number; target: string }; result: null };
    "servers.unforward": { params: { name: string; port: number }; result: null };
    /**
     * An MCP server's sign-in started by a session on server `name`: its page (`url`) ends by calling a port on the
     * machine with the browser, which is this one. This machine answers that call for a while and hands what it
     * was sent to the server's Cavvy (mcp.callback).
     */
    "servers.mcpCallback": { params: { name: string; url: string }; result: null };
    /** What the page of an MCP sign-in under way here ended with, brought by the machine with the browser: how it was taken (an HTTP status; 404 when no sign-in waits for it). */
    "mcp.callback": { params: { query: string }; result: { status: number } };
    "terminal.open": { params: { id: string; cwd: string; cols: number; rows: number; login?: { provider: string; accountId: string; /** One of the user's servers: that CLI's sign-in there, in this terminal. */ server?: string; name?: string }; /** A sign-in card's command, typed into the new shell for the user to run. */ signIn?: { session: string; interaction: string } }; result: { id: string; cwd: string } };
    "terminal.write": { params: { id: string; data: string }; result: null };
    /** The window has drawn this many characters of the terminal's output (flow control). */
    "terminal.ack": { params: { id: string; chars: number }; result: null };
    "terminal.resize": { params: { id: string; cols: number; rows: number }; result: null };
    "terminal.close": { params: { id: string }; result: null };
    /** The session's browser: where it stands, with its tabs. It starts with the first page, not with this. */
    "browser.state": { params: { id: string }; result: BrowserState };
    /**
     * The window shows the session's current tab, in a pane of this size (CSS pixels; `scale`: device pixels per CSS pixel):
     * the page takes that size, and frames come as browser.frame until browser.unwatch. Another call with a new size resizes. `adapt`: they're as heavy as its
     * connection takes, and may be WebP (src/browser/pace.ts); it says in its browser.ack how long a word there and back takes, in ms.
     * A chat preview follows the existing viewport. Its dimensions are a fallback for older machines. `side`: how many pixels its
     * longer side is drawn at, so its pictures needn't have more; they may be WebP.
     */
    "browser.watch": { params: { id: string; width: number; height: number; scale: number; adapt?: boolean; preview?: boolean; side?: number }; result: BrowserState };
    "browser.unwatch": { params: { id: string }; result: null };
    /** The window has received this frame; decoding independently retains only the latest waiting picture. */
    "browser.ack": { params: { id: string; frameId: string; trip?: number }; result: null };
    /** What the person did in the pane; the agent is told of it (a pointer only moving isn't). */
    "browser.input": { params: { id: string; tab?: number; input: BrowserInput }; result: null };
    /** The address bar and the tab strip: the person opening or leaving a page drives the tab. */
    "browser.command": { params: { id: string; command: BrowserCommand; url?: string; tab?: number }; result: BrowserState };
    /** The person answers a confirm or prompt the page is showing. */
    "browser.dialog": { params: { id: string; accept: boolean; text?: string; tab?: number }; result: null };
    /**
     * Picks the option at `index` of the dropdown the pane lists (BrowserTabInfo.choice); without one, closes the list.
     * `list` is that list's id: a pick made in a list that's been replaced since picks nothing.
     */
    "browser.choose": { params: { id: string; index?: number; tab?: number; list?: number }; result: null };
    /**
     * What the page has the focus on to type in, once the last input has reached it: a phone opens its keyboard for it. `kind`
     * is an input's type or inputmode, absent when there's nothing to type in. `reveal` scrolls it into view.
     */
    "browser.typing": { params: { id: string; tab?: number; reveal?: boolean }; result: { kind?: string } };
    /** The pane's find bar, in a page of the headless browser: `query` ("" clears what it marked); `step` 0 searches anew, 1 and -1 go to the next and previous match. `active` counts from 1 (0: none). */
    "browser.find": { params: { id: string; query: string; step?: number; tab?: number }; result: { matches: number; active: number } };
    /**
     * Whether computer use can be offered here, and with `look` (which starts its helper) what macOS allows it.
     * `computer.ask` has macOS ask for one, and opens its page in System Settings.
     */
    "computer.access": { params: { look?: boolean }; result: ComputerAccessState };
    "computer.ask": { params: { what: "control" | "screen" }; result: null };
    /** The session's simulator: its device, whether it runs, and the devices there are (looked up again). */
    "simulator.state": { params: { id: string }; result: SimulatorState };
    /**
     * The window shows the session's simulator: its pictures come as simulator.frame until simulator.unwatch. `side`: the longest
     * side the pane draws the screen at, in device pixels, so pictures aren't larger than shown (called again when it changes). `video`: from a window across a
     * network, which can show video: it gets that where the Mac can make it. Called again, it starts afresh.
     */
    "simulator.watch": { params: { id: string; side?: number; video?: boolean }; result: SimulatorState };
    "simulator.unwatch": { params: { id: string }; result: null };
    /** The window has received this picture. */
    "simulator.ack": { params: { id: string; frameId: string }; result: null };
    /** What the person did in the pane; the agent is told of it the next time it looks. */
    "simulator.input": { params: { id: string; input: SimulatorInput }; result: null };
    /** The device menu: use another device (`select`), start the session's (`boot`, a device given picks it first), or shut it down. */
    "simulator.command": { params: { id: string; command: SimulatorCommand; udid?: string }; result: SimulatorState };
    /** After scripts.run, once the window has sent what was typed while it opened: the script's command may be typed now. */
    "terminal.arm": { params: { id: string }; result: null };
    /**
     * Terminals belong to a window: its connection presents the window's key (a
     * WebSocket subprotocol, "window.<32 hex digits>"), and only a connection
     * with that key reaches them. They keep running for a while when it goes.
     */
    "terminal.list": { params: Record<string, never>; result: TerminalInfo[] };
    /** How late the server's thread runs what's due (src/server/loop-lag.ts): measuring starts with the first call. */
    "server.lag": { params: { reset?: boolean }; result: LoopLag };
    /** What the server's memory is made of (src/server/memory-probe.ts); `types`: the most common kinds of object too. */
    "server.memory": { params: { types?: boolean }; result: ServerMemory };
    /** Sessions whose latest work couldn't be saved (a full disk) and would be lost if Cavvy quit now: the desktop app asks before quitting. */
    /** `working`: this computer's sessions quitting would stop (0 while an update restarts the app). */
    "server.unsaved": { params: Record<string, never>; result: { sessions: { id: string; title: string }[]; working: number } };
    /**
     * Takes the window's terminal on this connection (after a reload or a
     * reconnect). What it printed since `have` (the last terminal.data's `pos`)
     * comes first, as terminal.data, ahead of this reply; without `have`, or if
     * that much is no longer kept, all of what is, with `reset`.
     */
    /** Login terminals clear the screen and never replay output, regardless of `have`. */
    "terminal.attach": { params: { id: string; have?: number }; result: TerminalInfo };
    hello: { params: { client?: string }; result: HelloResult };
    "keybindings.get": { params: Record<string, never>; result: KeybindingsFile };
    /** The user's themes in ~/.cavvy/themes, each checked. */
    "themes.list": { params: Record<string, never>; result: ThemeEntry[] };
    /** Deletes one; answers what its file held, for Undo. */
    "themes.remove": { params: { id: string }; result: { text?: string } };
    /** Puts back a deleted one (Undo). */
    "themes.restore": { params: { id: string; text: string; replace?: boolean }; result: null };
    /** A window's answer to theme.apply. */
    "themes.report": { params: ThemeReport; result: null };
    /** The theme a window shows now (null: none) and in which scheme: sent as it changes, for ThemeList. */
    "themes.showing": { params: { id: string | null; scheme: ThemeScheme }; result: null };
    /** Creates the keybindings file from the template when there's none; true when it did. */
    "keybindings.create": { params: Record<string, never>; result: { created: boolean; path: string } };
    "scripts.list": { params: { cwd: string }; result: ProjectScripts };
    /** Creates a script, or updates the one with `id`. */
    "scripts.save": { params: { cwd: string; id?: string; name: string; command: string; icon?: ScriptIcon | null; runOnWorktreeCreate?: boolean }; result: ProjectScript };
    "scripts.delete": { params: { cwd: string; id: string }; result: null };
    /** Every script's id, in the new order. */
    "scripts.reorder": { params: { cwd: string; ids: string[] }; result: ProjectScripts };
    /**
     * Opens terminal `id` in `cwd`; the stored script's command is typed into it once the window arms it (terminal.arm) and the shell is reading.
     * `setup`: the ticket projects.createWorktree gave this window, to run the setup script in the new worktree (once).
     */
    "scripts.run": { params: { id: string; cwd: string; script: string; cols: number; rows: number; setup?: string }; result: { id: string; cwd: string; script: ProjectScript } };
    /** The setup script of the repository `cwd` is in, and whether it may run there. */
    "scripts.setupInfo": { params: { cwd: string }; result: SetupInfo };
    "sessions.list": { params: { limit?: number; archived?: boolean }; result: SessionSummary[] };
    /**
     * Both lists at once, and `seq`: the last change to them sent before they were made (Engine.listSeq). A window replays
     * the changes it heard while it waited that came after it, as the list doesn't have them.
     */
    "sessions.lists": {
        params: {
            limit?: number;
            /** Remote clients use "" to start, then the last list's version. */
            since?: string;
            /** Rows edited since that list, to read back even if unchanged on the server. */
            refresh?: string[];
            /** A first screen ahead of a large history. */
            front?: boolean;
        };
        result: SessionLists;
    };
    /** Prompts and replies in every session containing `query` (literal, any case, 2–200 characters). `archived` limits it to archived (true) or other (false) sessions. */
    "sessions.search": { params: { query: string; limit?: number; archived?: boolean; /** The rest of the search just asked: with what its servers found (SessionSearchResult.pending). */ rest?: boolean; /** From a window on a server (its name), of the user's own computer: its sessions and the other servers', that server searching its own. */ others?: string; /** This computer's sessions only, not its servers' (a phone asks each of them itself). */ alone?: boolean }; result: SessionSearchResult };
    /** Search is about to be used (its box opened): what it reads is read meanwhile. Answered at once. */
    "sessions.searchWarm": { params: Record<string, never>; result: null };
    /**
     * `worktree`: in a worktree of its own, on a new branch named from `about` (its first message), where the folder is in
     * a Git repository with a commit; elsewhere in the folder, as without it (an older server ignores it). See ProjectInfo.ownWorktree.
     * `from`: the branch it starts from, by its full name (refs/heads/…, refs/remotes/…); none: ProjectInfo.worktreeFrom.
     * `project`: the project it's listed under, when `cwd` is another checkout of the same repository (a pull request's worktree).
     */
    "session.create": { params: { cwd: string; model?: string; mode?: PermissionModeId; worktree?: { about: string; from?: string }; project?: string }; result: SessionSnapshot };
    /** `last`: only the last that many turns (the rest are counted in `earlier`); all without it. */
    /** `last`: no more than this many of its latest turns; `budget`: and no more than fit this many bytes (at least one). */
    /** `since`: what the window had (its snapshot's epoch, the last seq it applied): what it missed, if it can be had. */
    "session.open": { params: SessionFirstPage & { id: string; since?: { epoch: string; seq: number } }; result: SessionSnapshot | SessionResumed };
    /** A turn whole: one sent folded (Turn.folded), as its work is shown. Null when it's gone (a rewind). */
    "session.turn": { params: { id: string; turnId: string }; result: { turn: Turn; agents: AgentRun[] } | null };
    /**
     * The turns before `before` (a turn the window has): `count` of them (40 by default), or all back to the one holding
     * message `through`, or all of them with `all`. Fails with `gone` when the window's turns were replaced (a rewind).
     */
    "session.turns": { params: { id: string; before: string; count?: number; through?: { seg: number; index: number }; all?: boolean; fold?: boolean; upTo?: number; after?: string }; result: SessionTurnsPage };
    /** That page on the way up to Show earlier. Null if too large to send speculatively. */
    "session.turnsAhead": { params: { id: string; before: string; fold?: boolean }; result: SessionTurnsPage | null };
    /** A sub-agent whole: its steps, instructions and report (one the window has only part of: AgentRun.partial). */
    "session.agent": { params: { id: string; agentId: string }; result: AgentRun | null };
    /** Every sub-agent, as its row in the Agents list shows it (AgentRun.partial): those a window wasn't sent (agentsMore). */
    "session.agentList": { params: { id: string }; result: AgentRun[] };
    /**
     * Find, in the turns before `before` (the first the window has): where `query` appears, counted as the window
     * counts it (src/transcript/find-text.ts), at most MAX_MATCHES. All the turns without `before`. And in `turns` (those
     * it was sent folded: it can't count them itself), in order with the rest.
     */
    "session.find": { params: { id: string; query: string; before?: string; turns?: string[]; gap?: { after: string; before: string } }; result: { matches: SessionFindMatch[] } };
    "session.close": { params: { id: string }; result: null };
    /** The session's side chat (opened if it has none), with `text` sent to it. */
    "session.sideChat": { params: { id: string; text?: string }; result: { id: string } };
    /** Close the side chat the user saw. Older clients name only the parent. */
    "session.closeSideChat": { params: { id: string; chat?: string }; result: null };
    /** Undo that close. An expired action must not reopen a later chat. */
    "session.reopenSideChat": { params: { id: string; chat?: string }; result: { id: string } };
    /** The session this window has on screen, or none: the others' words can come less often. */
    /**
     * `reading`: those on screen there that can be read (`id` and a split's other pane; not covered, their transcripts
     * in): only those are seen (SessionSummary.seenAt). Undefined: `id` (a window from before).
     */
    "session.shown": { params: { id?: string; reading?: string[] }; result: null };
    /** A first message is being typed on Home, for a session in a worktree of its own in `cwd` (from the branch `from`): the server may have it made and its agent started by the time it's sent. */
    "session.ready": { params: { cwd: string; mode?: PermissionModeId; from?: string }; result: null };
    /** `literal`: send a leading /word as a message. Unknown commands fail with `unknown_command`, so clients keep the draft. */
    /** `mode`: what it does if a turn is running (default: the followUpBehavior setting). */
    /**
     * `once`: a mark of the sender's own; sent again with it (the answer was lost with the connection), it's answered as the first was.
     * `after`: the last turn as the sender knew it (null: none). Refused (`moved`) if there's been another since, or something is asked:
     * for a message that waited for a connection.
     */
    "session.send": { params: { id: string; once?: string; after?: { id: string; at?: number } | null; text: string; images?: { mediaType: string; data: string }[]; files?: WireFile[]; literal?: boolean; mode?: FollowUpMode }; result: { queued: boolean } };
    /** Whether a message with this `once` came. `epoch`: the session's (SessionSnapshot) as it was sent; another now, and nobody knows. */
    "session.had": { params: { id: string; once: string; epoch?: string }; result: { had?: boolean } };
    "session.interrupt": { params: { id: string }; result: null };
    /** The machines agents can run on, for work started in `cwd`. */
    "orchestrate.places": { params: { cwd: string }; result: WorkPlace[] };
    /** One prompt, given to a team: its lead's new session. `machines`: WorkPlace names. Fails with `needs_mode` outside Auto and Bypass. */
    "orchestrate.start": { params: { cwd: string; text: string; mode: PermissionModeId; images?: { mediaType: string; data: string }[]; files?: WireFile[]; from?: string; machines?: string[]; asked?: string }; result: { id: string } };
    /**
     * Asked of a server by the user's own computer, for a team that one leads (src/server/outpost.ts): what it has room
     * for; its copy of a repository; an agent there; and what the agents are to do and how they are, answered when
     * there's news (`wait`). Anywhere else they're refused (`unsupported`).
     */
    "team.place": { params: Record<string, never>; result: unknown };
    "team.repo": { params: { repo: string; user?: { name: string; email: string } }; result: { path: string } };
    "team.start": { params: Record<string, unknown>; result: { session: string; model?: string } };
    "team.sync": { params: { work: string; since: number; orders: unknown[]; wait: boolean }; result: unknown };
    "orchestrate.control": { params: { id: string; action: "pause" | "resume" | "stop" }; result: null };
    "session.respond": { params: { id: string; interactionId: string; response: InteractionResponse }; result: null };
    "session.setModel": { params: { id: string; ref: string; persist?: boolean }; result: null };
    "session.setMode": { params: { id: string; mode: PermissionModeId }; result: null };
    "session.setFastMode": { params: { id: string; enabled: boolean }; result: null };
    /** The window's input box for the session has an unsent message (`present`), or no longer has: one being written holds off compacting while idle. */
    "session.draft": { params: { id: string; present: boolean; /** The Rewind dialog open on it, rather than a message being written. */ dialog?: boolean }; result: null };
    "session.setEffort": { params: { id: string; effort: EffortLevel }; result: null };
    "session.rename": { params: { id: string; title: string }; result: null };
    "session.compact": { params: { id: string; instructions?: string }; result: null };
    "session.rewindTargets": { params: { id: string }; result: RewindTargetInfo[] };
    /** Whether the session's last file restore can still be undone (session.rewindUndo without `undo`). */
    "session.rewindCanUndo": { params: { id: string }; result: boolean };
    "session.rewindPlan": { params: { id: string; index: number }; result: RewindPlanInfo };
    /** `text` and what the prompt carried (images, files) go back to the input box, as with an edited queued message. */
    "session.rewind": { params: { id: string; index: number; planId: string; code: boolean; conversation: boolean }; result: RewindResult };
    /** Put back the files a rewind restored (`undo` from its result; without it, the session's last restore), as they were before it. */
    "session.rewindUndo": { params: { id: string; undo?: string }; result: { restored: string[]; failed: { path: string; error: string }[] } };
    /** A new session with the conversation up to the end of the turn of the prompt at `index` (TurnPrompt.index, or Turn.pos.index for imported prompts), which the window showed as turn `turn` with `text`. */
    /**
     * `soon`: answer at once with how the fork will look (`making` set) while it's made, when the turn is in the
     * conversation as built; open it (session.open) for the fork itself. Calls on it wait until it's made, and fail
     * as making it did.
     */
    "session.fork": { params: SessionFirstPage & { id: string; index: number; text: string; turn: string; soon?: boolean }; result: SessionSnapshot };
    "session.changes": { params: { id: string }; result: ChangesInfo };
    /**
     * `worktree`: another worktree of the session's repository to look at (a path `session.worktrees` lists);
     * any other folder is refused. Turn scopes are the session's own folder's only.
     */
    /** `pathToken` / `baseToken`: handles from an earlier listing (GitFileDiff.pathToken, baseTokens), instead of `path` / `base`. */
    /**
     * `commit`: the commit scope's (HEAD when unset). `ignoreWhitespace`: lines that differ only in whitespace are unchanged.
     * `full`: with a path, that file's diff with every line as context (the review pane's hidden lines).
     */
    /**
     * `lines`: at most this many diff lines in the reply, the files past them `deferred` (fetched one by one as they're
     * shown). `summary`: no lines at all, only which files changed and by how much (a count, a list).
     */
    "session.gitChanges": { params: { id: string; scope: GitScope; base?: string; baseToken?: string; path?: string; pathToken?: string; turnId?: number; worktree?: string; commit?: string; ignoreWhitespace?: boolean; full?: boolean; lines?: number; summary?: boolean }; result: GitChangesInfo };
    /** The recent commits of HEAD (of `worktree`, another worktree of the session's repository), newest first. */
    "session.gitLog": { params: { id: string; worktree?: string }; result: { commits: GitLogEntry[]; more: boolean } };
    /** The worktrees of the repository the session's folder is in (none outside one), with their branch's lead on the main branch. */
    "session.worktrees": { params: { id: string }; result: SessionWorktreeInfo[] };
    /** `sessionId`: the session it's for, so the call goes to that session's machine. */
    /** The branch of the folder against its upstream, from local refs (no network). */
    "git.sync": { params: { cwd: string; sessionId?: string }; result: GitSyncInfo };
    "git.branches": { params: { cwd: string; sessionId?: string }; result: GitBranchList };
    /** The folder's uncommitted files and their counts, no lines: what a window lists before a session is there. `path`: that one file, with its lines. */
    "git.changes": { params: { cwd: string; path?: string }; result: GitChangesInfo };
    /** Fetch the branch's remote (or origin). */
    "git.fetch": { params: { cwd: string; sessionId?: string }; result: GitSyncInfo & { remote: string } };
    /** Fetch, then fast-forward only; refused while a session works in the folder. */
    "git.pull": { params: { cwd: string; sessionId?: string }; result: GitPullResult };
    /** Refused while a session works in the folder. `remote`: `branch` is a remote one (origin/x). */
    "git.switch": { params: { cwd: string; sessionId?: string; branch: string; remote?: boolean }; result: { branch: string; created?: boolean } };
    /** A new branch at HEAD, switched to. */
    "git.createBranch": { params: { cwd: string; sessionId?: string; name: string }; result: { branch: string } };
    /** The open pull requests of the folder's GitHub repository (needs gh, signed in: codes gh_missing, sign_in, not_github). */
    "git.pullRequests": { params: { cwd: string; sessionId?: string }; result: GitPrListInfo };
    /** Pull request `pr` (#123, 123 or its URL) checked out in a worktree of its own. */
    "git.prWorktree": { params: { cwd: string; sessionId?: string; pr: string }; result: GitPrWorktree };
    /**
     * GitHub (src/server/github): the pull requests and issues of `cwd`'s repository, through the person's own gh (codes
     * not_github, gh_missing, sign_in, needs_trust, offline, rate). `query`: GitHub's search words. `after`: GhList.next.
     */
    "github.list": { params: { cwd: string; sessionId?: string; kind: "pr" | "issue"; query: string; after?: string }; result: GhList };
    /** What was open when it was last looked at, without asking GitHub: to show until it answers. */
    "github.kept": { params: { cwd: string; sessionId?: string; kind: "pr" | "issue" }; result: { list?: GhList } };
    "github.pull": { params: { cwd: string; sessionId?: string; number: number }; result: GhPull };
    /** `count`: how many files it's known to change, so they're asked for side by side. */
    "github.files": { params: { cwd: string; sessionId?: string; number: number; count?: number }; result: GhFiles };
    "github.issue": { params: { cwd: string; sessionId?: string; number: number }; result: GhIssue };
    "github.choices": { params: { cwd: string; sessionId?: string }; result: GhChoices };
    /** The end of a failed GitHub Actions job's log. */
    "github.checkLog": { params: { cwd: string; sessionId?: string; job: string }; result: { text: string } };
    /** One thing done there as the person signed in; `number`: the pull request or issue. `repo`: the one on screen; refused when the folder's is another by now. */
    "github.act": { params: { cwd: string; sessionId?: string; repo?: string; number: number; action: GhAction }; result: GhActed };
    "github.createIssue": { params: { cwd: string; sessionId?: string; repo?: string; title: string; body?: string; labels?: string[]; assignees?: string[] }; result: { number: number; url: string } };
    /** The saved guide and whether one is being written. `wait` can join that request. Only `write` can start one. */
    "github.guide": { params: { cwd: string; sessionId?: string; repo?: string; number: number; write?: boolean; wait?: boolean }; result: { guide?: GhGuide; writing?: boolean } };
    /** The views saved for the repository. `save`: keep one first; without a name, forget it. */
    "github.views": { params: { cwd: string; sessionId?: string; save?: Partial<GhView> & { id: string } }; result: GhView[] };
    "session.gitPublishInfo": { params: { id: string }; result: GitPublishInfo };
    "session.gitPublish": { params: { id: string } & GitPublishRequest; result: { pr?: GitPrInfo; created?: true } };
    "session.gitPrState": { params: { id: string }; result: { pr?: GitPrInfo } };
    /** `pathTokens`: files whose names were shown redacted (GitFileDiff.pathToken), with `paths` for the rest. */
    /** `newBranch`: commit there instead, a branch made from HEAD, which then checks it out (the old branch stays where it was). */
    "session.gitCommit": { params: { id: string; paths: string[]; pathTokens?: string[]; message: string; expectedHead?: GitCommitHead; newBranch?: string }; result: GitCommitInfo };
    /** A small model's title and description for a pull request from this branch into `base`. */
    "session.gitPrText": { params: { id: string; base?: string }; result: GitPrTextInfo };
    /** A small model's branch name for `text` (what the work is), after the `worktree.branchPrefix` setting. */
    "session.gitBranchName": { params: { id: string; text: string }; result: GitBranchNameInfo };
    /** The same, from Home (no session yet): the project's settings and small model. */
    "projects.suggestBranch": { params: { path: string; text: string }; result: GitBranchNameInfo };
    "session.gitCommitMessage": { params: { id: string; paths: string[]; pathTokens?: string[] }; result: GitCommitMessageInfo };
    "session.pin": { params: { id: string; pinned: boolean }; result: null };
    /**
     * With `removeWorktree`, the managed worktree the session works in goes too (its branch stays), when nothing
     * would be lost; otherwise it's kept and `kept` says why. Ignored files wait for `deleteIgnored`, as with
     * projects.removeWorktree, and the session isn't archived until then.
     */
    /** `unused`: remove the worktree only as ArchiveOffer's `unused` said (checked again: "not_unused" if not), with its branch. */
    "session.archive": { params: { id: string; archived: boolean; removeWorktree?: boolean; deleteIgnored?: string; unused?: boolean }; result: ArchiveResult | null };
    "session.archiveOffer": { params: { id: string }; result: ArchiveOffer };
    "session.planInfo": { params: { id: string; toolId?: string }; result: PlanInfo };
    /** A managed worktree on a new branch, and a new session there working on the plan; the plan card is answered so the planning session stops. */
    "session.implementPlan": { params: ImplementPlanParams; result: ImplementPlanResult };
    /** Tasks waiting for the user on this machine; `servers`: and on the servers it's connected to. */
    "suggestions.list": { params: { servers?: boolean }; result: SuggestionList };
    /** Those waiting in `cwd`'s project whose title has every word of `query`, most important first. */
    "suggestions.find": { params: { cwd: string; query: string }; result: SuggestionMatch[] };
    /** Starts a session in `project` (or gives the one at it already) whose agent checks the tasks waiting there and notes each in plain words. */
    "suggestions.sort": { params: { project: string; model: string; effort?: string }; result: { sessionId: string } };
    /** One of them, to show its card outside its session. */
    "session.suggestionCard": { params: { id: string; suggestionId: string }; result: SuggestionCard };
    /** A suggested task's card: claim it to start it, record how the start went, dismiss or restore it (SuggestionAction). */
    "session.suggestion": { params: { id: string; suggestionId: string } & SuggestionAction; result: SuggestionState };
    /**
     * Start a suggested task on this machine, as the user: the window calls it on the target machine's connection.
     * An earlier session with the same origin key is returned instead of making another. Never relayed, and never
     * among what a server may ask this machine for.
     */
    "tasks.start": { params: StartTaskParams; result: StartTaskResult };
    /** Writes the plan as Markdown, in the session's folder or the Cavvy home; an existing file only with `replace`. */
    "session.savePlan": { params: { id: string; toolId?: string; path?: string; replace?: boolean }; result: { path: string } };
    "session.settle": { params: { id: string; settled: boolean }; result: null };
    /**
     * Out of the list until `until` (the server's clock, ms), or until it needs you: a question, an approval, a
     * failure, or the end of the turn it was running. `until: null` wakes it now.
     */
    "session.snooze": { params: { id: string; until: number | null }; result: null };
    /** Named again by the small model from the conversation so far; the old title stays when that fails. */
    "session.regenerateTitle": { params: { id: string }; result: { title: string } };
    /** Never settled by itself when it's been idle (`on`), or as any other again. */
    "session.neverSettle": { params: { id: string; on: boolean }; result: null };
    /** Moves its files to the trash (sessions.remove follows); session.restore puts them back for a week. */
    /** `unsaved`: it was never saved, so it was only closed: there's nothing for session.restore to bring back. */
    "session.delete": { params: { id: string }; result: null | { unsaved: true } };
    "session.restore": { params: { id: string }; result: null };
    /** The sessions in the trash (deleted in the past week), the most recently deleted first. */
    /** `servers`: those deleted on the servers this machine is connected to (each row says which), not its own. */
    /** `servers`: the servers' instead of this machine's own (ServersTrash; a Cavvy from before it said which didn't answer sends the rows alone). */
    "sessions.trash": { params: { servers?: boolean }; result: TrashedSessionSummary[] | ServersTrash };
    "session.killShell": { params: { id: string; shellId: string }; result: null };
    /**
     * Stop background tasks (SessionState.backgroundTasks) by id, or every one running: how each went. `left`: also
     * end what the session's commands left running that no task shows (as stopping every one does).
     */
    "session.stopBackground": { params: { id: string; ids?: string[]; left?: boolean }; result: { results: Record<string, BackgroundStopResult> } };
    /** Clear the finished tasks from the Background panel. */
    "session.clearBackground": { params: { id: string }; result: null };
    /** Restart the session's agent CLI process (/tasks restart): what it runs in the background stops. */
    "session.restartCli": { params: { id: string }; result: null };
    "session.stopWatch": { params: { id: string; watchId: string }; result: null };
    /** A sign-in a window's own feature needs (publishing found GitHub signed out): the session's card. Answers when the user is done with it. */
    "session.askSignIn": { params: { id: string; target: string }; result: "signed-in" | "later" | "cannot" };
    /** Brings back the card of a sign-in the user put off (a watch of kind "sign-in"). */
    "session.signIn": { params: { id: string; watchId: string }; result: null };
    /** New shells no longer get this secret. */
    "session.forgetSecret": { params: { id: string; name: string }; result: null };
    /** Stop a delegated task (by its sub-agent's id), or every one still running. Task sub-agents stop with the turn. */
    "session.stopAgent": { params: { id: string; agentId?: string }; result: { stopped: number } };
    "session.export": { params: { id: string }; result: { markdown: string } };
    "session.toolOutput": { params: { id: string; toolId: string }; result: { output: string } };
    /** A block of a turn whole: one sent without all of itself (ThinkingBlock.omitted). Null when it's gone. */
    "session.block": { params: { id: string; turnId: string; blockId: string }; result: Block | null };
    /** The images a prompt carried, by its turn's `pos` (TurnPrompt only says how many). */
    /** `thumb`: each as its row shows it (a small WebP), for a window across a network; the images themselves otherwise. `box`: as fs.image's. */
    "session.promptImages": { params: { id: string; seg: number; index: number; thumb?: boolean; box?: ImageBox }; result: { images: { mediaType: string; data: string; copy?: true }[] } };
    "session.toolImage": { params: { id: string; key: string; thumb?: boolean; box?: ImageBox }; result: { mediaType: string; data: string; copy?: true } };
    /** One of the session's schedules: pause, resume, run now, or delete. `found` false: it's gone already. */
    "session.schedule": { params: { id: string; scheduleId: string; action: ScheduleAction }; result: { found: boolean } };
    /** Pick up again by itself once the usage limit that stopped the last turn resets (after "Don't continue"). Refused, with why, when it can't. */
    "session.resumeAfterLimit": { params: { id: string }; result: null };
    /** By the message's id (queueIds). With `edit`, the message comes back to put in the input box, images and files too. */
    "session.dequeue": { params: { id: string; queueId: number; edit?: boolean }; result: { removed: boolean; text?: string; images?: { mediaType: string; data: string }[]; files?: WireFile[] } };
    /** "Send now": steer the running turn with it, or run it now if none is running. `sent` false: it had already gone. */
    "session.sendQueuedNow": { params: { id: string; queueId: number }; result: { sent: boolean; started?: boolean } };
    /** Move a queued message to position `to` (0 runs next). */
    "session.moveQueued": { params: { id: string; queueId: number; to: number }; result: { moved: boolean } };
    "models.list": { params: { refresh?: boolean }; result: ProviderModels[] };
    "session.setAccount": { params: { id: string; provider: string; accountId: string }; result: null };
    "accounts.list": { params: { provider: string; refresh?: boolean }; result: AccountInfo[] };
    "accounts.add": { params: { provider: string; id: string; name: string; folder?: string }; result: AccountInfo };
    "accounts.rename": { params: { provider: string; id: string; name: string }; result: null };
    "accounts.remove": { params: { provider: string; id: string; confirmedFolder: string }; result: null };
    "accounts.setDefault": { params: { provider: string; id: string }; result: null };
    "providers.list": { params: Record<string, never>; result: ProviderInfo[] };
    /** `model`: the default model it set, when there was none yet. */
    "providers.setKey": { params: { provider?: string; key: string }; result: { provider: string; masked: string; warning?: string; model?: string } };
    "providers.removeKey": { params: { provider: string }; result: { reset: ModelSettingName[] } };
    /** Turn on an agent CLI provider after checking (with the CLI) that it's installed and signed in. */
    "providers.connectCli": { params: { provider: string }; result: { description: string; warning?: string; model?: string } };
    /**
     * Signs an agent CLI in on this machine, with its own sign-in, and turns it on: Cavvy runs the command and this
     * window is sent how it stands (the `providers.signIn` event) until it ends, at once when it's signed in already.
     * Refused ("unsupported") for a CLI whose sign-in Cavvy can't run itself.
     */
    "providers.signIn": { params: { provider: string }; result: null };
    /** A step the user took in one: starting over, putting it off, or the code its page gave. */
    "providers.signInAct": { params: { provider: string; action: SignInAction }; result: null };
    /**
     * Installs an agent CLI on this machine with its own installer, in the background: providers.list says while it
     * runs (`installing`) and why it failed (`installError`). One that failed before is tried again.
     */
    "providers.install": { params: { provider: string }; result: { installed: boolean } };
    /** Set all of an agent CLI's environment variables (those left out are removed). It has to be turned on. */
    "providers.setEnv": { params: { provider: string; vars: AgentEnvVar[] }; result: null };
    /** Add a named instance of an agent CLI (`base`: claude-code, codex, …); its models are listed with its setup. */
    "providers.addInstance": { params: AgentInstanceInput & { base: string }; result: { id: string } };
    "providers.updateInstance": { params: AgentInstanceInput & { id: string }; result: { reset: ModelSettingName[] } };
    /** Its running turns go on; a session on it then asks for another model. */
    "providers.removeInstance": { params: { id: string }; result: { reset: ModelSettingName[] } };
    /** Recent Claude Code and Codex sessions that ran in this folder. */
    "cliSessions.list": { params: { cwd: string }; result: CliSessionsList };
    /** Import one into a Cavvy session (or open the one that already holds it). */
    "cliSessions.import": { params: SessionFirstPage & { cwd: string; source: string; id: string }; result: SessionSnapshot };
    "projects.recent": { params: Record<string, never>; result: ProjectInfo[] };
    /** This window's browser before a session is started. No chat or worktree is created. */
    /** `server`: the folder is on that server of this machine's, so its pages open here as that server's sessions' do (lent). */
    "projects.browser": { params: { cwd: string; server?: string }; result: { id: string } };
    /**
     * The first message was sent: the window's new-session pages open in `sessionId`'s browser instead (the same
     * addresses and tab). Null if empty or replaced since the window opened `projectId`. Older clients omit it.
     * `id`: the session here that lends its browser, for a server's.
     */
    "projects.browserMove": { params: { sessionId: string; title?: string; projectId?: string }; result: { state: BrowserState; id?: string } | null };
    "projects.inspect": { params: { path: string; home?: boolean }; result: ProjectInfo };
    /** Folders the user's Claude Code and Codex history names, newest first: a first project to offer when there are none. */
    "projects.suggested": { params: Record<string, never>; result: SuggestedProject[] };
    "projects.worktrees": { params: { path: string }; result: WorktreeInfo[] };
    /** `git worktree add -b`, with the repository's hooks off. */
    "projects.createWorktree": { params: CreateWorktreeParams; result: CreateWorktreeResult };
    /**
     * `git worktree remove` without --force, for a managed worktree; its branch is kept. `path` is any folder in
     * the repository. With ignored files in it, nothing happens until `deleteIgnored` is the `confirm` it returned.
     */
    "projects.removeWorktree": { params: { path: string; worktree: string; deleteIgnored?: string }; result: RemoveWorktreeResult };
    /**
     * Refused with "confirm_paid" for more than two paid-API models without `confirmPaid`, "needs_trust" (its
     * `folder`) when the repository's Git config needs trust, and "needs_project_trust" when the new worktrees'
     * project configuration does; nothing is created then.
     */
    "runs.start": { params: StartRunParams; result: { runId: string; results: RunResult[] } };
    "projects.trust": { params: { path: string; trust: boolean }; result: ProjectInfo };
    "projects.forget": { params: { path: string }; result: null };
    /** Put a folder first among the recent projects, without a session in it. */
    "projects.remember": { params: { path: string }; result: ProjectInfo };
    /** `limit`: how many at most (12 unless given, 200 at most). */
    "fs.mentions": { params: { cwd: string; query: string; limit?: number }; result: string[] };
    /** Direct children for Add to chat, relative to the project. Folders end in /. */
    "fs.children": { params: { cwd: string; dir: string }; result: string[] };
    "fs.dirs": { params: { path: string }; result: { path: string; parent?: string; dirs: string[] } };
    /** A new, empty folder `name` in the folder `path` (Open a project folder's New folder): its absolute path. */
    "fs.mkdir": { params: { path: string; name: string }; result: { path: string } };
    /** The editors Cavvy knows, and the one chosen in settings. */
    "editors.list": { params: Record<string, never>; result: { editors: EditorInfo[]; selected?: string } };
    /**
     * Open a file (at a line) or a project folder in the chosen editor, on the
     * server's machine. The path is resolved against the session's folder (or
     * `cwd`, a project open in Cavvy) and must be inside its workspace roots.
     */
    /** `gitToken`: a file a Git listing showed redacted (GitFileDiff.pathToken), instead of `path`. */
    "fs.open": { params: { sessionId?: string; cwd?: string; path?: string; gitToken?: string; line?: number; col?: number; folder?: boolean }; result: { editor: string } };
    /** Which of these paths (from agent text) are files inside the session's roots: each one's absolute path, or null. At most 200. */
    "fs.exists": { params: { sessionId?: string; cwd?: string; paths: string[] }; result: (string | null)[] };
    /** A PNG, JPEG, GIF or WebP file anywhere on this machine (judged by its bytes; a relative path is the session's), for showing an image the model's reply names. `box`: a copy of it that fits there, when that's fewer bytes (a phone's; `copy` says it's one), with the `version` of the file it's of: asked with that, a file that isn't it any more is refused ("changed"). `have`: the `version` of the copy the asker holds; while the file is that still, the answer is `same`, with no `data`. */
    "fs.image": { params: { sessionId?: string; cwd?: string; path: string; box?: ImageBox; version?: string; have?: string }; result: { mediaType: string; data: string; copy?: true; version?: string; same?: true } };
    /** Go to file: the files of the session's folder (as @-mentions list them: ignored ones left out) that best match `query`, best first. */
    "fs.files": { params: { sessionId?: string; cwd?: string; query: string; limit?: number }; result: { paths: string[] } };
    /**
     * Search in project: text in the session's folder, nothing outside it. A window's newer search (or fs.searchCancel)
     * stops its last one, which answers with `cancelled`. A query that can't be searched for is refused ("invalid").
     */
    "fs.search": { params: { sessionId?: string; cwd?: string; query: string; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean }; result: ProjectSearchResult };
    /** Stop this window's search under way, if any (`sessionId`: the session it was for, so it goes to that session's machine). */
    "fs.searchCancel": { params: { sessionId?: string }; result: null };
    /** The Files tab works in the inspected project before a session, or the session's own folder. */
    /** `have`: the `rev` of the copy the asker holds. While the file is that still, the answer is "same" without it. */
    "fs.document": { params: { cwd: string; sessionId?: string; path: string; have?: string }; result: FileContent | { kind: "same" } };
    "fs.save": { params: { cwd: string; sessionId?: string; path: string; version: string; text: string }; result: null };
    /** A file inside the session's folders, for the file viewer: refused ("outside") past them, links followed included. */
    "fs.read": { params: { sessionId?: string; cwd?: string; path: string }; result: FileContent };
    /** Uses the cwd's default provider unless given; an optional command name is checked before creating a session. */
    /** `home`: for the new-session screen, without those that need an open session. `command`: refused when a first message can't be it. */
    "commands.list": { params: { cwd: string; provider?: string; command?: string; home?: boolean }; result: CommandInfo[] };
    /** Plugins and marketplaces, with each plugin's state for `cwd`'s folder (without one: the user's own settings only). */
    "plugins.list": { params: { cwd?: string }; result: PluginsInfo };
    /** Change plugins or marketplaces. Fetching (git, npm) happens before it answers; every open folder reloads after. */
    "plugins.action": { params: PluginActionParams; result: PluginsInfo & { message: string } };
    /** A plugin maker's logo: their GitHub account's avatar (fetched by the server, as the GUI loads no outside images), or null. */
    "plugins.logo": { params: { owner: string }; result: { mediaType: string; data: string } | null };
    "settings.get": { params: { cwd?: string }; result: GuiSettings };
    "settings.update": { params: { patch: GuiSettings }; result: GuiSettings };
    /** The agent CLIs' plan limits known so far: the last ones saved before the server started, then any newer report. */
    "limits.get": { params: Record<string, never>; result: PlanLimits[] };
    /** The model each alias was last served as, by CLI and account (ServedModel). */
    "served.get": { params: Record<string, never>; result: ServedModel[] };
    /**
     * Asks the CLIs where these plans stand now (all turned on, without `plans`), and what plan each account is on;
     * what's new comes as `limits` events (a plan's name, as `models.changed`). `force`: also those just reported or asked.
     */
    "limits.refresh": { params: { plans?: { provider: string; accountId?: string }[]; force?: boolean }; result: null };
    /** Tokens and cost per provider and model, from the session transcripts. */
    /** `brief`: without `buckets`, for another machine adding this one's to its own. */
    "usage.summary": { params: { days: UsageDays; brief?: boolean; /** This computer's own at once if its servers are slow (UsageSummary.waiting), for a window that then asks for the rest. */ first?: boolean; /** This machine's own, without its servers': a phone asks each itself. */ alone?: boolean; /** The rest of the summary just asked for: with the servers it was waiting for. */ rest?: boolean }; result: UsageSummary };
    /** Whether the desktop app is behind origin/main, as of the last check. */
    "app.update.get": { params: Record<string, never>; result: AppUpdateInfo };
    /** Fetch origin/main now and compare it with the installed build. `maxAgeMs`: unless the last check is newer than that. */
    "app.update.check": { params: { maxAgeMs?: number }; result: AppUpdateInfo };
    /** Build and install main (scripts/update-desktop.ts), then restart the app. It runs on its own: progress comes as app.update events. */
    "app.update.start": { params: Record<string, never>; result: AppUpdateInfo };
    /**
     * Something went wrong in the window's own code, in a browser: kept in this server's problems log
     * (src/util/problems.ts). The desktop app's window tells the app instead, which keeps it without a server.
     * `message`: what, and on the lines after it where it was thrown, when `stack` doesn't say.
     */
    "problem.report": { params: { message: string; stack?: string; session?: string }; result: null };
    /**
     * The session's folder's MCP servers, read again from settings and
     * .mcp.json (so what the terminal's /mcp did shows), each with what it
     * runs. With `name`, just that one, in full.
     */
    "session.mcp": { params: { id: string; name?: string }; result: McpListInfo };
    /** Approve a project server for exactly the configuration `fingerprint` names. If it changed since, nothing is saved: `approved` is false, with the fresh list. */
    "session.mcpApprove": { params: { id: string; name: string; fingerprint: string }; result: { approved: boolean; list: McpListInfo } };
    "session.mcpReject": { params: { id: string; name: string }; result: McpListInfo };
    "session.mcpRevoke": { params: { id: string; name: string }; result: McpListInfo };
    /** Read its configuration again and start it afresh, if it may run (a changed .mcp.json server asks again instead). */
    "session.mcpReconnect": { params: { id: string; name: string }; result: McpListInfo };
    /**
     * Start signing in to a remote server (OAuth): answers with the link to
     * open once it's ready. The sign-in finishes in the browser; the server's
     * status follows in session events, and a failure comes as a notice.
     */
    "session.mcpSignIn": { params: { id: string; name: string }; result: { url: string } };
    /** Forget a remote server's stored sign-in; it asks to sign in again. */
    "session.mcpSignOut": { params: { id: string; name: string }; result: McpListInfo };
    /** Connected servers' resources matching `query`, for the composer's @ menu. */
    "session.mcpResources": { params: { id: string; query: string }; result: McpResourceInfo[] };
}

export type Method = keyof Methods;

export type { PluginInfo, PluginListing, PluginScope, MarketplaceInfo as PluginMarketplaceInfo } from "../plugins/info";

export interface PluginsInfo extends PluginListing {
    /** The folder the states are for, and whether its project settings count. */
    cwd?: string;
    trusted: boolean;
}

export type PluginActionParams =
    | { action: "install"; id: string; scope: PluginScope; cwd?: string }
    | { action: "uninstall" | "enable" | "disable"; id: string; scope?: PluginScope; cwd?: string }
    | { action: "update"; id?: string; cwd?: string }
    | { action: "marketplaceAdd"; source: string; cwd?: string }
    | { action: "marketplaceRemove" | "marketplaceUpdate"; name: string; cwd?: string };
export type ParamsOf<M extends Method> = Methods[M]["params"];
export type ResultOf<M extends Method> = Methods[M]["result"];

export type ClientMessage = { id: number; method: Method; params: unknown };
export type ServerMessage = { id: number; result: unknown } | { id: number; error: RpcFailure } | { event: ServerEvent };
