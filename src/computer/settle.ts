// When a window is done with what an action started. Read again and again, it says what has changed since the model last
// saw it and how long it has been still, and whether something in it says there's more to come.

import type { OutlineNode } from "./outline";

/** Still for this long, a change is taken as over. */
const STILL_MS = 150;
/** With a page still on its way, what's there of it is given once it has been still for longer. */
const PART_MS = 800;
/** While the page before it is still there, changed by the action alone (a field filled in, a button greyed), for much longer. */
const OLD_PAGE_MS = 4000;
/** What never stops changing (a video's time, a reply being written) is given as it is after this. */
const RESTLESS_MS = 2000;
/** And something in it that has changed again and again is done with that once it hasn't for this long. */
const RESTLESS_FOR_MS = 400;
/** The longest wait for a page the browser says is on its way, and for a window that itself says it's working. */
const PAGE_MS = 10_000;
const BUSY_MS = 4000;
/** An action that can start something (a click, a key): a page can take a moment to show it did. */
export const STARTS_MS = 600;

/** What a read of the window had, as far as this goes. */
export interface Look {
    nodes: OutlineNode[];
    /** What the browser's Reload button says it does: Stop, while a page is on its way. Only of Chrome and those like it. */
    reload?: string;
    /** The page in it: another number once another has taken its place. */
    page?: number;
}

const same = (n: OutlineNode) => JSON.stringify([n.role, n.sub, n.label, n.value, n.length, n.disabled, n.selected, n.expanded, n.filled, n.depth]);

/** What says it's working: a spinner, a bar with no value yet, or a line that is only "Loading…" or the like. */
function working(n: OutlineNode): boolean {
    if (n.role === "AXBusyIndicator" || (n.role === "AXProgressIndicator" && !n.value)) return true;
    const text = (n.label || n.value || "").trim();
    return text.length < 40 && /^(loading|please wait|processing|one moment|just a moment|signing in|redirecting)\b[^?]*$/i.test(text);
}

const STOP = /\bstop\b/i;
/** What the Reload button says when nothing is loading, by app: learned, as it's in the user's language. And what else it says now, since when. */
const atRest = new Map<number, { says: string; other?: string; since: number }>();
const isLoading = (app: number, reload: string | undefined) => reload !== undefined && (STOP.test(reload) || (atRest.has(app) && reload !== atRest.get(app)!.says));

/** The first it's seen to say is taken for that, and after it what it says for longer than a page takes: that first can have been on the way. */
function learn(app: number, reload: string | undefined, now: number) {
    if (!reload || STOP.test(reload)) return;
    const known = atRest.get(app);
    if (!known) atRest.set(app, { says: reload, since: now });
    else if (known.says === reload) known.other = undefined;
    else if (known.other !== reload) Object.assign(known, { other: reload, since: now });
    else if (now - known.since >= 1.5 * PAGE_MS) atRest.set(app, { says: reload, since: now });
}

/**
 * What's in the window, but for a browser's own bar: that changes with every page, before the page does. Text goes by its
 * place and not its ref: one that's written anew (a clock's) is another element each time.
 */
function content(look: Look | undefined): Map<string, string> {
    const out = new Map<string, string>();
    let bar = Infinity;
    const above: { depth: number; ref: string; texts: number }[] = [{ depth: -1, ref: "", texts: 0 }];
    for (const n of look?.nodes ?? []) {
        while (above.at(-1)!.depth >= n.depth) above.pop();
        const up = above.at(-1)!;
        above.push({ depth: n.depth, ref: n.ref, texts: 0 });
        if (n.depth <= bar) bar = Infinity;
        if (look!.reload !== undefined && n.role === "AXToolbar" && bar === Infinity) bar = n.depth;
        if (bar === Infinity) out.set(n.role === "AXStaticText" ? `${up.ref} text ${up.texts++}` : n.ref, same(n));
    }
    return out;
}

const differing = (a: Map<string, string>, b: Map<string, string>) => [...new Set([...a.keys(), ...b.keys()])].filter((r) => a.get(r) !== b.get(r));

export class Settling {
    private readonly before: Map<string, string>;
    private readonly wasWorking: Set<string>;
    private readonly wasLoading: boolean;
    private last?: Map<string, string>;
    /** How often each thing in it has changed, and when it last did. */
    private readonly times = new Map<string, { n: number; at: number }>();
    private movedAt: number;
    private firstMoved?: number;
    /** When it last said there's more to come, and since when its window has been working. */
    private expectedAt: number;
    private busyFrom?: number;
    private busy = false;
    private loading = false;
    /** The page that was there when another set out, and whether that has taken its place. */
    private old?: number;
    private had?: number;
    private came = false;
    private loaded = false;
    /** Something in it isn't as the model last saw it. */
    changed = false;

    /**
     * `before`: what the model last saw. `at`: when what's waited for began. `pages`: which page on its way counts: one
     * that wasn't when the model last looked, any, or none.
     */
    constructor(
        private readonly app: number,
        before: Look | undefined,
        private readonly at: number,
        private readonly pages: "new" | "any" | "none" = "new",
    ) {
        this.before = content(before);
        this.had = before?.page;
        this.wasWorking = new Set(before?.nodes.filter(working).map((n) => n.ref));
        learn(app, before?.reload, at);
        this.wasLoading = isLoading(app, before?.reload);
        this.movedAt = this.expectedAt = at;
    }

    take(look: Look, now: number) {
        const next = content(look);
        learn(this.app, look.reload, now);
        // What changes at every read, as a clock does, would never be still.
        const moved = differing(this.last ?? this.before, next).filter((r) => {
            const n = (this.times.get(r)?.n ?? 0) + 1;
            this.times.set(r, { n, at: now });
            return n < 3;
        });
        if (moved.length) this.movedAt = now;
        if (moved.length) this.firstMoved ??= now;
        this.last = next;
        this.changed = differing(this.before, next).some((r) => !this.restless(r, now));
        this.busy = look.nodes.some((n) => !this.wasWorking.has(n.ref) && working(n));
        if (this.busy) this.busyFrom ??= now;
        const on = isLoading(this.app, look.reload);
        if (this.loading && !on) this.loaded = true;
        this.loading = on && this.pages !== "none" && !(this.pages === "new" && this.wasLoading);
        if (this.loading) {
            this.old ??= this.had;
            this.came ||= look.page !== undefined && look.page !== this.old;
        }
        this.had = look.page ?? this.had;
        // Something that goes on for longer than that isn't waited for.
        if ((this.loading && now - this.at < PAGE_MS) || this.waits(now)) this.expectedAt = now;
    }

    /** It says it's working, and hasn't for too long: counted from the first time, as one can come and go for ever. */
    private waits = (now: number) => this.busy && now - this.busyFrom! < BUSY_MS;
    /** Changing at every read, and still at it. */
    private restless(r: string, now: number): boolean {
        const t = this.times.get(r);
        return t !== undefined && t.n >= 3 && now - t.at < RESTLESS_FOR_MS;
    }

    /** Whether it can be given: it changed and is still, or hasn't changed in `none` ms and nothing says it will. */
    done(now: number, none: number): boolean {
        if (this.loading && now - this.at < PAGE_MS) return this.changed && now - this.movedAt >= (this.came ? PART_MS : OLD_PAGE_MS);
        if (this.waits(now)) return false;
        const from = Math.max(this.movedAt, this.expectedAt);
        if (this.changed) return now - from >= STILL_MS || now - Math.max(this.firstMoved!, this.expectedAt) >= RESTLESS_MS;
        // A page that came as the one before it was.
        return now - this.at >= none || (this.loaded && now - from >= STARTS_MS);
    }

    /** Whether it's given with something still on its way. */
    get unfinished(): boolean {
        return this.busy || (this.loading && !this.came);
    }
}
