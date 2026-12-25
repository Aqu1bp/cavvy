// A file's patch as GitHub's API gives it (hunks only, no file header), as the diff the app draws.
import type { DiffHunk, DiffLine } from "../server/protocol";

/** Lines of one file sent to a window; the rest is said to be too long. */
export const MAX_PATCH_LINES = 6000;

export function parsePatch(patch: string, max = MAX_PATCH_LINES): { hunks: DiffHunk[]; truncated: boolean } {
    const hunks: DiffHunk[] = [];
    let hunk: DiffHunk | undefined;
    let a = 0;
    let b = 0;
    let n = 0;
    for (const raw of patch.split("\n")) {
        const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
        if (head) {
            a = Number(head[1]);
            b = Number(head[3]);
            hunk = { oldStart: a, oldLines: Number(head[2] ?? 1), newStart: b, newLines: Number(head[4] ?? 1), lines: [] };
            hunks.push(hunk);
            continue;
        }
        // "\ No newline at end of file" says something of the line above, not a line of its own.
        if (!hunk || raw.startsWith("\\")) continue;
        if (n >= max) return { hunks: hunks.filter((h) => h.lines.length), truncated: true };
        const kind = raw[0];
        const text = raw.slice(1).replace(/\r$/, "");
        let line: DiffLine;
        if (kind === "+") line = { t: "add", text, b: b++ };
        else if (kind === "-") line = { t: "del", text, a: a++ };
        // A context line of nothing can come without its space.
        else if (kind === " " || (raw === "" && a < hunk.oldStart + hunk.oldLines)) line = { t: "ctx", text, a: a++, b: b++ };
        else continue;
        hunk.lines.push(line);
        n++;
    }
    return { hunks, truncated: false };
}
