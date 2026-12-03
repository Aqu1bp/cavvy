// The desktop diff reader's choices, for the phone's Changes (app/changes.tsx) and diff reader (app/diff.tsx): which
// view opens, which the menu offers and what they're called, a file's pieces and marks. The same as
// gui/src/lib/review-stack.ts and review-menu.ts, written out here only because those import a type from
// gui/src/state/changes.ts, which the phone can't typecheck (it brings in the desktop's app). Once `ReviewScope` lives
// in gui/src/lib, import them instead. test/mobile-review.test.ts checks these against them.

import type { DiffHunk, GitFileDiff, GitScope } from "@shared/protocol";

export type ReviewScope = GitScope | "cavvy";

/** review-stack.ts sessionShownBy: whether This session has something to show, from an own-folder answer. */
export function sessionShownBy(answer: { sessionShown?: boolean; error?: string; worktree?: string } | undefined): boolean | undefined {
    return answer && answer.worktree === undefined && !answer.error && typeof answer.sessionShown === "boolean" ? answer.sessionShown : undefined;
}

/** review-stack.ts refusesScope: an older server refusing the "session" scope. */
export function refusesScope(e: unknown): boolean {
    const code = (e as { code?: string } | undefined)?.code;
    const msg = (e as Error | undefined)?.message ?? "";
    return code === "invalid" && /unknown changes scope/i.test(msg);
}

/** review-stack.ts shownFor: This session, until it has something to show, is Uncommitted. */
export const shownFor = (scope: ReviewScope, shown: boolean | undefined): ReviewScope => (scope === "session" && !shown ? "uncommitted" : scope);

/** review-stack.ts SINCE: a file's mark, the folder no longer has it as the session left it. */
export const SINCE: Record<NonNullable<GitFileDiff["since"]>, string> = { changed: "Changed since", gone: "Not in folder" };

/** review-stack.ts pieceDiffs: a file's pieces as diffs of their own, each under its label. */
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

/** review-menu.ts VIEWS. */
export const VIEWS: Record<Exclude<ReviewScope, "turn">, { label: string }> = {
    session: { label: "This session" },
    uncommitted: { label: "Uncommitted" },
    branch: { label: "Branch" },
    commit: { label: "Commit" },
    "last-turn": { label: "Last turn" },
    cavvy: { label: "This session" },
};

const MENU: Exclude<ReviewScope, "turn">[] = ["session", "uncommitted", "branch"];

export type RecordedTurn = { id: number; prompt: string; startedAt: number; endedAt?: number; n?: number };

/** review-menu.ts viewLabel: "Uncommitted", …, or "Turn 2". */
export function viewLabel(scope: ReviewScope, turnId?: number, turns?: readonly RecordedTurn[]): string {
    if (scope !== "turn") return VIEWS[scope].label;
    const i = turns?.findIndex((t) => t.id === turnId) ?? -1;
    return i < 0 ? "Turn" : `Turn ${turns![i]!.n ?? i + 1}`;
}

export interface ViewItem {
    scope: Exclude<ReviewScope, "turn">;
    label: string;
    desc?: string;
    on: boolean;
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

/** review-menu.ts viewMenu: the views offered, and the recorded turns (newest first). */
export function viewMenu(o: { place: { worktree?: string; scope: ReviewScope }; turnId?: number; repo: boolean; reason?: string; turns?: readonly RecordedTurn[]; busy: boolean; branch?: string; base?: string; session?: boolean }): { views: ViewItem[]; turns: TurnItem[] } {
    const away = o.place.worktree !== undefined;
    if (!o.repo && !away) return { views: [{ scope: "cavvy", label: VIEWS.cavvy.label, on: true }], turns: [] };
    const shown = away ? o.place.scope : shownFor(o.place.scope, o.session);
    const rows = MENU.filter((s) => s !== "session" || o.session !== undefined);
    const views = rows.map((scope): ViewItem => {
        const disabled = scope === "session" && !o.session ? "Nothing recorded yet" : undefined;
        const desc = disabled ?? (scope === "branch" && o.base ? `vs ${o.base}` : undefined);
        return { scope, label: VIEWS[scope].label, ...(desc ? { desc } : {}), on: shown === scope, ...(disabled ? { disabled } : {}) };
    });
    const list = (o.repo ? (o.turns ?? []) : []).filter((t) => !away || t.n !== undefined);
    const turns = list
        .map((t, i): TurnItem => {
            const running = o.busy && i === list.length - 1 && t.endedAt === undefined;
            return { id: t.id, label: `Turn ${t.n ?? i + 1}`, prompt: t.prompt, startedAt: t.startedAt, on: shown === "turn" && o.turnId === t.id, ...(running ? { disabled: "Still running" } : {}) };
        })
        .reverse();
    return { views, turns };
}

/** working-in.ts: where the session works (its latest changes' worktree, else the agent's) and the view counted there. */
export { whereWorks, workView } from "../../../gui/src/lib/working-in";
