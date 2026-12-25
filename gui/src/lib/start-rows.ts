// The branches Home's "Starts from" menu lists (HomeMenus.tsx): what a new chat's own worktree can start from.

import type { GitBranchList } from "@shared/protocol";
import { since } from "@words/format";

export interface StartRow {
    /** The branch's full name; none: what one starts from with nothing picked. */
    ref?: string;
    name: string;
    note?: string;
    /** The remote's branch at the same commit, which has no line of its own: found by its name too. */
    same?: string;
}

/** What one starts from with nothing picked: `is` its full name, when it's a branch. */
export interface UsualStart {
    name: string;
    note: string;
    is?: string;
}

/**
 * `usual` first, then the folder's branch, the repository's main one, and the rest, the last
 * committed to first. A remote's branch is there when it isn't where the local one tracking it is.
 */
export function startRows(list: GitBranchList | undefined, usual: UsualStart, now = Date.now()): StartRow[] {
    const first = { name: usual.name, note: usual.note };
    if (!list) return [first];
    /** By full name, a local branch's upstream where it's at the same commit. */
    const same = new Map<string, { same: string }>(list.local.flatMap((b) => (b.synced && b.upstream ? [[`refs/heads/${b.name}`, { same: b.upstream }] as const] : [])));
    const hidden = new Set([...same.values()].map((s) => s.same));
    // Where the remote doesn't say which is its main one: main or master.
    const main = list.main?.replace(/^origin\//, "") ?? ["main", "master"].find((n) => list.local.some((b) => b.name === n));
    const lines = [
        ...list.local.map((b) => ({ ref: `refs/heads/${b.name}`, b, rank: b.name === list.current ? 0 : b.name === main ? 1 : 3 })),
        ...list.remote.filter((b) => !hidden.has(b.name)).map((b) => ({ ref: `refs/remotes/${b.name}`, b, rank: b.name === `origin/${main}` ? 2 : 3 })),
    ].sort((x, y) => x.rank - y.rank || (y.b.at ?? 0) - (x.b.at ?? 0));
    return [{ ...first, ...same.get(usual.is ?? "") }, ...lines.filter((l) => l.ref !== usual.is).map(({ ref, b, rank }) => ({
        ref, name: b.name,
        ...(rank ? b.at && { note: since(b.at, now) } : { note: "Current branch" }),
        ...same.get(ref),
    }))];
}

/** The rows with every word of `query` in their name. */
export function findStart(rows: readonly StartRow[], query: string): readonly StartRow[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? rows.filter((r) => words.every((q) => `${r.name} ${r.same ?? ""}`.toLowerCase().includes(q))) : rows;
}
