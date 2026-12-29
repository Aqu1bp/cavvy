import { createEffect, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { ChevronDown, ChevronUp, X } from "lucide-solid";
import type { SessionFindMatch } from "@shared/protocol";
import type { FindMatch } from "../lib/find";
import type { highlightMatches } from "../lib/find-highlight";
import { reportError } from "../state/app";
import { createConversationFind, type FindSource } from "../state/conversation-find";
import { BAR_ROOM } from "../lib/transcript-scroll";
import { findFocus, findQuery, setFindOpen, setFindQuery, setFindReveal } from "../state/ui";

/** Find in the conversation: "3 of 12", Enter / Shift+Enter to step, Esc to close. */
export function FindBar(p: Omit<FindSource, "query"> & {
    /** Show a match once its turn is here and unfolded. */
    bring: (m: SessionFindMatch, show: () => void, selected: () => boolean) => void;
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
    let highlights: ReturnType<typeof highlightMatches> | undefined;
    let visible: FindMatch | undefined;
    let shownMatch: FindMatch | undefined;

    const onInput = (v: string) => {
        setText(v);
        clearTimeout(typing);
        typing = setTimeout(() => setFindQuery(v), 120);
    };
    // Set from outside (a jump from ⌘K).
    createEffect(on(findQuery, (q) => q !== untrack(text) && setText(q), { defer: true }));
    createEffect(on(findFocus, () => requestAnimationFrame(() => (input?.focus(), input?.select()))));

    const showMatch = (m: FindMatch | undefined) => {
        shownMatch = m;
        visible = undefined;
        if (!m) {
            setFindReveal(undefined);
            return highlights?.show();
        }
        setFindReveal({ turnId: m.turnId, part: m.part });
        const reveal = () => {
            if (shownMatch !== m) return;
            p.show(m.turnId);
            // Once the page and the rows opened for it are drawn.
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (shownMatch !== m) return;
                visible = m;
                highlights?.show(m);
            }));
        };
        p.bring(m, reveal, () => shownMatch === m);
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
        const at = (m: FindMatch) => order.get(m.turnId) ?? (m.gap && gapAt !== undefined ? gapAt + 0.5 : -1);
        const k = ms.findIndex((m) => at(m) >= from);
        return k >= 0 ? k : ms.length - 1;
    };

    const { matches, step, label } = createConversationFind({
        query: findQuery, turns: p.turns, generation: p.generation, ready: p.ready, earlier: p.earlier, gap: p.gap,
        elsewhere: p.elsewhere, anchor: p.anchor, clearAnchor: p.clearAnchor,
        fromView, reveal: showMatch, warm: true,
    });

    // Input and counting start synchronously. Load the code for highlighting
    // in parallel and paint only the request still visible when it arrives.
    onMount(() => {
        const col = p.col();
        if (!col) return;
        let closed = false;
        void import("../lib/find-highlight").then(({ highlightMatches }) => {
            if (closed) return;
            highlights = highlightMatches(col, findQuery, p);
            highlights.show(visible);
        }).catch((e) => { if (!closed) reportError(e); });
        onCleanup(() => {
            closed = true;
            highlights?.dispose();
        });
    });

    const close = () => setFindOpen(false);
    onCleanup(() => {
        clearTimeout(typing);
        // A jump still waiting for the server's answer goes with the bar: the next one opened isn't taken there.
        if (untrack(p.anchor)) p.clearAnchor();
        shownMatch = undefined;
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
            step(e.shiftKey ? -1 : 1);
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
            <button class="icon-btn icon-btn-sm" title="Previous (Shift+Enter)" aria-label="Previous match" disabled={matches().length < 2} onClick={() => step(-1)}>
                <ChevronUp size={14} />
            </button>
            <button class="icon-btn icon-btn-sm" title="Next (Enter)" aria-label="Next match" disabled={matches().length < 2} onClick={() => step(1)}>
                <ChevronDown size={14} />
            </button>
            <button class="icon-btn icon-btn-sm" title="Close (Esc)" aria-label="Close find" onClick={close}>
                <X size={14} />
            </button>
        </div>
    );
}
