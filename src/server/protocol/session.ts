// One open session: its state, its pages, what changes it (SessionOp), and what's asked of it.
import type { BackgroundTaskInfo } from "../../backends/live/info";
import type { ModelSummary } from "./accounts";
import type { EffortLevel, PermissionModeId, WireFile } from "./common";
import type { Interaction, InteractionResponse } from "./interactions";
import type { McpStatus } from "./mcp";
import type { ImplementPlanParams, ImplementPlanResult, PlanInfo } from "./projects";
import type { SuggestedBy, SuggestionState } from "./suggestions";
import type { AgentRun, Block, Turn } from "./timeline";

export type { BackgroundTaskInfo } from "../../backends/live/info";

/**
 * How a request to stop a background task went: stopped by it, not confirmed in time, refused, can't be stopped
 * alone, no such task, or it had already ended on its own (it keeps its own outcome).
 */
export type BackgroundStopResult = "stopped" | "timeout" | "failed" | "not_stoppable" | "unknown" | "ended";

export interface TodoEntry {
    content: string;
    status: "pending" | "in_progress" | "completed";
    activeForm?: string;
}

export type SessionStatus = "idle" | "running" | "waiting" | "error";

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

/**
 * A queued message: "steer" joins the running turn at its next step, "queue" waits for it to end,
 * "turn" must wait (images, files, commands), "held" waits for the user: it came back after a restart, or the
 * session's CLI account was removed (queuedWhy says so; picking an account sends it).
 */
export type QueuedMode = "steer" | "queue" | "turn" | "held";

/** What a message sent while a turn runs does (the followUpBehavior setting, or the opposite key). */
export type FollowUpMode = "steer" | "queue";

/** A schedule as a list shows it (src/agent/schedule.ts keeps the jobs). */
export interface ScheduleInfo {
    id: string;
    kind: "loop" | "cron" | "resume";
    prompt: string;
    /** "every 10m", "weekdays at 9:00 AM", "once, Tue 21 Oct, 2:30 PM". */
    when: string;
    recurring: boolean;
    durable: boolean;
    paused: boolean;
    nextAt?: number;
    expiresAt?: number;
    lastRunAt?: number;
    runs: number;
    /** Came due while the session was busy: runs as soon as it isn't. */
    due: boolean;
}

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
}

export interface SessionSnapshot {
    state: SessionState;
    turns: Turn[];
    agents: AgentRun[];
    seq: number;
    /** Whose `seq` it is: the session as the server has it read in now (session.open's `since`). */
    epoch?: string;
    /** Turns before these that weren't sent (session.open's `last`): session.turns has them. */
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
    /** A sub-agent started (or replaced, with the same id). */
    | { op: "agent"; agent: AgentRun }
    | { op: "agent.patch"; id: string; patch: Partial<Omit<AgentRun, "id" | "blocks">> }
    /** Adds a block to a sub-agent's activity, or replaces the one with that id. */
    | { op: "agent.block"; id: string; block: Block }
    | { op: "agent.block.patch"; id: string; blockId: string; patch: Partial<Block> }
    | { op: "agent.append"; id: string; blockId: string; field: "text" | "progress"; text: string };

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

export interface WatchInfo {
    id: string;
    /** "pull-request", "monitor", or "sign-in": one the user put off, which wakes the agent once they've signed in. */
    kind: string;
    label: string;
    url?: string;
    detail?: string;
}

export interface SessionTurnMethods {
    /** `literal`: send a leading /word as a message. Unknown commands fail with `unknown_command`, so clients keep the draft. */
    /** `mode`: what it does if a turn is running (default: the followUpBehavior setting). */
    "session.send": { params: { id: string; text: string; images?: { mediaType: string; data: string }[]; files?: WireFile[]; literal?: boolean; mode?: FollowUpMode }; result: { queued: boolean } };
    "session.interrupt": { params: { id: string }; result: null };
    "session.respond": { params: { id: string; interactionId: string; response: InteractionResponse }; result: null };
    "session.setModel": { params: { id: string; ref: string; persist?: boolean }; result: null };
    "session.setMode": { params: { id: string; mode: PermissionModeId }; result: null };
    "session.setFastMode": { params: { id: string; enabled: boolean }; result: null };
    /** The window's input box for the session has an unsent message (`present`), or no longer has: one being written holds off compacting while idle. */
    "session.draft": { params: { id: string; present: boolean; /** The Rewind dialog open on it, rather than a message being written. */ dialog?: boolean }; result: null };
    "session.setEffort": { params: { id: string; effort: EffortLevel }; result: null };
    "session.compact": { params: { id: string; instructions?: string }; result: null };
    "session.planInfo": { params: { id: string; toolId?: string }; result: PlanInfo };
    /** A managed worktree on a new branch, and a new session there working on the plan; the plan card is answered so the planning session stops. */
    "session.implementPlan": { params: ImplementPlanParams; result: ImplementPlanResult };
    /** Writes the plan as Markdown, in the session's folder or the Cavvy home; an existing file only with `replace`. */
    "session.savePlan": { params: { id: string; toolId?: string; path?: string; replace?: boolean }; result: { path: string } };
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
    /** One of the session's schedules: pause, resume, run now, or delete. `found` false: it's gone already. */
    "session.schedule": { params: { id: string; scheduleId: string; action: "pause" | "resume" | "run" | "delete" }; result: { found: boolean } };
    /** Pick up again by itself once the usage limit that stopped the last turn resets (after "Don't continue"). Refused, with why, when it can't. */
    "session.resumeAfterLimit": { params: { id: string }; result: null };
    /** By the message's id (queueIds). With `edit`, the message comes back to put in the input box, images and files too. */
    "session.dequeue": { params: { id: string; queueId: number; edit?: boolean }; result: { removed: boolean; text?: string; images?: { mediaType: string; data: string }[]; files?: WireFile[] } };
    /** "Send now": steer the running turn with it, or run it now if none is running. `sent` false: it had already gone. */
    "session.sendQueuedNow": { params: { id: string; queueId: number }; result: { sent: boolean; started?: boolean } };
    /** Move a queued message to position `to` (0 runs next). */
    "session.moveQueued": { params: { id: string; queueId: number; to: number }; result: { moved: boolean } };
    "session.setAccount": { params: { id: string; provider: string; accountId: string }; result: null };
}

export interface SessionHistoryMethods {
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
    "session.fork": { params: { id: string; index: number; text: string; turn: string; last?: number; budget?: number; fold?: boolean; soon?: boolean }; result: SessionSnapshot };
}
