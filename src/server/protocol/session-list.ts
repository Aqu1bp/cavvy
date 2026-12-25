// The sidebar: every session as a row, search, runs, sessions of the CLIs, the bin.
import type { PermissionModeId, WireFile } from "./common";
import type { Interaction } from "./interactions";
import type { SessionFindMatch, SessionResumed, SessionSnapshot, SessionStatus, SessionTurnsPage } from "./session";
import type { AgentRun, Block, Turn } from "./timeline";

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
    /** A newer search from the same window replaced this one; its hits are dropped. */
    stale?: boolean;
    /** These are this machine's own: its servers hadn't answered yet. Asked again with `rest`, theirs come with them. */
    pending?: boolean;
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

export interface SessionListMethods {
    "sessions.list": { params: { limit?: number; archived?: boolean }; result: SessionSummary[] };
    /**
     * Both lists at once, and `seq`: the last change to them sent before they were made (Engine.listSeq). A window replays
     * the changes it heard while it waited that came after it, as the list doesn't have them.
     */
    "sessions.lists": { params: { limit?: number }; result: { sessions: SessionSummary[]; archived: SessionSummary[]; seq: number } };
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
    "session.open": { params: { id: string; last?: number; budget?: number; fold?: boolean; since?: { epoch: string; seq: number } }; result: SessionSnapshot | SessionResumed };
    /** A turn whole: one sent folded (Turn.folded), as its work is shown. Null when it's gone (a rewind). */
    "session.turn": { params: { id: string; turnId: string }; result: { turn: Turn; agents: AgentRun[] } | null };
    /**
     * The turns before `before` (a turn the window has): `count` of them (40 by default), or all back to the one holding
     * message `through`, or all of them with `all`. Fails with `gone` when the window's turns were replaced (a rewind).
     */
    "session.turns": { params: { id: string; before: string; count?: number; through?: { seg: number; index: number }; all?: boolean; fold?: boolean; upTo?: number; after?: string }; result: SessionTurnsPage };
    /** A sub-agent whole: its steps, instructions and report (one the window has only part of: AgentRun.partial). */
    "session.agent": { params: { id: string; agentId: string }; result: AgentRun | null };
    /** Every sub-agent, as its row in the Agents list shows it (AgentRun.partial): those a window wasn't sent (agentsMore). */
    "session.agentList": { params: { id: string }; result: AgentRun[] };
    /**
     * Find, in the turns before `before` (the first the window has): where `query` appears, counted as the window
     * counts it (src/words/find-text.ts), at most MAX_MATCHES. All the turns without `before`. And in `turns` (those
     * it was sent folded: it can't count them itself), in order with the rest.
     */
    "session.find": { params: { id: string; query: string; before?: string; turns?: string[]; gap?: { after: string; before: string } }; result: { matches: SessionFindMatch[] } };
    "session.close": { params: { id: string }; result: null };
    /** The session's side chat (opened if it has none), with `text` sent to it. */
    "session.sideChat": { params: { id: string; text?: string }; result: { id: string } };
    /** Close the session's side chat: it's discarded, once a while for Undo has passed. */
    "session.closeSideChat": { params: { id: string }; result: null };
    /** The side chat closed a moment ago, back (Undo). Fails once it's been discarded. */
    "session.reopenSideChat": { params: { id: string }; result: { id: string } };
    /** The session this window has on screen, or none: the others' words can come less often. */
    /**
     * `reading`: those on screen there that can be read (`id` and a split's other pane; not covered, their transcripts
     * in): only those are seen (SessionSummary.seenAt). Undefined: `id` (a window from before).
     */
    "session.shown": { params: { id?: string; reading?: string[] }; result: null };
    "session.rename": { params: { id: string; title: string }; result: null };
    "session.pin": { params: { id: string; pinned: boolean }; result: null };
    /**
     * With `removeWorktree`, the managed worktree the session works in goes too (its branch stays), when nothing
     * would be lost; otherwise it's kept and `kept` says why. Ignored files wait for `deleteIgnored`, as with
     * projects.removeWorktree, and the session isn't archived until then.
     */
    /** `unused`: remove the worktree only as ArchiveOffer's `unused` said (checked again: "not_unused" if not), with its branch. */
    "session.archive": { params: { id: string; archived: boolean; removeWorktree?: boolean; deleteIgnored?: string; unused?: boolean }; result: ArchiveResult | null };
    "session.archiveOffer": { params: { id: string }; result: ArchiveOffer };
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
    "session.export": { params: { id: string }; result: { markdown: string } };
    "session.toolOutput": { params: { id: string; toolId: string }; result: { output: string } };
    /** A block of a turn whole: one sent without all of itself (ThinkingBlock.omitted). Null when it's gone. */
    "session.block": { params: { id: string; turnId: string; blockId: string }; result: Block | null };
    /** The images a prompt carried, by its turn's `pos` (TurnPrompt only says how many). */
    /** `thumb`: each as its row shows it (a small WebP), for a window across a network; the images themselves otherwise. */
    "session.promptImages": { params: { id: string; seg: number; index: number; thumb?: boolean }; result: { images: { mediaType: string; data: string }[] } };
    "session.toolImage": { params: { id: string; key: string; thumb?: boolean }; result: { mediaType: string; data: string } };
    /** Recent Claude Code and Codex sessions that ran in this folder. */
    "cliSessions.list": { params: { cwd: string }; result: CliSessionsList };
    /** Import one into a Cavvy session (or open the one that already holds it). */
    "cliSessions.import": { params: { cwd: string; source: string; id: string }; result: SessionSnapshot };
}
