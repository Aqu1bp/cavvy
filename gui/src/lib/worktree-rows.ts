// The worktrees Home's Branch menu lists (HomeMenus.tsx): a line each, by what tells them apart.

import type { SessionSummary, WorktreeInfo } from "@shared/protocol";
import { normalPath, worktreeOf } from "../../../src/git/worktree-agents";
import { basename, tildify } from "@words/format";

export interface WorktreeRow {
    w: WorktreeInfo;
    /** Its branch; with none, its folder's name. */
    name: string;
    /** Where it is, when that isn't where Cavvy keeps them (worktreeRows: and another has its name). */
    where?: string;
    /** The main checkout, or what's wrong with it (`problem`). */
    note?: string;
    problem?: true;
    /** It can't be opened. */
    gone?: true;
    title: string;
}

export const worktreeName = (w: Pick<WorktreeInfo, "branch" | "path">) => w.branch || basename(w.path);

export function worktreeRow(w: WorktreeInfo, home?: string): WorktreeRow {
    const gone = !w.exists || w.prunable !== undefined;
    const wrong = !w.exists ? "Folder missing" : gone ? "Unavailable" : w.locked !== undefined ? "Locked" : undefined;
    const why = (w.exists && w.prunable) || w.locked;
    const folder = basename(w.path);
    const name = worktreeName(w);
    const where = wrong || w.main || w.managed || name.split("/").at(-1) === folder && w.branch ? undefined : tildify(w.branch ? w.path : w.path.slice(0, -folder.length - 1), home);
    return {
        w, name,
        ...(where ? { where } : {}),
        ...(wrong ? { note: wrong, problem: true as const } : w.main ? { note: "Main checkout" } : {}),
        ...(gone ? { gone: true as const } : {}),
        title: [tildify(w.path, home), !w.branch && `No branch · ${w.head?.slice(0, 7) ?? "HEAD"}`, wrong && why && `${wrong}: ${why}`].filter(Boolean).join("\n"),
    };
}

/**
 * The main checkout, the folder Home is in, then those a session worked in last; the rest as git lists them, the ones
 * with a branch first. What can't be opened is last.
 */
export function worktreeRows(list: readonly WorktreeInfo[], sessions: readonly Pick<SessionSummary, "cwd" | "updatedAt">[], home?: string): WorktreeRow[] {
    const used = new Map<string, number>();
    // One in a folder inside a worktree worked in that worktree.
    const byNormal = new Map(list.map((w) => [normalPath(w.path, home) ?? w.path, w.path]));
    const normals = [...byNormal.keys()];
    for (const s of sessions) {
        const w = byNormal.get(worktreeOf(normalPath(s.cwd, home) ?? s.cwd, normals) ?? "");
        if (w) used.set(w, Math.max(used.get(w) ?? 0, s.updatedAt));
    }
    const rank = (r: WorktreeRow) => (r.w.main ? 0 : r.gone ? 5 : r.w.current ? 1 : used.has(r.w.path) ? 2 : r.w.branch ? 3 : 4);
    const rows = list.map((w) => worktreeRow(w, home));
    const names = new Map<string, number>();
    for (const r of rows) names.set(r.name, (names.get(r.name) ?? 0) + 1);
    for (const r of rows) if (names.get(r.name) === 1) delete r.where;
    return rows.sort((a, b) => rank(a) - rank(b) || (used.get(b.w.path) ?? 0) - (used.get(a.w.path) ?? 0));
}

/** The rows with every word of `query` in their branch or path. */
export function findWorktrees(rows: readonly WorktreeRow[], query: string): readonly WorktreeRow[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? rows.filter((r) => words.every((q) => `${r.name} ${r.w.path}`.toLowerCase().includes(q))) : rows;
}
