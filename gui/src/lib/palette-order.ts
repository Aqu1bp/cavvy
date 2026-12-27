// The command palette's results, as the mockup groups them: sessions, then
// messages, then actions, each group under one heading.

/**
 * Entries grouped by section: the sections named in `order` first, in that
 * order, then any others in the order they first appear. Within a section the
 * entries keep their order (best match first), so each heading shows once.
 */
export function groupSections<T extends { section: string }>(entries: readonly T[], order: readonly string[]): T[] {
    const rank = (section: string) => {
        const i = order.indexOf(section);
        return i >= 0 ? i : order.length;
    };
    const seen = new Map<string, number>();
    for (const e of entries) if (!seen.has(e.section)) seen.set(e.section, seen.size);
    // Array.prototype.sort is stable, so entries keep their order inside a section.
    return [...entries].sort((a, b) => rank(a.section) - rank(b.section) || seen.get(a.section)! - seen.get(b.section)!);
}

/**
 * Where the selection goes when the list changes under it. A new query starts
 * at the top; otherwise it stays on the same entry (message hits arrive late and
 * land above the actions), or as near its old place as the list allows.
 */
export function keepSelection(prev: readonly { id: string }[] | undefined, next: readonly { id: string }[], at: number, newQuery: boolean): number {
    if (newQuery || !prev) return 0;
    const id = prev[at]?.id;
    const same = id === undefined ? -1 : next.findIndex((e) => e.id === id);
    return same >= 0 ? same : Math.min(at, Math.max(0, next.length - 1));
}

/** Message hits shown before "Show more", when other results follow them (the mockup shows three). */
export const MESSAGES_FIRST = 3;

/**
 * How many message hits to show: all of them when nothing else matched or the
 * user asked for all; otherwise the first few, so they don't push the actions
 * below them out of sight. One left over is shown rather than hidden behind a row.
 */
export function messagesShown(total: number, others: number, showAll: boolean, first = MESSAGES_FIRST): number {
    if (showAll || others === 0 || total <= first + 1) return total;
    return first;
}

/** How well `text` matches the query: a substring scores by how early (more at a word's start), letters in order score less. 0: no match. */
export function score(q: string, text: string): number {
    if (!q) return 1;
    const t = text.toLowerCase();
    const qq = q.toLowerCase();
    const i = t.indexOf(qq);
    if (i >= 0) return Math.max(1, 100 - i + (i === 0 || t[i - 1] === " " ? 20 : 0));
    let j = 0;
    let gaps = 0;
    for (let k = 0; k < t.length && j < qq.length; k++) {
        if (t[k] === qq[j]) j++;
        else if (j) gaps++;
    }
    return j === qq.length ? Math.max(1, 50 - gaps) : 0;
}

/**
 * An entry's match: its label, then its keywords, then what's beside it (the
 * second line, the quiet end text and its shortcut, so "⌘ N" finds New session).
 */
export function entryScore(q: string, e: { label: string; keywords?: string; desc?: string; end?: string; kbd?: string }): number {
    return Math.max(score(q, e.label), score(q, e.keywords ?? "") * 0.6, score(q, [e.desc, e.end, e.kbd].filter(Boolean).join(" ")) * 0.4);
}

type NamedSession = { title: string; projectName: string; machine?: string };

/** Normalize once per list, then look up each keystroke without reading the
 * store again. Only keep as many rows per tier as could make the cutoff. */
export function sessionIndex<T extends NamedSession>(sessions: readonly T[], nameOn?: (key: string | undefined) => string | undefined) {
    const rows = sessions.map((session) => {
        const { title, projectName, machine } = session;
        const name = nameOn?.(machine);
        const keys = [projectName, machine, name !== machine && name].filter(Boolean).join(" ").toLowerCase();
        return { session, title: title.toLowerCase(), keys };
    });
    return (query: string, limit: number) => {
        const q = query.toLowerCase();
        // Scores place sessions among actions before the palette's combined cutoff.
        const tiers = [130, 120, 100, 80, 72, 50, 30].map((score) => ({ score, matches: [] as T[] }));
        const word = " " + q;
        function tier(title: string, keys: string) {
            if (title === q) return 0;
            if (title.startsWith(q)) return 1;
            if (title.includes(word)) return 2;
            if (title.includes(q)) return 3;
            if (keys.includes(q)) return 4;
            if (score(q, title)) return 5;
            return score(q, title + " " + keys) ? 6 : -1;
        }
        for (const { session, title, keys } of rows) {
            const bucket = tiers[tier(title, keys)];
            if (bucket && bucket.matches.length < limit) bucket.matches.push(session);
            if (tiers[0]!.matches.length === limit) break;
        }
        const found: { session: T; score: number }[] = [];
        for (const { matches, score } of tiers) {
            for (const session of matches) {
                found.push({ session, score });
                if (found.length === limit) return found;
            }
        }
        return found;
    };
}
