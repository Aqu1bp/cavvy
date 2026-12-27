// Find in a conversation: counted as the window's bar counts (gui/src/components/FindBar.tsx), in the turns the phone
// has and, asked of the server, those it hasn't. Where a match is, the turn is brought in and its folds are opened.
// It starts at the newest match, where the reader is. A result picked in Search lands here too, on that message.

import { createEffect, createMemo, createRoot, createSignal, on, onCleanup, untrack } from "solid-js";
import { foldCase, type Turn } from "@shared/protocol";
import { groupBlocks } from "../../../../gui/src/components/blocks/Activity";
import { answerReads, answersOf, cardOf } from "../../../../gui/src/lib/cards";
import { findParts, setEntityDecoder } from "../../../../gui/src/lib/find-text";
import type { FindMatch } from "../../../../gui/src/lib/find";
import { workSegments } from "../../../../gui/src/lib/live-line";
import { quietBlocks, quietWake, shownBlocks } from "../../../../gui/src/lib/notices";
import { handleFor } from "../../../../gui/src/state/app";
import { sessionFind } from "../../../../gui/src/state/find-session";
import { createConversationFind, type FindAnchor } from "../../../../gui/src/state/conversation-find";
import { jumpTarget, setJumpTarget } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { plain } from "../md";
import { isOpen, setOpen } from "../folds";
import { view } from "../view";
import { workKey } from "./turn";

// There's no page to read them with here: as the conversation itself is read (md.ts).
setEntityDecoder(plain);

/** The conversation being searched and for what; `near`: the message a result of Search was. */
const [finding, setFinding] = createSignal<{ id: string; text: string; near?: FindAnchor }>();
const [step, setStep] = createSignal({ by: 0, n: 0 });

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
    const find = sessionFind(h);

    // A result of Search: found by its message once the session is here.
    createEffect(() => {
        const j = jumpTarget();
        if (!j || j.sessionId !== id || !find.turns().length) return;
        untrack(() => {
            setJumpTarget(undefined);
            find.target(j, (t) => {
                if (!closed) setFinding({ id, text: j.query, near: t && { turnId: t.id, role: j.role } });
            });
        });
    });

    onCleanup(() => {
        closed = true;
        shown = undefined;
        if (finding()?.id === id) setFinding(undefined);
    });

    const [at, setAt] = createSignal<{ turn: string; row: string; down: number; n: number }>();
    let shown: FindMatch | undefined;
    const reveal = (m: FindMatch | undefined) => {
        shown = m;
        if (!m) return void setAt(undefined);
        find.bring(m, (t) => {
            if (m.part !== "prompt") open(id, t, m.part);
            const { row, down } = rowOf(id, t, m, text());
            setAt((was) => ({ turn: m.turnId, row: m.part === "prompt" ? `${m.turnId}:prompt` : row, down, n: (was?.n ?? 0) + 1 }));
        }, () => shown === m);
    };
    const { matches, pending, step: move, label } = createConversationFind({
        ...find, query: text, delay: 200,
        anchor: () => here()?.near,
        clearAnchor: () => setFinding((f) => f && { id: f.id, text: f.text }),
        reveal,
    });
    createEffect(on(step, (s) => here() && move(s.by), { defer: true }));

    return () => {
        if (!here()) return { on: false };
        const n = matches().length;
        return {
            on: true, text: here()!.text, at: at(), n, busy: pending() || undefined, label: label(),
        };
    };
}

act({
    /** Opens it, searches for `text`, or (no text) closes it. */
    inside: (p) => void setFinding(p.text === undefined ? undefined : { id: p.id, text: p.text }),
    "inside.step": (p) => void setStep((s) => ({ by: p.by, n: s.n + 1 })),
});
