import { createEffect, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { ChevronDown, ChevronUp, X } from "lucide-solid";
import type { SessionFindMatch } from "@shared/protocol";
import { clearPaint, paintMatches, revealInBoxes, textRanges, type FindMatch } from "../lib/find";
import { createConversationFind, type FindSource } from "../state/conversation-find";
import { buildAgain, FAR } from "../lib/transcript-scroll";
import { findFocus, findQuery, setFindOpen, setFindQuery, setFindReveal } from "../state/ui";

/** The top of the view the bar covers: the title bar's row (52px) and the find pill under it (58px down, 38px tall), with a little air. */
export const BAR_ROOM = 104;

/** Find in the conversation: "3 of 12", Enter / Shift+Enter to step, Esc to close. */
export function FindBar(p: Omit<FindSource, "query"> & {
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
    /** Commit an explicit scroll before ResizeObserver can restore the old reading anchor. */
    onNavigate?: () => void;
}) {
    let input: HTMLInputElement | undefined;
    const [text, setText] = createSignal(findQuery());
    let typing: ReturnType<typeof setTimeout> | undefined;
    let current: Range | undefined;
    let shownMatch: FindMatch | undefined;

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

    const showMatch = (m: FindMatch | undefined) => {
        shownMatch = m;
        if (!m) {
            current = undefined;
            setFindReveal(undefined);
            return repaint();
        }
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

    const { matches, cur, go, label } = createConversationFind({
        query: findQuery, turns: p.turns, earlier: p.earlier, gap: p.gap,
        elsewhere: p.elsewhere, anchor: p.anchor, clearAnchor: p.clearAnchor,
        fromView, reveal: showMatch, warm: true,
    });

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
        shownMatch = undefined;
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

    return (
        <div class="findbar find-bar" role="search" aria-label="Conversation" on:keydown={onBarKey}>
            <input ref={input} value={text()} onInput={(e) => onInput(e.currentTarget.value)} on:keydown={onKey} placeholder="Find in conversation" spellcheck={false} aria-label="Find in conversation" />
            <span class="findbar-count num" role="status" aria-live="polite" aria-atomic="true">{label()}</span>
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
