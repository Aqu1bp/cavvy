// The conversation as the windows show it: turns, their blocks, and the diffs in them.
import type { DiagnosticReport } from "../../lsp/diagnostics";
import type { EffortLevel, FileChip, ToolCategoryId } from "./common";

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
