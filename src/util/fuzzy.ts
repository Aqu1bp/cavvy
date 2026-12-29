/** Where a word starts in a path (/[\s/:._-]/), by character code below 128. */
const BOUNDARY = (() => {
    const t = new Uint8Array(128);
    for (let c = 0; c < 128; c++) t[c] = /[\s/:._-]/.test(String.fromCharCode(c)) ? 1 : 0;
    return t;
})();
/** Whitespace above 127 /\s/ counts too: a word starts after it. */
export const isBoundary = (c: number) => (c < 128 ? BOUNDARY[c] === 1 : /\s/.test(String.fromCharCode(c)));

/** Rank a substring first, then letters in order. Both inputs are already
 * lower-cased. The file index scores a range without allocating a slice. */
export function scoreIn(q: string, t: string, from: number, end: number): number {
    if (!q) return 1;
    const len = end - from;
    const at = t.indexOf(q, from);
    if (at >= 0 && at + q.length <= end) {
        const idx = at - from;
        return 1000 - idx - len * 0.01 + (idx === 0 || isBoundary(t.charCodeAt(at - 1)) ? 200 : 0);
    }
    return inOrder(q, t, from, end);
}

function inOrder(q: string, t: string, from: number, end: number) {
    let ti = from;
    let score = 0;
    let last = -2;
    for (const c of q) {
        const found = t.indexOf(c, ti);
        if (found < 0 || found >= end) return -1;
        score += found - from === last + 1 ? 5 : 1;
        last = found - from;
        ti = found + 1;
    }
    return score;
}

/** Terminal lists use the score to sort. */
export function fuzzyScore(query: string, text: string): number {
    if (!query) return 1;
    const t = text.toLowerCase();
    return scoreIn(query.toLowerCase(), t, 0, t.length);
}

/** For a list kept in its original order. Fold the query once and reuse the
 * list's folded text. A long label is still a match even if it ranks low. */
export function fuzzyMatch(q: string, t: string): boolean {
    return t.includes(q) || inOrder(q, t, 0, t.length) >= 0;
}
