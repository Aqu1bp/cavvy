import { createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { ChevronDown, ChevronUp, X } from "lucide-solid";
import type { SessionFindMatch, Turn } from "@shared/protocol";
import { allMatches, clearPaint, MAX_MATCHES, paintMatches, revealInBoxes, textRanges, type FindMatch } from "../lib/find";
import { buildAgain, FAR } from "../lib/transcript-scroll";
import { findFocus, findQuery, setFindOpen, setFindQuery, setFindReveal } from "../state/ui";

/** The top of the view the bar covers: the title bar's row (52px) and the find pill under it (58px down, 38px tall), with a little air. */
export const BAR_ROOM = 104;

/** Where a jump from ⌘K landed: the match shown first is in this turn. */
export interface FindAnchor {
    turnId: string;
    role: "user" | "assistant";
}

/** Find in the conversation: "3 of 12", Enter / Shift+Enter to step, Esc to close. */
export function FindBar(p: {
    turns: () => readonly Turn[];
    /** How many of the session's turns the window hasn't been sent: those are searched where they are (`elsewhere`). */
    earlier: () => number;
    /** The turns the window holds a gap for (SessionView.gap): between `after` and `before`, both of its turns. */
    gap: () => { after: string; before: string } | undefined;
    /**
     * Where `query` appears in the turns before `before`, the first the window has, in its `gap`, and in `folded`
     * (those it has with their work folded: Turn.folded, without what it would count in them), in order (session.find).
     */
    elsewhere: (query: string, before: string, folded: string[], gap?: { after: string; before: string }) => Promise<SessionFindMatch[]>;
    /** Brings a match's turn into the window (one of those it hadn't been sent), back through it. */
    bring: (m: SessionFindMatch) => Promise<void>;
    /** A turn the window has folded, whole (loadTurn): a match in its work is shown once it is. */
    whole: (turnId: string) => Promise<void>;
    scroller: () => HTMLElement | undefined;
    col: () => HTMLElement | undefined;
    /** The composer dock's height: a match is shown above it. */
    dock: () => number;
    /** Draws the turn (its page) and stops following the end. */
    show: (turnId: string) => void;
    anchor: () => FindAnchor | undefined;
    clearAnchor: () => void;
    /** Commit an explicit scroll before ResizeObserver can restore the old reading anchor. */
    onNavigate?: () => void;
}) {
    let input: HTMLInputElement | undefined;
    const [text, setText] = createSignal(findQuery());
    const [cur, setCur] = createSignal(-1);
    let typing: ReturnType<typeof setTimeout> | undefined;
    let current: Range | undefined;
    let shownMatch: FindMatch | undefined;

    // What can change under an open bar: the number of turns, and the turn being written.
    // Counted again a moment after it does, not on every streamed token.
    const [edits, setEdits] = createSignal(0);
    let recount: ReturnType<typeof setTimeout> | undefined;
    createEffect(
        on(
            () => {
                const t = p.turns();
                const last = t[t.length - 1];
                let n = 0;
                for (const b of last?.blocks ?? []) n += b.t === "text" || b.t === "notice" ? b.text.length : b.t === "tool" ? b.title.length + (b.summary?.length ?? 0) + b.status.length : b.t === "shell" ? b.command.length + b.output.length : b.t === "compact" ? b.summary.length : 1;
                return `${t.length}:${last?.id}:${last?.blocks.length}:${n}`;
            },
            () => {
                // At most every 300 ms while it streams (a pending recount isn't put off again).
                recount ??= setTimeout(() => {
                    recount = undefined;
                    setEdits((e) => e + 1);
                }, 300);
            },
            { defer: true },
        ),
    );
    // In the turns the window hasn't been sent: found where they are (counted the same way), asked again when the
    // query changes or turns come in. Asked with no query as the bar opens, so what's searched is ready by the time
    // something's typed.
    // Tagged with the query they're for: until the answer for this one is in, the last query's aren't this one's.
    const [elsewhere, setElsewhere] = createSignal<{ q: string; ms: SessionFindMatch[]; asked?: string }>({ q: "", ms: [] });
    let asking = 0;
    // The turns the window has folded, by id, changing only as one comes whole or another comes folded.
    const folded = createMemo(() => p.turns().filter((t) => t.folded).map((t) => t.id).join("\n"));
    const gapKey = createMemo(() => {
        const g = p.gap();
        return g ? `${g.after}\n${g.before}` : "";
    });
    /** What the server is asked about besides the query: the turns the window doesn't have, as it is now. */
    const askedAbout = createMemo(() => `${p.earlier()}\n${p.turns()[0]?.id ?? ""}\n${folded()}\n${gapKey()}`);
    createEffect(on([findQuery, p.earlier, () => p.turns()[0]?.id, folded, gapKey], ([q, earlier, first, ids, gap]) => {
        const ask = ++asking;
        const asked = untrack(askedAbout);
        if ((!earlier && !ids && !gap) || !first) return setElsewhere({ q, ms: [], asked });
        const [after, before] = gap.split("\n");
        void p.elsewhere(q, first, ids ? ids.split("\n") : [], gap ? { after: after!, before: before! } : undefined).then((ms) => ask === asking && setElsewhere({ q, ms, asked }), () => ask === asking && setElsewhere({ q, ms: [], asked }));
    }));
    /** What the server found for this query, in the turns as the window has them now, is in (or there's nothing it has that the window doesn't). */
    const answered = () => elsewhere().q === findQuery() && elsewhere().asked === askedAbout();
    /** A jump's turn is one whose matches only the server has (one the window hasn't been sent, or has folded). */
    const waitsFor = (a: FindAnchor) => {
        const t = untrack(p.turns).find((x) => x.id === a.turnId);
        return !t || Boolean(t.folded);
    };
    const matches = createMemo(() => {
        const q = findQuery();
        edits();
        folded();
        const e = elsewhere();
        const there = e.q === q ? e.ms : [];
        return untrack(() => allMatches(p.turns(), q, there, p.gap()?.after));
    });

    const onInput = (v: string) => {
        setText(v);
        clearTimeout(typing);
        typing = setTimeout(() => setFindQuery(v), 120);
    };
    // Set from outside (a jump from ⌘K).
    createEffect(on(findQuery, (q) => q !== untrack(text) && setText(q), { defer: true }));
    createEffect(on(findFocus, () => requestAnimationFrame(() => (input?.focus(), input?.select()))));

    const repaint = () => {
        const col = p.col();
        if (!col || !findQuery()) return clearPaint();
        paintMatches(textRanges(col, findQuery()), current);
    };

    /** The match on the page, scrolled to when it's out of sight. */
    const focusMatch = (m: FindMatch, scroll: boolean) => {
        const col = p.col();
        const scroller = p.scroller();
        if (!col || !scroller) return;
        const turn = col.querySelector(`[data-turn="${CSS.escape(m.turnId)}"]`);
        // Its content let go of while it was far (Transcript): built again first, to find the match in.
        buildAgain(turn);
        // A part can be more than one element: a prompt's text, then the review comments sent with it.
        const parts = [...(turn?.querySelectorAll<HTMLElement>(`[data-find="${CSS.escape(m.part)}"]`) ?? [])];
        const el = parts[0] ?? turn;
        if (!el) return;
        // Drawn now, if it was skipped far from the view, so the boxes it scrolls in are measured.
        turn?.removeAttribute(FAR);
        const ranges = parts.length ? parts.flatMap((part) => textRanges(part, findQuery())) : textRanges(el, findQuery());
        current = ranges[Math.min(m.n, ranges.length - 1)];
        repaint();
        if (!scroll) return;
        // Inside a box that scrolls on its own first, then the transcript.
        if (current) revealInBoxes(current, scroller);
        const box = (current ?? el).getBoundingClientRect();
        const view = scroller.getBoundingClientRect();
        const dock = p.dock();
        // Below the bar, above the composer.
        if (box.top >= view.top + BAR_ROOM && box.bottom <= view.bottom - dock - 24) { p.onNavigate?.(); return; }
        // With its prompt when the turn fits that far, else a third of the way down.
        const top = turn?.getBoundingClientRect().top ?? box.top;
        scroller.scrollTop += box.bottom - top < view.height - dock - BAR_ROOM - 48 ? top - view.top - BAR_ROOM : box.top - view.top - (view.height - dock) / 3;
        p.onNavigate?.();
    };

    const go = (i: number) => {
        const ms = matches();
        if (!ms.length) {
            setCur(-1);
            current = shownMatch = undefined;
            setFindReveal(undefined);
            return repaint();
        }
        const k = (i + ms.length) % ms.length;
        const m = ms[k]!;
        setCur(k);
        shownMatch = m;
        setFindReveal({ turnId: m.turnId, part: m.part });
        const reveal = () => {
            if (shownMatch !== m) return;
            p.show(m.turnId);
            // Once the page and the rows opened for it are drawn.
            requestAnimationFrame(() => requestAnimationFrame(() => shownMatch === m && focusMatch(m, true)));
        };
        // One the window hasn't been sent: brought in first, back through its turn. One it has folded: whole first.
        const turn = untrack(p.turns).find((t) => t.id === m.turnId);
        if (turn && !turn.folded) reveal();
        else if (turn) void p.whole(turn.id).then(reveal);
        else void p.bring(m).then(reveal);
    };

    /** The first match in or after the turn at the top of the view; the last one when all are above. */
    const fromView = (ms: FindMatch[]) => {
        const scroller = p.scroller();
        const col = p.col();
        if (!scroller || !col) return ms.length - 1;
        const top = scroller.getBoundingClientRect().top;
        const first = [...col.querySelectorAll<HTMLElement>("[data-turn]")].find((a) => a.getBoundingClientRect().bottom > top + BAR_ROOM);
        const order = new Map(p.turns().map((t, i) => [t.id, i]));
        const from = first ? (order.get(first.dataset.turn!) ?? 0) : p.turns().length;
        // Those the window hasn't: the gap's just after the turn before it, the rest before them all.
        const gapAt = order.get(p.gap()?.after ?? "");
        const at = (m: FindMatch & { gap?: true }) => order.get(m.turnId) ?? (m.gap && gapAt !== undefined ? gapAt + 0.5 : -1);
        const k = ms.findIndex((m) => at(m) >= from);
        return k >= 0 ? k : ms.length - 1;
    };

    /** A jump's turn: its match is the one shown (from the prompt or the reply, as the hit was). */
    const takeAnchor = (ms: FindMatch[]): boolean => {
        const a = untrack(p.anchor);
        if (!a) return false;
        p.clearAnchor();
        counted = untrack(findQuery);
        const inTurn = ms.filter((m) => m.turnId === a.turnId);
        const pick = inTurn.find((m) => (m.part === "prompt") === (a.role === "user")) ?? inTurn[0];
        if (!pick) return false;
        go(ms.indexOf(pick));
        return true;
    };

    let counted: string | undefined;
    // A jump while open, on what it was already finding.
    // (A jump's turn is often folded: its matches are the server's, so it waits for them.)
    createEffect(on(p.anchor, (a) => a && (!waitsFor(a) || untrack(answered)) && takeAnchor(untrack(matches)), { defer: true }));
    createEffect(
        on(matches, (ms) => {
            const q = untrack(findQuery);
            // A jump waiting for the server's answer for its query: nothing moves until it's in.
            const a = untrack(p.anchor);
            if (a && waitsFor(a) && !untrack(answered)) return;
            const again = q === counted;
            // With a gap, where to start is known once the server's said what's in it.
            if (q && !again && untrack(p.gap) && !untrack(answered)) return void setCur(-1);
            counted = q;
            if (takeAnchor(ms)) return;
            if (!q) {
                setCur(-1);
                current = shownMatch = undefined;
                return clearPaint();
            }
            // Same query, a turn added: stay where it was.
            if (again && shownMatch) {
                const was = shownMatch;
                const k = ms.findIndex((m) => m.turnId === was.turnId && m.part === was.part && m.n === was.n);
                if (k >= 0) return void setCur(k);
                // Not among them till the server's said again (its turn just brought in, the window's turns changed).
                if (!untrack(answered)) return;
            }
            go(fromView(ms));
        }),
    );

    // Streamed text, a row opened or a code block highlighted: the marks follow.
    onMount(() => {
        const col = p.col();
        if (!col) return;
        let t: ReturnType<typeof setTimeout> | undefined;
        const mo = new MutationObserver(() => {
            clearTimeout(t);
            t = setTimeout(() => (shownMatch ? focusMatch(shownMatch, false) : repaint()), 200);
        });
        mo.observe(col, { childList: true, subtree: true, characterData: true });
        onCleanup(() => (mo.disconnect(), clearTimeout(t)));
    });

    const close = () => setFindOpen(false);
    onCleanup(() => {
        clearTimeout(typing);
        // A jump still waiting for the server's answer goes with the bar: the next one opened isn't taken there.
        if (untrack(p.anchor)) p.clearAnchor();
        clearTimeout(recount);
        clearPaint();
        setFindReveal(undefined);
    });

    const onKey = (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            // Typed faster than the count: count now.
            if (text() !== findQuery()) {
                clearTimeout(typing);
                setFindQuery(text());
                return;
            }
            go(cur() + (e.shiftKey ? -1 : 1));
        }
    };
    // From the input or a button: closes the bar, and goes no further (the app's Esc interrupts).
    const onBarKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        close();
    };

    const count = () => {
        const n = matches().length;
        if (!findQuery()) return "";
        if (!n) return "No matches";
        return `${cur() + 1} of ${n >= MAX_MATCHES ? `${MAX_MATCHES}+` : n}`;
    };

    return (
        <div class="findbar find-bar" role="search" aria-label="Conversation" on:keydown={onBarKey}>
            <input ref={input} value={text()} onInput={(e) => onInput(e.currentTarget.value)} on:keydown={onKey} placeholder="Find in conversation" spellcheck={false} aria-label="Find in conversation" />
            <span class="findbar-count num" role="status" aria-live="polite" aria-atomic="true">{count()}</span>
            <button class="icon-btn icon-btn-sm" title="Previous (Shift+Enter)" aria-label="Previous match" disabled={matches().length < 2} onClick={() => go(cur() - 1)}>
                <ChevronUp size={14} />
            </button>
            <button class="icon-btn icon-btn-sm" title="Next (Enter)" aria-label="Next match" disabled={matches().length < 2} onClick={() => go(cur() + 1)}>
                <ChevronDown size={14} />
            </button>
            <button class="icon-btn icon-btn-sm" title="Close (Esc)" aria-label="Close find" onClick={close}>
                <X size={14} />
            </button>
        </div>
    );
}
