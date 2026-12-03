// What a finished turn's edit tools changed, counted for the line at its end (TurnChanges.tsx).

import type { Block } from "@shared/protocol";

/** What the turn's edit tools changed in `cwd`, by file (the desktop's turnChanges). */
export function edited(blocks: Block[], cwd?: string): { files: number; added: number; removed: number; names: string[] } {
    const paths = new Set<string>();
    let added = 0;
    let removed = 0;
    for (const b of blocks) {
        if (b.t !== "tool" || b.status !== "ok" || !b.diff) continue;
        if (cwd && b.diff.path.startsWith("/") && !b.diff.path.startsWith(cwd.endsWith("/") ? cwd : cwd + "/")) continue;
        paths.add(b.diff.path);
        added += b.diff.added;
        removed += b.diff.removed;
    }
    return { files: paths.size, added, removed, names: [...paths].map((p) => p.slice(p.lastIndexOf("/") + 1)) };
}
