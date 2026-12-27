import { createEffect, createMemo, createReaction, createSignal, on, onCleanup, untrack } from "solid-js";
import type { SessionFindMatch, Turn } from "@shared/protocol";
import { findMatches, MAX_MATCHES, mergeMatches, type FindMatch } from "../lib/find";

export interface FindAnchor {
    turnId: string;
    role: "user" | "assistant";
}

type Gap = { after: string; before: string };
export interface FindSource {
    query: () => string;
    turns: () => readonly Turn[];
    earlier: () => number;
    gap: () => Gap | undefined;
    elsewhere: (query: string, before: string, folded: string[], gap?: Gap) => Promise<SessionFindMatch[]>;
    anchor: () => FindAnchor | undefined;
    clearAnchor: () => void;
}

/** Count what's on screen immediately, and ask only about what's missing.
 * The window opens the index with the bar. The phone's view stays mounted
 * with the conversation, so it does no indexing until there's a query. */
export function createConversationFind(p: FindSource & {
    warm?: boolean;
    delay?: number;
    /** The window starts at its viewport. The phone starts at the latest match. */
    fromView?: (list: FindMatch[]) => number;
    reveal: (match: FindMatch | undefined) => void;
}) {
    const enabled = createMemo(() => p.warm || !!p.query());
    const range = createMemo(() => {
        if (!enabled()) return;
        const turns = p.turns(), first = turns[0]?.id;
        if (!first) return;
        const folded = turns.filter((t) => t.folded).map((t) => t.id);
        const gap = p.gap(), earlier = p.earlier();
        if (earlier || folded.length || gap) return { first, earlier, folded, gap };
    }, undefined, {
        // Appending a local reply doesn't change what the server must search.
        equals: (a, b) => a === b || !!a && !!b && a.first === b.first && a.earlier === b.earlier
            && a.gap?.after === b.gap?.after && a.gap?.before === b.gap?.before
            && a.folded.length === b.folded.length && a.folded.every((id, i) => id === b.folded[i]),
    });
    const request = createMemo(() => {
        const r = range();
        return r && { ...r, query: p.query() };
    });
    const [answer, setAnswer] = createSignal<{ for: ReturnType<typeof request>; list: SessionFindMatch[]; failed?: boolean }>();
    createEffect(on(request, (r) => {
        if (!r) return void setAnswer(undefined);
        let active = true;
        const ask = async () => {
            try {
                const list = await p.elsewhere(r.query, r.first, r.folded, r.gap);
                if (active) setAnswer({ for: r, list });
            } catch {
                if (active) setAnswer({ for: r, list: [], failed: true });
            }
        };
        const timer = p.delay ? setTimeout(ask, p.delay) : undefined;
        onCleanup(() => { active = false; clearTimeout(timer); });
        if (!timer) void ask();
    }));
    const result = () => answer()?.for === request() ? answer() : undefined;
    const pending = () => !!request() && !result();

    // Keep the finished prefix until the query, page or folds change. Tracking
    // every word of the history as a Solid dependency would retain a signal
    // for each one. Only the last turn and work carried by a steer can stream.
    const pages = createMemo(() => {
        const query = p.query();
        if (!query) return;
        const turns = p.turns();
        let at = Math.max(0, turns.length - 1);
        while (at && turns[at]?.prompt?.steered) at--;
        const past = turns.slice(0, at).filter((t) => !t.folded);
        const live = turns.slice(at).filter((t) => !t.folded);
        return { query, live, fixed: untrack(() => findMatches(past, query)) };
    });
    // After the first edit, stop listening until the next count. Even edits
    // of unchanged length count, and a busy stream can't postpone the count.
    const [edits, setEdits] = createSignal(0);
    const local = createMemo(() => {
        const page = pages();
        if (!page) return [];
        if (!page.live.length || page.fixed.length >= MAX_MATCHES) return page.fixed;
        edits();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const track = createReaction(() => { timer = setTimeout(() => setEdits((n) => n + 1), 300); });
        onCleanup(() => clearTimeout(timer));
        let tail: FindMatch[] = [];
        track(() => { tail = findMatches(page.live, page.query); });
        return page.fixed.concat(tail).slice(0, MAX_MATCHES);
    });
    const count = createMemo<{ query: string; list: FindMatch[]; complete: boolean }>((last) => {
        const query = p.query(), remote = result();
        const complete = !pending() && !remote?.failed;
        // Bringing in a turn can change the remaining folds or even create
        // a gap. Keep the order already known so Next and Previous still
        // work while the updated page is being counted.
        if (!complete && last.complete && last.query === query) return last;
        const here = local();
        const list = remote?.list.length ? untrack(() => mergeMatches(p.turns(), here, remote.list, range()?.gap?.after)) : here;
        return { query, list, complete };
    }, { query: "", list: [], complete: false }, { equals: false }); // An empty answer can release a waiting jump.
    const matches = () => count().list;

    const [cur, setCur] = createSignal(-1);
    let shown: FindMatch | undefined, counted: string | undefined;
    const go = (i: number) => {
        const list = matches();
        const k = list.length ? (i + list.length) % list.length : -1;
        setCur(k);
        shown = list[k];
        p.reveal(shown);
    };
    const first = (list: FindMatch[]) => list.length && p.fromView ? p.fromView(list) : list.length - 1;
    const step = (by: number) => {
        const list = matches();
        if (!list.length) return;
        counted = p.query();
        go((cur() < 0 ? first(list) : cur()) + by);
        if (p.anchor()) p.clearAnchor();
    };
    const waitToPlace = (list: FindMatch[]) => {
        const r = range();
        if (p.fromView) return !!r?.gap;
        if (!r || (!r.gap && !r.folded.length)) return false;
        // The phone starts at the newest result. Don't scroll up past a
        // newer turn whose matches the server is still counting.
        const turns = p.turns(), newest = list.at(-1)?.turnId;
        for (let i = turns.length - 1; i >= 0; i--) {
            const t = turns[i]!;
            if (t.id === r.gap?.after || t.folded) return true;
            if (t.id === newest) break;
        }
        return false;
    };
    const hold = () => {
        setCur(-1);
        if (shown) {
            shown = undefined;
            p.reveal(undefined);
        }
    };
    createEffect(on([matches, p.anchor], ([list, anchor]) => {
        const q = p.query();
        const again = q === counted;
        // A jump into a missing or folded turn must wait for its own answer.
        // The window also needs a gap's results to choose the first visible one.
        if (q && pending()) {
            if (anchor) {
                const turn = p.turns().find((t) => t.id === anchor.turnId);
                if (!turn || turn.folded) return hold();
            } else if (!again && waitToPlace(list)) return hold();
        }
        counted = q;
        if (anchor && q) {
            p.clearAnchor();
            const inTurn = list.filter((m) => m.turnId === anchor.turnId);
            const pick = inTurn.find((m) => (m.part === "prompt") === (anchor.role === "user")) ?? inTurn[0];
            if (pick) return go(list.indexOf(pick));
        }
        if (again && shown) {
            const was = shown;
            const i = list.findIndex((m) => m.turnId === was.turnId && m.part === was.part && m.n === was.n);
            if (i >= 0) return void setCur(i);
            if (pending()) return void setCur(-1);
        }
        go(first(list));
    }));

    const label = () => {
        if (!p.query()) return "";
        const n = matches().length;
        if (cur() < 0 && pending()) return n ? `${n}+` : "";
        if (!n) return result()?.failed ? "Search incomplete" : "No matches";
        const more = n >= MAX_MATCHES || pending() || result()?.failed;
        return `${cur() + 1} of ${n}${more ? "+" : ""}`;
    };
    return { matches, cur, step, pending, label };
}
