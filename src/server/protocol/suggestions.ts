// Tasks an agent suggested, and starting them.
import type { SuggestionNote } from "../../agent/suggestion-notes";
import type { EffortLevel } from "./common";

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

export interface SuggestionsMethods {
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
}
