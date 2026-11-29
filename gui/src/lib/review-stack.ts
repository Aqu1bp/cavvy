// The diff reader's stacked files (components/ReviewPane): which files have one side (a new or
// deleted file's diff gets one line-number column, and stays unified side by side), what the view
// menu offers and calls each view, how tall a file not drawn yet is guessed to be, which file is
// under the top of the view (its header is the stuck one), and how far the scroll moves to keep
// what's in view in place when files above it change height.

import type { DiffHunk, GitFileDiff } from "@shared/protocol";
import type { ReviewScope } from "../state/changes";
import type { ReviewPlace } from "./worktree-work";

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
 * The views, by the names the menu and its button show. What each covers is in docs/git.md. Cavvy's own record of its
 * edits is This session where there's no Git repository; Last turn is the newest Turn N, and isn't in the menu.
 */
export const VIEWS: Record<Exclude<ReviewScope, "turn">, { label: string }> = {
    session: { label: "This session" },
    uncommitted: { label: "Uncommitted" },
    branch: { label: "Branch" },
    commit: { label: "Commit" },
    "last-turn": { label: "Last turn" },
    cavvy: { label: "This session" },
};

/** The menu's Changes, in order. Commit is the Branch view's commit picker's; another worktree has Git's two. */
const MENU: ViewItem["scope"][] = ["session", "uncommitted", "branch"];
const AWAY_MENU: ViewItem["scope"][] = ["uncommitted", "branch"];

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

/** A recorded turn as git's answer lists it, oldest first. */
export type RecordedTurn = { id: number; prompt: string; startedAt: number; endedAt?: number };

/** "Uncommitted", …, or "Turn 2": a turn by its place in the session (oldest first, as the list comes). */
export function viewLabel(scope: ReviewScope, turnId?: number, turns?: readonly RecordedTurn[]): string {
    if (scope !== "turn") return VIEWS[scope].label;
    const i = turns?.findIndex((t) => t.id === turnId) ?? -1;
    return i < 0 ? "Turn" : `Turn ${i + 1}`;
}

export interface ViewItem {
    scope: Exclude<ReviewScope, "turn">;
    label: string;
    /** A second line when there's something to say: Branch's base ("vs main"), or why it can't be picked. */
    desc?: string;
    on: boolean;
    /** Why it can't be picked here. */
    disabled?: string;
}

export interface TurnItem {
    id: number;
    label: string;
    prompt: string;
    startedAt: number;
    on: boolean;
    disabled?: string;
}

/**
 * The view menu's Changes and Recorded turns. Another worktree has Git's views only (turns and This
 * session are the session's own folder's); outside a Git repository This session, Cavvy's record of
 * its edits, is all there is. This session is offered once the server has said whether it has
 * something to show (`session`: GitChangesInfo.sessionShown; an older server never does). The turn
 * under way (the last, not ended, while the session works) shows its changes once it ends.
 */
export function viewMenu(o: { place: ReviewPlace; turnId?: number; repo: boolean; reason?: string; turns?: readonly RecordedTurn[]; busy: boolean; branch?: string; base?: string; session?: boolean }): { views: ViewItem[]; turns: TurnItem[] } {
    const away = o.place.worktree !== undefined;
    if (!o.repo && !away) return { views: [{ scope: "cavvy", label: VIEWS.cavvy.label, on: true }], turns: [] };
    const shown = away ? o.place.scope : shownFor(o.place.scope, o.session);
    const rows = away ? AWAY_MENU : MENU.filter((s) => s !== "session" || o.session !== undefined);
    const views = rows.map((scope): ViewItem => {
        const disabled = scope === "session" && !o.session ? "Nothing recorded yet" : undefined;
        const desc = disabled ?? (scope === "branch" && o.base ? `vs ${o.base}` : undefined);
        return { scope, label: VIEWS[scope].label, ...(desc ? { desc } : {}), on: shown === scope, ...(disabled ? { disabled } : {}) };
    });
    const list = !o.repo || away ? [] : (o.turns ?? []);
    const turns = list
        .map((t, i): TurnItem => {
            const running = o.busy && i === list.length - 1 && t.endedAt === undefined;
            return { id: t.id, label: `Turn ${i + 1}`, prompt: t.prompt, startedAt: t.startedAt, on: shown === "turn" && o.turnId === t.id, ...(running ? { disabled: "Still running" } : {}) };
        })
        .reverse();
    return { views, turns };
}

/**
 * The rows DiffView draws for a file: its lines, and a header for each hunk after the file's top. Hunks still
 * to come (a deferred file) are guessed from its counts, with a hunk's worth of context, or as a screenful
 * when the list didn't count them: files waiting for theirs aren't all drawn (and fetched) at once.
 */
export const DEFERRED_ROWS = 24;
export function stackRows(f: { hunks: Pick<DiffHunk, "oldStart" | "lines">[]; added?: number; removed?: number; deferred?: boolean }): number {
    if (!f.hunks.length) return f.added || f.removed ? (f.added ?? 0) + (f.removed ?? 0) + 6 : f.deferred ? DEFERRED_ROWS : 0;
    return f.hunks.reduce((n, h, i) => n + h.lines.length + (i > 0 || h.oldStart > 1 ? 1 : 0), 0);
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
