// Stacked pull requests: one whose base is another open one's branch sits on it. GitHub keeps no record of it, so it's
// read from the branches' names. A fork's branch can have any name, so only the repository's own count.

export interface Stackable {
    number: number;
    head: string;
    base: string;
    fork?: true;
}

/** Each pull request by the branch it's on; the newest, when two share one. */
function byHead<T extends Stackable>(all: readonly T[]): Map<string, T> {
    const m = new Map<string, T>();
    for (const p of all) if (!p.fork && (m.get(p.head)?.number ?? 0) < p.number) m.set(p.head, p);
    return m;
}

/** The one `p` sits on, if any. */
const under = <T extends Stackable>(heads: Map<string, T>, p: T): T | undefined => {
    const q = heads.get(p.base);
    return q && q.number !== p.number ? q : undefined;
};

/**
 * The stack `number` is in, bottom (merged first) to top: what it sits on, itself, and everything on top of it, each
 * with how far up it is. Empty when it stands alone.
 */
export function stackOf<T extends Stackable>(all: readonly T[], number: number): (T & { depth: number })[] {
    const heads = byHead(all);
    const me = all.find((p) => p.number === number);
    if (!me) return [];
    const seen = new Set([me.number]);
    const down: T[] = [];
    for (let p = under(heads, me); p && !seen.has(p.number); p = under(heads, p)) {
        seen.add(p.number);
        down.unshift(p);
    }
    const out = [...down, me].map((p, depth) => ({ ...p, depth }));
    // Depth first, so a branch of the stack stays together.
    const climb = (p: T, depth: number) => {
        // Nothing sits on a fork's branch here.
        if (heads.get(p.head) !== p) return;
        for (const q of all.filter((x) => x.base === p.head && !seen.has(x.number)).sort((x, y) => x.number - y.number)) {
            seen.add(q.number);
            out.push({ ...q, depth });
            climb(q, depth + 1);
        }
    };
    climb(me, out.length);
    return out.length > 1 ? out : [];
}
