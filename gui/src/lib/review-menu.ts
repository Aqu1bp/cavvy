// The diff reader's view menu (components/ReviewPane): what it offers and calls each view. Apart from
// review-stack.ts, which the app loads at once: this comes with the reader.

import type { FileDiff, GitFileDiff } from "@shared/protocol";
import type { ReviewScope } from "../state/changes";
import { shownFor } from "./review-stack";
import type { ReviewPlace } from "./worktree-work";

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

/** The menu's Changes, in order. Commit is the Branch view's commit picker's. */
const MENU: ViewItem["scope"][] = ["session", "uncommitted", "branch"];

/** A recorded turn as git's answer lists it, oldest first. `n`: its number, where the list isn't all of them (another worktree's). */
export type RecordedTurn = { id: number; prompt: string; startedAt: number; endedAt?: number; n?: number };

/** "Uncommitted", …, or "Turn 2": a turn by its place in the session (oldest first, as the list comes). */
export function viewLabel(scope: ReviewScope, turnId?: number, turns?: readonly RecordedTurn[]): string {
    if (scope !== "turn") return VIEWS[scope].label;
    const i = turns?.findIndex((t) => t.id === turnId) ?? -1;
    return i < 0 ? "Turn" : `Turn ${turns![i]!.n ?? i + 1}`;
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
 * The view menu's Changes and Recorded turns. Another worktree's turns are those that changed files there (none
 * from an older server); outside a Git repository This session, Cavvy's record of its edits, is all there is. This
 * session is offered once the server has said whether it has something to show (`session`:
 * GitChangesInfo.sessionShown; an older server never does), and in another worktree only where the
 * session's latest changes are (SessionState.workedIn). The turn under way (the last, not ended, while
 * the session works) shows its changes once it ends.
 */
export function viewMenu(o: { place: ReviewPlace; turnId?: number; repo: boolean; reason?: string; turns?: readonly RecordedTurn[]; busy: boolean; branch?: string; base?: string; session?: boolean }): { views: ViewItem[]; turns: TurnItem[] } {
    const away = o.place.worktree !== undefined;
    if (!o.repo && !away) return { views: [{ scope: "cavvy", label: VIEWS.cavvy.label, on: true }], turns: [] };
    const shown = away ? o.place.scope : shownFor(o.place.scope, o.session);
    const rows = MENU.filter((s) => s !== "session" || o.session !== undefined);
    const views = rows.map((scope): ViewItem => {
        const disabled = scope === "session" && !o.session ? "Nothing recorded yet" : undefined;
        const desc = disabled ?? (scope === "branch" && o.base ? `vs ${o.base}` : undefined);
        return { scope, label: VIEWS[scope].label, ...(desc ? { desc } : {}), on: shown === scope, ...(disabled ? { disabled } : {}) };
    });
    // Another worktree's are numbered (`n`): not the session's own list, still held while that worktree's answer loads.
    const list = (o.repo ? (o.turns ?? []) : []).filter((t) => !away || t.n !== undefined);
    const turns = list
        .map((t, i): TurnItem => {
            const running = o.busy && i === list.length - 1 && t.endedAt === undefined;
            return { id: t.id, label: `Turn ${t.n ?? i + 1}`, prompt: t.prompt, startedAt: t.startedAt, on: shown === "turn" && o.turnId === t.id, ...(running ? { disabled: "Still running" } : {}) };
        })
        .reverse();
    return { views, turns };
}

export type ReviewFile = FileDiff & Partial<Pick<GitFileDiff, "change" | "from" | "kind" | "deferred" | "filter" | "pathToken" | "lines" | "at" | "since" | "pieces" | "between">>;

export const changeOf = (f: ReviewFile): GitFileDiff["change"] => f.change ?? f.status;

/** What the file is, beside its name, when there is more to say: "Symbolic link", "Renamed from …". */
export function fileTag(f: ReviewFile): string | undefined {
    // Its turns' changes drawn apart, each under its turn: why.
    if (f.between) return "Changed between turns";
    if (f.kind === "link") return "Symbolic link";
    // Its diff, when there is one, is of what git stores (an LFS pointer, say), not the file on disk.
    if (f.filter) return `Filter: ${f.filter}`;
    if (f.kind === "submodule") return "Submodule";
    if (f.kind === "repo") return "Repository";
    if (f.kind === "folder") return "Folder";
    return changeOf(f) === "renamed" && f.from ? `Renamed from ${f.from}` : undefined;
}

/** A view's second line when Cavvy has nothing more particular to say (its base, why it can't be picked): the views the menu lists. */
export const BLURB: Partial<Record<ViewItem["scope"], string>> = {
    session: "What its turns wrote",
    uncommitted: "The working tree against the last commit",
    branch: "Everything since the branch left its base",
    cavvy: "What Cavvy's edit tools changed",
};

/** What happened to a file, in a word: the files menu's note, and the header's name for a screen reader (no letter tiles: owner). */
const KIND: Record<GitFileDiff["change"], string> = {
    modified: "Modified",
    added: "Added",
    untracked: "New",
    deleted: "Deleted",
    renamed: "Renamed",
    typechange: "Type changed",
};
export const kindOf = (f: ReviewFile) => KIND[changeOf(f)] ?? KIND.modified;
