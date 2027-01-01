import { createEffect, createMemo, createReaction, createSignal, on, onCleanup, untrack } from "solid-js";
import { unwrap } from "solid-js/store";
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
    generation?: () => number;
    /** The server has subscribed this client to the open session. */
    ready?: () => boolean;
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
    const generation = createMemo(() => enabled() ? p.generation?.() : undefined);
    // Track page membership and folds once for both counts. Read the
    // finished turns directly so a search doesn't create a store proxy
    // for every prompt, block and position in the loaded history.
    const loaded = createMemo(() => {
        if (!enabled()) return;
        const epoch = generation();
        const turns = p.turns(), first = turns[0]?.id;
        if (!first) return;
        let at = turns.length - 1;
        while (at && turns[at]?.prompt?.steered) at--;
        const folded: string[] = [], past: Turn[] = [], live: Turn[] = [];
        for (let i = 0; i < turns.length; i++) {
            const turn = turns[i]!;
            if (turn.folded) folded.push(turn.id);
            else if (i < at) {
                const raw = unwrap(turn);
                // Consecutive switches can amend a notice behind a shell turn.
                // Track just those accounts, leaving other historical text alone.
                for (let j = 0; j < raw.blocks.length; j++) {
                    const b = raw.blocks[j]!;
                    if (b.t === "notice" && b.account) {
                        const notice = turn.blocks[j]!;
                        if (notice.t === "notice") void notice.account;
                    }
                }
                past.push(raw);
            } else live.push(turn);
        }
        const gap = p.gap(), earlier = p.earlier();
        const range = earlier || folded.length || gap ? { first, earlier, folded, gap, epoch } : undefined;
        return { range, past, live };
    });
    const range = createMemo(() => loaded()?.range, undefined, {
        // Appending a local reply doesn't change what the server must search.
        equals: (a, b) => a === b || !!a && !!b && a.epoch === b.epoch && a.first === b.first && a.earlier === b.earlier
            && a.gap?.after === b.gap?.after && a.gap?.before === b.gap?.before
            && a.folded.length === b.folded.length && a.folded.every((id, i) => id === b.folded[i]),
    });
    const request = createMemo(() => {
        const r = range();
        return r && { ...r, query: p.query() };
    });
    const [answer, setAnswer] = createSignal<{ for: ReturnType<typeof request>; list: SessionFindMatch[]; failed?: boolean }>();
    // A resumed session can have the very same turns and folds. Finish a
    // lookup interrupted by the drop once the session is open again. A
    // completed count for that range remains valid across the reconnect.
    const ready = () => !request() || p.ready?.() !== false;
    createEffect(on([request, ready], ([r, online]) => {
        if (!r) return void setAnswer(undefined);
        const last = answer();
        if (last?.for === r && !last.failed) return;
        if (last?.for === r) setAnswer(undefined);
        // Leave a jump into missing history waiting for its own match.
        if (!online) return;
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

    // Only the last turn and work carried by a steer can stream.
    const pages = createMemo(() => {
        const query = p.query(), page = loaded();
        if (query && page) return { query, live: page.live, fixed: untrack(() => findMatches(page.past, query)) };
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
    const count = createMemo<{ query: string; list: FindMatch[]; there: FindMatch[]; earlier: number; epoch?: number }>((last) => {
        const query = p.query(), remote = result(), r = request();
        const earlier = r?.earlier ?? 0;
        let there: FindMatch[] = [];
        if (remote && !remote.failed) there = remote.list;
        else if (r && last.query === query && last.epoch === r.epoch) {
            there = last.there;
            // Jumping again can drop a page we counted locally. Its matches
            // now belong to the missing history. Don't retain the live tail,
            // which can still change or be removed while we're waiting.
            if (earlier > last.earlier) {
                const whole = new Set(p.turns().filter((t) => !t.folded).map((t) => t.id));
                there = last.list.filter((m) => !whole.has(m.turnId));
            }
        }
        const here = local();
        const list = there.length ? untrack(() => mergeMatches(p.turns(), here, there, r?.gap?.after)) : here;
        return { query, list, there, earlier, epoch: generation() };
    }, { query: "", list: [], there: [], earlier: 0 }); // An empty answer can release a waiting jump.
    const matches = () => count().list;

    const [cur, setCur] = createSignal(-1);
    let shown: FindMatch | undefined, counted: string | undefined;
    let saved: { seg: number; index: number; offset: number } | undefined;
    let restoring = false;
    const go = (i: number) => {
        const list = matches();
        const k = list.length ? (i + list.length) % list.length : -1;
        setCur(k);
        shown = list[k];
        restoring = false;
        // IDs can change on a restart. Save the file position by value (the
        // store reconciles it in place) and the hit's order within that turn.
        let start = k;
        while (start > 0 && list[start - 1]!.turnId === shown!.turnId) start--;
        saved = shown?.pos && { ...shown.pos, offset: k - start };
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
    createEffect(on([matches, p.anchor, generation], ([list, anchor, epoch], previous) => {
        const q = p.query();
        let again = q === counted;
        if (!again || anchor) restoring = false;
        else if (previous && previous[2] !== epoch) {
            restoring = !!saved;
            again = false;
        }
        if (restoring && saved) {
            const pos = saved;
            const i = list.findIndex((m) => m.pos?.seg === pos.seg && m.pos.index === pos.index);
            if (i >= 0 && list[i + pos.offset]?.turnId === list[i]!.turnId) return go(i + pos.offset);
            if (pending()) return hold();
            again = false;
        }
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
        if (cur() < 0 && pending()) return n ? `${n}+` : ready() ? "" : "Search incomplete";
        if (!n) return result()?.failed ? "Search incomplete" : "No matches";
        const more = n >= MAX_MATCHES || pending() || result()?.failed;
        return `${cur() + 1} of ${n}${more ? "+" : ""}`;
    };
    return { matches, cur, step, pending: () => pending() && ready(), label };
}
