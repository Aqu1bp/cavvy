// Line diff (Myers O(ND)) and unified hunk construction.

export type DiffOp = { type: "equal" | "add" | "del"; line: string; oldNo?: number; newNo?: number };

/**
 * `ignoreWhitespace`: lines that differ only in whitespace are equal (as `git diff -w`); an equal line is the new
 * side's text, so what's shown is what's there now.
 * `anchored`: a line each text has exactly once is never taken out and put back (see `anchored`): the script isn't
 * always the shortest then. For telling whose line is whose, where the shortest script through a rewritten stretch can
 * pair other lines across such a line.
 */
export function diffLines(a: string, b: string, o: { ignoreWhitespace?: boolean; anchored?: boolean } = {}): DiffOp[] {
    const A = splitLines(a);
    const B = splitLines(b);
    const ka = o.ignoreWhitespace ? A.map(noSpace) : A;
    const kb = o.ignoreWhitespace ? B.map(noSpace) : B;
    // Trim common prefix/suffix: cheap and makes the O(ND) part small.
    let start = 0;
    while (start < A.length && start < B.length && ka[start] === kb[start]) start++;
    let endA = A.length;
    let endB = B.length;
    while (endA > start && endB > start && ka[endA - 1] === kb[endB - 1]) {
        endA--;
        endB--;
    }
    const ops: DiffOp[] = [];
    for (let i = 0; i < start; i++) ops.push({ type: "equal", line: B[i]!, oldNo: i + 1, newNo: i + 1 });
    const midA = ka.slice(start, endA), midB = kb.slice(start, endB);
    let mid = myers(midA, midB);
    if (o.anchored && midA.length && midB.length) {
        // Not where holding those lines costs much more than the shortest script: then the line one text has once
        // isn't the line the other has once (a closing brace at the top of one and at the end of the other).
        const edits = (ops: ("=" | "-" | "+")[]) => ops.reduce((n, op) => n + (op === "=" ? 0 : 1), 0);
        const held = anchored(midA, midB);
        if (held && edits(held) <= Math.floor(edits(mid) * ANCHORED_SLACK)) mid = held;
    }
    let oi = start;
    let ni = start;
    for (const op of mid) {
        if (op === "=") ops.push({ type: "equal", line: B[ni]!, oldNo: ++oi, newNo: ++ni });
        else if (op === "-") ops.push({ type: "del", line: A[oi]!, oldNo: ++oi });
        else ops.push({ type: "add", line: B[ni]!, newNo: ++ni });
    }
    for (let i = endA, j = endB; i < A.length; i++, j++) ops.push({ type: "equal", line: B[j]!, oldNo: i + 1, newNo: j + 1 });
    return ops;
}

const noSpace = (line: string) => line.replace(/\s+/g, "");

/** How much longer than the shortest script one that holds the lines both texts have once may be (diffLines' `anchored`). */
const ANCHORED_SLACK = 1.2;

function splitLines(s: string): string[] {
    if (s === "") return [];
    const lines = s.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines;
}

/**
 * How far apart two stretches of lines may be for the shortest edit script to be worked out (its trace grows with the
 * square of this). Past it they're split at lines both have once (`anchored`), and each part is compared on its own;
 * with no such line, all of one is removed and all of the other added. A comparison with more changes than this isn't
 * the shortest.
 */
export const DIFF_DISTANCE_CAP = 3000;

/**
 * `a` and `b` split at the lines each has exactly once that come in the same order in both (as `git diff --patience`
 * does): those are kept, and what lies between two of them is compared on its own. Undefined with no such line.
 */
function anchored(a: string[], b: string[]): ("=" | "-" | "+")[] | undefined {
    const seen = new Map<string, { inA: number; inB: number; ia: number; ib: number }>();
    for (let i = 0; i < a.length; i++) {
        const s = seen.get(a[i]!);
        if (s) s.inA++;
        else seen.set(a[i]!, { inA: 1, inB: 0, ia: i, ib: -1 });
    }
    for (let j = 0; j < b.length; j++) {
        const s = seen.get(b[j]!);
        if (!s) continue;
        s.inB++;
        s.ib = j;
    }
    // In a's order; of those, the longest run that is in b's order too.
    const once = [...seen.values()].filter((s) => s.inA === 1 && s.inB === 1);
    if (!once.length) return undefined;
    const tails: number[] = [];
    const before = new Int32Array(once.length).fill(-1);
    for (let i = 0; i < once.length; i++) {
        let lo = 0, hi = tails.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (once[tails[mid]!]!.ib < once[i]!.ib) lo = mid + 1;
            else hi = mid;
        }
        if (lo > 0) before[i] = tails[lo - 1]!;
        tails[lo] = i;
    }
    const kept: { ia: number; ib: number }[] = [];
    for (let i = tails[tails.length - 1]!; i >= 0; i = before[i]!) kept.push(once[i]!);
    kept.reverse();
    const ops: ("=" | "-" | "+")[] = [];
    let pa = 0, pb = 0;
    for (const at of [...kept, { ia: a.length, ib: b.length }]) {
        if (at.ia > pa || at.ib > pb) for (const op of myers(a.slice(pa, at.ia), b.slice(pb, at.ib))) ops.push(op);
        if (at.ia < a.length) ops.push("=");
        pa = at.ia + 1;
        pb = at.ib + 1;
    }
    return ops;
}

function myers(a: string[], b: string[]): ("=" | "-" | "+")[] {
    const n = a.length;
    const m = b.length;
    if (n === 0) return Array(m).fill("+");
    if (m === 0) return Array(n).fill("-");
    const max = n + m;
    const D_CAP = DIFF_DISTANCE_CAP;
    const offset = max;
    const v = new Int32Array(2 * max + 2);
    // trace[d] holds v[-d..d] as it was before step d (only that window is read back).
    const trace: Int32Array[] = [];
    let found = false;
    for (let d = 0; d <= max && !found; d++) {
        if (d > D_CAP) return anchored(a, b) ?? [...Array(n).fill("-"), ...Array(m).fill("+")];
        trace.push(v.slice(offset - d, offset + d + 1));
        for (let k = -d; k <= d; k += 2) {
            let x: number;
            if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!;
            else x = v[offset + k - 1]! + 1;
            let y = x - k;
            while (x < n && y < m && a[x] === b[y]) {
                x++;
                y++;
            }
            v[offset + k] = x;
            if (x >= n && y >= m) {
                found = true;
                break;
            }
        }
    }
    // Backtrack.
    const ops: ("=" | "-" | "+")[] = [];
    let x = n;
    let y = m;
    for (let d = trace.length - 1; d >= 0; d--) {
        const vd = trace[d]!;
        const at = (kk: number) => vd[kk + d] ?? 0;
        const k = x - y;
        let prevK: number;
        if (k === -d || (k !== d && at(k - 1) < at(k + 1))) prevK = k + 1;
        else prevK = k - 1;
        const prevX = at(prevK);
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
            ops.push("=");
            x--;
            y--;
        }
        if (d > 0) {
            if (x === prevX) ops.push("+");
            else ops.push("-");
        }
        x = prevX;
        y = prevY;
    }
    return ops.reverse();
}

export interface Hunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    ops: DiffOp[];
}

export function hunks(ops: DiffOp[], context = 3): Hunk[] {
    const out: Hunk[] = [];
    const changed = ops.map((o) => o.type !== "equal");
    let i = 0;
    while (i < ops.length) {
        if (!changed[i]) {
            i++;
            continue;
        }
        let start = Math.max(0, i - context);
        let end = i;
        // Extend while changes are within 2*context of each other.
        while (end < ops.length) {
            if (changed[end]) {
                end++;
                continue;
            }
            let next = end;
            while (next < ops.length && !changed[next]) next++;
            if (next < ops.length && next - end <= context * 2) end = next;
            else break;
        }
        const stop = Math.min(ops.length, end + context);
        const slice = ops.slice(start, stop);
        const oldLines = slice.filter((o) => o.type !== "add").length;
        const newLines = slice.filter((o) => o.type !== "del").length;
        // An empty range is numbered by the line before it (0 at the top), as in `diff -u`.
        const before = (key: "oldNo" | "newNo") => {
            for (let k = start - 1; k >= 0; k--) if (ops[k]![key] !== undefined) return ops[k]![key]!;
            return 0;
        };
        out.push({
            oldStart: oldLines ? slice.find((o) => o.oldNo !== undefined)!.oldNo! : before("oldNo"),
            oldLines,
            newStart: newLines ? slice.find((o) => o.newNo !== undefined)!.newNo! : before("newNo"),
            newLines,
            ops: slice,
        });
        i = stop;
        start = stop;
    }
    return out;
}

export function diffStats(ops: DiffOp[]): { added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const o of ops) {
        if (o.type === "add") added++;
        else if (o.type === "del") removed++;
    }
    return { added, removed };
}

export function unifiedDiff(path: string, a: string, b: string, context = 3): string {
    const hs = hunks(diffLines(a, b), context);
    if (!hs.length) return "";
    const lines = [`--- a/${path}`, `+++ b/${path}`];
    for (const h of hs) {
        lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
        for (const o of h.ops) lines.push((o.type === "add" ? "+" : o.type === "del" ? "-" : " ") + o.line);
    }
    return lines.join("\n");
}
