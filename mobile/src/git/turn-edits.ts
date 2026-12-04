// What a finished turn's edit tools changed, counted for the line at its end (TurnChanges.tsx).

import type { Block } from "@shared/protocol";

/** The edits that count: ones that went through, inside `cwd`. */
function inside(blocks: Block[], cwd?: string) {
    const out: { path: string; added: number; removed: number }[] = [];
    for (const b of blocks) {
        if (b.t !== "tool" || b.status !== "ok" || !b.diff) continue;
        if (cwd && b.diff.path.startsWith("/") && !b.diff.path.startsWith(cwd.endsWith("/") ? cwd : cwd + "/")) continue;
        out.push(b.diff);
    }
    return out;
}

/** What the turn's edit tools changed in `cwd`, by file (the desktop's turnChanges). */
export function edited(blocks: Block[], cwd?: string): { files: number; added: number; removed: number } {
    const paths = new Set<string>();
    let added = 0;
    let removed = 0;
    for (const d of inside(blocks, cwd)) {
        paths.add(d.path);
        added += d.added;
        removed += d.removed;
    }
    return { files: paths.size, added, removed };
}

/** The names of the files those edits changed, each once, in the order they were first changed. */
export function editedNames(blocks: Block[], cwd?: string): string[] {
    const paths = new Set(inside(blocks, cwd).map((d) => d.path));
    return [...paths].map((p) => p.slice(p.lastIndexOf("/") + 1));
}
