// Find in a conversation: counted as the window's bar counts (gui/src/components/FindBar.tsx), in the turns the phone
// has and, asked of the server, those it hasn't. Where a match is, the turn is brought in and its folds are opened.
// It starts at the newest match, where the reader is. A result picked in Search lands here too, on that message.

import { createEffect, createMemo, createRoot, createSignal, on, onCleanup, untrack } from "solid-js";
import { foldCase, type SessionFindMatch, type Turn } from "@shared/protocol";
import { groupBlocks } from "../../../../gui/src/components/blocks/Activity";
import { answerReads, answersOf, cardOf } from "../../../../gui/src/lib/cards";
import { findParts, setEntityDecoder } from "../../../../gui/src/lib/find-text";
import { allMatches, MAX_MATCHES, turnAt, type FindMatch } from "../../../../gui/src/lib/find";
import { workSegments } from "../../../../gui/src/lib/live-line";
import { quietBlocks, quietWake, shownBlocks } from "../../../../gui/src/lib/notices";
import { fillGap, handleFor, loadEarlier, loadTurn, rpc } from "../../../../gui/src/state/app";
import { jumpTarget, setJumpTarget } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { plain } from "../md";
import { isOpen, setOpen } from "../folds";
import { view } from "../view";
import { workKey } from "./turn";

// There's no page to read them with here: as the conversation itself is read (md.ts).
setEntityDecoder(plain);

/** The conversation being searched and for what; `near`: the message a result of Search was. */
const [finding, setFinding] = createSignal<{ id: string; text: string; near?: { turn: string; mine: boolean } }>();
const [step, setStep] = createSignal({ by: 0, n: 0 });
const PAGE = 12;

/** The folds a row is under, opened: the turn's work, and its run of steps. */
function open(session: string, t: Turn, part: string) {
    const segs = workSegments(groupBlocks(quietBlocks(shownBlocks(t.blocks), quietWake(t.prompt), true)));
    for (const s of segs) {
        const items = s.kind === "work" ? s.items : [s.item];
        const has = items.some((it) => (it.kind === "activity" ? it.steps.some((b) => b.id === part) || it.tools.some((x) => x.id === part) : it.block.id === part));
        if (!has) continue;
        if (s.kind === "work" || s.interim) setOpen(session, workKey(t.id), true);
        const first = s.kind === "work" ? items.flatMap((it) => (it.kind === "activity" && it.card !== "plan" ? it.tools : []))[0] : undefined;
        if (first) setOpen(session, `run:${first.id}`, true);
        return;
    }
}

/** How far down `all` a match at `at` is, 0 to 1: a reply can be taller than the screen. By its lines, as wide as a phone's. */
function downIn(all: string, at: number): number {
    if (at < 0) return 0;
    const rows = (s: string) => s.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 40)), 0);
    return Math.max(0, rows(all.slice(0, at)) - 0.5) / rows(all);
}

/** The row match `m` is drawn in, and how far down it. Each answer to a call's questions has a row (rows.ts answerRows), opened when the match is in what was asked. */
function rowOf(session: string, t: Turn, m: FindMatch, query: string): { row: string; down: number } {
    const all = findParts(t).find((p) => p.part === m.part)?.text ?? "";
    const [low, q] = [foldCase(all), foldCase(query)];
    let at = low.indexOf(q);
    for (let i = 0; i < (m.n ?? 0) && at >= 0; i++) at = low.indexOf(q, at + q.length);
    const b = t.blocks.find((x) => x.id === m.part);
    const answers = b?.t === "tool" && cardOf(b) === "answer" ? answersOf(b) : b?.t === "notice" && b.answered ? [b.answered] : undefined;
    for (const [i, a] of (at < 0 ? [] : (answers ?? [])).entries()) {
        const reads = answerReads(a);
        if (at > reads.length) { at -= reads.length + 1; continue; }
        const row = i ? `${m.part}:${i}` : m.part;
        // In what was asked, it's opened to it; in what was answered, that may be all there is to see.
        if (at >= reads.length - a.question.length) setOpen(session, row, true);
        return { row, down: downIn(isOpen(session, row, false) ? reads : reads.slice(0, -a.question.length - 1), at) };
    }
    return { row: m.part, down: downIn(all, at) };
}

// SwiftUI can mount a replacement before retiring the old screen. Share the
// selected match and pending count until the last view of this chat closes.
const searches = new Map<string, { read: ReturnType<typeof conversationSearch>; end: () => void; views: number }>();
view<{ id: string }>("inside", ({ id }) => {
    const search = searches.get(id) ?? createRoot((end) => ({ read: conversationSearch(id), end, views: 0 }));
    if (++search.views === 1) searches.set(id, search);
    onCleanup(() => {
        if (--search.views) return;
        searches.delete(id);
        search.end();
    });
    return search.read;
});

function conversationSearch(id: string) {
    let closed = false;
    const h = createMemo(() => handleFor(id));
    const here = createMemo(() => (finding()?.id === id ? finding() : undefined));
    const text = createMemo(() => here()?.text.trim() ?? "");
    const turns = () => h()?.view.turns ?? [];
    const gap = createMemo(() => {
        const after = h()?.view.gap?.after;
        const next = after ? turns()[turns().findIndex((t) => t.id === after) + 1]?.id : undefined;
        return after && next ? { after, before: next } : undefined;
    });

    // A result of Search: found by its message once the session is here.
    createEffect(() => {
        const j = jumpTarget();
        if (!j || j.sessionId !== id || !turns().length) return;
        untrack(() => {
            setJumpTarget(undefined);
            const land = () => {
                if (closed) return;
                const t = turnAt(turns(), j.seg, j.index);
                setFinding({ id, text: j.query, near: t && { turn: t.id, mine: j.role === "user" } });
            };
            const found = turnAt(turns(), j.seg, j.index);
            if (h()!.view.gap ? found && found.id !== h()!.view.gap!.after : found || !h()!.view.earlier) return land();
            void loadEarlier(h()!, { through: { seg: j.seg, index: j.index }, upTo: PAGE }).then(land, land);
        });
    });

    // What the phone hasn't, or has folded: counted by the server.
    const about = createMemo(() => {
        if (!text() || !h()) return "";
        const folded = turns().filter((t) => t.folded).map((t) => t.id);
        return JSON.stringify([text(), h()!.view.earlier ?? 0, turns()[0]?.id, folded, gap() ?? null, turns().length, turns().at(-1)?.status]);
    });
    const [there, setThere] = createSignal<{ about: string; list: SessionFindMatch[] }>({ about: "", list: [] });
    let wait: ReturnType<typeof setTimeout> | undefined;
    createEffect(
        on(about, (a) => {
            clearTimeout(wait);
            if (!a) return void setThere({ about: "", list: [] });
            const [query, earlier, before, folded] = JSON.parse(a) as [string, number, string, string[]];
            const g = untrack(gap);
            const got = (list: SessionFindMatch[]) => a === about() && setThere({ about: a, list });
            wait = setTimeout(() => {
                if (!before || (!earlier && !folded.length && !g)) return void got([]);
                rpc.call("session.find", { id, query, before, ...(folded.length ? { turns: folded } : {}), ...(g ? { gap: g } : {}) }).then((r) => got(r.matches), () => got([]));
            }, 200);
        }),
    );
    onCleanup(() => {
        closed = true;
        clearTimeout(wait);
        if (finding()?.id === id) setFinding(undefined);
    });

    const counted = createMemo(() => Boolean(text()) && there().about === about());
    const matches = createMemo<FindMatch[]>((had) => {
        const t = there();
        if (!t.about) return [];
        // While it's being asked again, what was found stands.
        return t.about === about() ? untrack(() => allMatches(turns(), text(), t.list, gap()?.after)) : had;
    }, []);

    const [cur, setCur] = createSignal(-1);
    const [at, setAt] = createSignal<{ turn: string; row: string; down: number; n: number }>();
    let shown: FindMatch | undefined;
    const go = (k: number) => {
        const list = matches();
        const m = list[(k + list.length) % list.length];
        shown = m;
        setCur(m ? list.indexOf(m) : -1);
        if (!m) return void setAt(undefined);
        const has = () => turns().find((t) => t.id === m.turnId);
        void (async () => {
            const pos = (m as SessionFindMatch).pos;
            if (!has()) await ((m as SessionFindMatch).gap ? fillGap(h()!) : loadEarlier(h()!, pos ? { through: pos, upTo: PAGE } : { all: true }));
            if (has()?.folded) await loadTurn(h(), m.turnId);
            const t = has();
            if (!t || shown !== m) return;
            if (m.part !== "prompt") open(id, t, m.part);
            const { row, down } = rowOf(id, t, m, text());
            setAt((was) => ({ turn: m.turnId, row: m.part === "prompt" ? `${m.turnId}:prompt` : row, down, n: (was?.n ?? 0) + 1 }));
        })().catch(() => undefined);
    };
    createEffect(
        on([matches, counted], ([list, sure]) => {
            if (!sure) return;
            const near = untrack(here)?.near;
            if (near) {
                setFinding((f) => f && { id: f.id, text: f.text });
                const inTurn = list.filter((m) => m.turnId === near.turn);
                const m = inTurn.find((x) => (x.part === "prompt") === near.mine) ?? inTurn[0];
                if (m) return go(list.indexOf(m));
            }
            const same = shown && list.findIndex((m) => m.turnId === shown!.turnId && m.part === shown!.part && m.n === shown!.n);
            if (asked === untrack(text) && same !== undefined && same >= 0) return void setCur(same);
            asked = untrack(text);
            go(list.length - 1);
        }),
    );
    let asked = "";
    createEffect(on(step, (s) => here() && matches().length && go(cur() + s.by), { defer: true }));

    return () => {
        if (!here()) return { on: false };
        const n = matches().length;
        return {
            on: true, text: here()!.text, at: at(), n, busy: (text() && !counted()) || undefined,
            label: !text() ? "" : n ? `${cur() + 1} of ${n >= MAX_MATCHES ? `${MAX_MATCHES}+` : n}` : counted() ? "No matches" : "",
        };
    };
}

act({
    /** Opens it, searches for `text`, or (no text) closes it. */
    inside: (p) => void setFinding(p.text === undefined ? undefined : { id: p.id, text: p.text }),
    "inside.step": (p) => void setStep((s) => ({ by: p.by, n: s.n + 1 })),
});
