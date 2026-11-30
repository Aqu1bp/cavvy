// The diff reader's worktree picker: which Cavvy sessions work in each
// worktree (by their folder; the server says which sub-agents do, see
// src/server/worktree-agents.ts), and the reader's choice of worktree, with
// the views each worktree has.

import type { SessionSummary, WorkingIn, WorktreeAgent } from "@shared/protocol";
import { normalPath, worktreeOf } from "@shared/worktree-agents";
import type { ReviewScope } from "../state/changes";

export interface WorktreeWork {
    /** Cavvy sessions in it: running ones first, then the latest. */
    sessions: { id: string; title: string; running: boolean }[];
    /** Sub-agents working in it now. */
    agents: WorktreeAgent[];
}

/**
 * What's working in each worktree (keyed by its path as listed): the sessions whose folder is in it
 * (not `self`, nor set-aside ones unless running), and the sub-agents the server found in it.
 */
export function worktreeWork(
    worktrees: { path: string; agents?: WorktreeAgent[] }[],
    sessions: Pick<SessionSummary, "id" | "cwd" | "title" | "status" | "settled" | "updatedAt">[],
    o: { home?: string; self?: string } = {},
): Map<string, WorktreeWork> {
    const byNormal = new Map<string, string>();
    for (const w of worktrees) {
        const n = normalPath(w.path, o.home);
        if (n && !byNormal.has(n)) byNormal.set(n, w.path);
    }
    const normals = [...byNormal.keys()];
    const out = new Map<string, WorktreeWork>(worktrees.map((w) => [w.path, { sessions: [], agents: w.agents ?? [] }]));
    const active = (s: { status: string }) => s.status === "running" || s.status === "waiting";
    const ordered = [...sessions].sort((a, b) => Number(active(b)) - Number(active(a)) || b.updatedAt - a.updatedAt);
    for (const s of ordered) {
        if (s.id === o.self || (s.settled && !active(s))) continue;
        const cwd = normalPath(s.cwd, o.home);
        const w = cwd && worktreeOf(cwd, normals);
        if (w) out.get(byNormal.get(w)!)!.sessions.push({ id: s.id, title: s.title || "New session", running: active(s) });
    }
    return out;
}

/**
 * Where the header puts the session: the worktree its latest changes are in (SessionState.workedIn, what it changed
 * there is counted), else the one the agent works in (its branch is).
 */
export const whereWorks = (s: { workingIn?: WorkingIn; workedIn?: WorkingIn }) => s.workedIn ?? s.workingIn;

/** The branch of the worktree the agent works in (SessionState.workingIn), as the header names it. */
export const workingBranch = (w: WorkingIn) => w.branch || (w.head ? `Detached · ${w.head.slice(0, 7)}` : "Worktree");

// ---------------------------------------------------------------------------
// The reader's choice

/**
 * What the diff reader shows: the session's own folder (no `worktree`) or another worktree of its
 * repository, the view and base there, and the session's own view and base, kept while away.
 */
export interface ReviewPlace {
    worktree?: string;
    scope: ReviewScope;
    base?: string;
    own?: { scope: ReviewScope; base?: string };
}

/** The views another worktree has: Git's. Turns and Cavvy's edits are the session's own folder's. */
export const OTHER_WORKTREE_SCOPES: ReadonlySet<ReviewScope> = new Set(["session", "uncommitted", "branch", "commit"]);

/**
 * Looking at `worktree` (undefined: the session's own folder). Another worktree opens on its branch,
 * against its base, committed or not, since agents commit as they go; going back to the session's
 * folder brings back the view it had.
 */
export function pickWorktree(cur: ReviewPlace, worktree: string | undefined): ReviewPlace {
    if (worktree === cur.worktree) return cur;
    const own = cur.worktree === undefined ? { scope: cur.scope, base: cur.base } : cur.own;
    if (worktree === undefined) return { scope: own?.scope ?? "uncommitted", base: own?.base };
    return { worktree, scope: "branch", own };
}

/**
 * Asked to look at `worktree` (a turn's card naming where it worked, the header): that worktree on its branch against
 * the main branch, or on what a turn or the session did there, even when it's the one already looked at in another
 * view or against another base.
 */
export function requestWorktree(cur: ReviewPlace, worktree: string, scope: ReviewScope = "branch"): ReviewPlace {
    return { ...pickWorktree(cur, worktree), scope, base: undefined };
}

/**
 * The agent moved (whereWorks): into another worktree, the reader goes there, on what the session changed there
 * (`scope`) or its branch, and between the two as the session's changes there come and go (a rewind); back to the
 * session's own folder, the reader leaves the worktree it moved out of (`was`) and comes back too. Another worktree the
 * user picked stays.
 */
export function followAgent(cur: ReviewPlace, now: string | undefined, was: string | undefined, scope?: "session"): ReviewPlace {
    if (now !== undefined) return now !== cur.worktree ? requestWorktree(cur, now, scope) : cur.scope === (scope ? "branch" : "session") ? { ...cur, scope: scope ?? "branch" } : cur;
    return was !== undefined && cur.worktree === was ? pickWorktree(cur, undefined) : cur;
}

/** A view picked: another worktree takes only Git's (the others are disabled there, but just in case). */
export function pickScope(cur: ReviewPlace, scope: ReviewScope): ReviewPlace {
    if (cur.worktree !== undefined && !OTHER_WORKTREE_SCOPES.has(scope)) return cur;
    return { ...cur, scope };
}

/**
 * Back to the session's own folder when the worktree looked at is gone: no longer listed, its folder
 * missing, or now the session's own. `listed` undefined (not known yet) changes nothing.
 */
export function keepWorktree(cur: ReviewPlace, listed: { path: string; exists: boolean; prunable?: string; current: boolean }[] | undefined): ReviewPlace {
    if (cur.worktree === undefined || !listed) return cur;
    const w = listed.find((x) => x.path === cur.worktree);
    return w && w.exists && w.prunable === undefined && !w.current ? cur : pickWorktree(cur, undefined);
}

/**
 * Whether the diff on screen is the session's own folder's, so what's the session's alone (comments
 * for its next message, Commit, Push, the editor) can act on it. Both the choice and the answer on
 * screen must be the session's: after switching back from another worktree, that worktree's answer
 * stays on screen until the session's comes. Cavvy edits are always the session's.
 */
export function ownOnScreen(selected: string | undefined, scope: ReviewScope, answer: { worktree?: string } | undefined): boolean {
    if (selected !== undefined) return false;
    return scope === "cavvy" || answer?.worktree === undefined;
}
