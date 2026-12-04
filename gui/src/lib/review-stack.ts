// The diff reader's stacked files (components/ReviewPane): which files have one side (a new or
// deleted file's diff gets one line-number column, and stays unified side by side), which view it
// opens on, how tall a file not drawn yet is guessed to be, which file is under the top of the view
// (its header is the stuck one), and how far the scroll moves to keep what's in view in place when
// files above it change height. Its view menu is review-menu.ts, loaded with the reader.

import type { DiffHunk, GitFileDiff } from "@shared/protocol";
import type { ReviewScope } from "../state/changes";

/**
 * One side: a new, untracked or deleted file, every line of it that side's. Git's change wins over the
 * edit tools' status; a line of the other side (or context) keeps both columns, so no number is lost.
 */
export function oneSided(f: { status: "added" | "modified" | "deleted"; change?: GitFileDiff["change"]; hunks: Pick<DiffHunk, "lines">[] }): boolean {
    const ch = f.change ?? f.status;
    const side = ch === "added" || ch === "untracked" ? "add" : ch === "deleted" ? "del" : undefined;
    return side !== undefined && f.hunks.every((h) => h.lines.every((l) => l.t === side));
}

/**
 * Whether This session has something to show, as the session's server said on its folder's last answer
 * (GitChangesInfo.sessionShown); undefined when it hasn't: not yet, or never (an older server, which can't
 * show it). Another worktree's answers, and failed ones, say nothing of it.
 */
export function sessionShownBy(answer: { sessionShown?: boolean; error?: string; worktree?: string } | undefined): boolean | undefined {
    return answer && answer.worktree === undefined && !answer.error && typeof answer.sessionShown === "boolean" ? answer.sessionShown : undefined;
}

/**
 * A refusal of the "session" scope as an older server gives it (it checks the scope against the ones it knows): the
 * session's server was rolled back since it said This session has something to show.
 */
export function refusesScope(e: unknown): boolean {
    const code = (e as { code?: string } | undefined)?.code;
    const msg = (e as Error | undefined)?.message ?? "";
    return code === "invalid" && /unknown changes scope/i.test(msg);
}

/** The view the diff reader opens on when none is asked for or remembered: This session once it has something to show, else Uncommitted. */
export const defaultScope = (shown: boolean | undefined): "session" | "uncommitted" => (shown ? "session" : "uncommitted");

/** The view shown for the one picked: This session, until it has something to show (or with a server that can't show it), is Uncommitted. */
export const shownFor = (scope: ReviewScope, shown: boolean | undefined): ReviewScope => (scope === "session" && !shown ? "uncommitted" : scope);

/**
 * The rows DiffView draws for a file: its lines, and a header for each hunk after the file's top. Hunks still
 * to come (a deferred file) are guessed from its counts, with a hunk's worth of context, or as a screenful
 * when the list didn't count them: files waiting for theirs aren't all drawn (and fetched) at once.
 */
export const DEFERRED_ROWS = 24;
export function stackRows(f: { hunks: Pick<DiffHunk, "oldStart" | "lines">[]; added?: number; removed?: number; deferred?: boolean; pieces?: unknown[] }): number {
    if (!f.hunks.length) return f.added || f.removed ? (f.added ?? 0) + (f.removed ?? 0) + 6 : f.deferred ? DEFERRED_ROWS : 0;
    // A row for each piece's label too.
    return f.hunks.reduce((n, h, i) => n + h.lines.length + (i > 0 || h.oldStart > 1 ? 1 : 0), f.pieces?.length ?? 0);
}

/** What a file's mark says (GitFileDiff.since): the folder no longer has it as the session left it. */
export const SINCE: Record<NonNullable<GitFileDiff["since"]>, string> = { changed: "Changed since", gone: "Not in folder" };

/**
 * A file's pieces as diffs of their own (GitFileDiff.pieces), each under its label: its hunks out of the file's (one
 * piece's after the other), its counts and its note. Undefined for a file drawn as one diff.
 */
export function pieceDiffs<T extends { hunks: DiffHunk[]; added: number; removed: number; note?: string; pieces?: GitFileDiff["pieces"] }>(f: T): { label: string; diff: T }[] | undefined {
    if (!f.pieces?.length) return undefined;
    let at = 0;
    return f.pieces.map((p) => {
        const { pieces: _, note: __, ...rest } = f;
        const diff = { ...rest, hunks: f.hunks.slice(at, at + p.hunks), added: p.added, removed: p.removed, ...(p.note ? { note: p.note } : {}) } as T;
        at += p.hunks;
        return { label: p.label, diff };
    });
}

/** Folding animates the file's height; past this many rows it's instant (each frame would lay out every row). */
export const FOLD_SMOOTH_ROWS = 400;
export const foldsSmoothly = (rows: number) => rows <= FOLD_SMOOTH_ROWS;

/** The last of `n` files (tops in order) starting at or above `y`; -1 when none does. */
export function cardAt(n: number, topOf: (i: number) => number, y: number): number {
    let lo = 0;
    let hi = n - 1;
    let found = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (topOf(mid) <= y) {
            found = mid;
            lo = mid + 1;
        } else hi = mid - 1;
    }
    return found;
}

/**
 * How far to scroll so the view stays on what it showed when files change height: the sum of the changes
 * of files that ended at or above the view's top. Their tops are taken after the change, in order; the file
 * the view is in keeps its own rows in place (DiffView), and files below don't move it.
 */
export function anchorShift(changes: readonly { top: number; before: number; after: number }[], scrollTop: number): number {
    let shift = 0;
    for (const c of changes) {
        const was = c.top - shift;
        if (was + c.before <= scrollTop + 0.5) shift += c.after - c.before;
    }
    return shift;
}

/**
 * Where the view was before files changed height. A page that gets shorter than the view's place is pulled up to its
 * end at once, before the change is known: `scrollTop` is then the page's `max`, under where the view was at its last
 * scroll event (`seen`), or at the one before (`before`) when the pull's own event has come by now. What ended above
 * the view is told from where it was, not from there.
 */
export function viewBefore(scrollTop: number, seen: number, before: number, max: number): number {
    if (scrollTop < max - 1) return scrollTop;
    return seen > scrollTop ? seen : seen === scrollTop && before > seen ? before : scrollTop;
}
