// Desktop painting and scrolling. Imported when the Find bar first mounts.
import { foldCase } from "@shared/protocol";
import { MAX_MATCHES, type FindMatch } from "./find-text";
import { BAR_ROOM, buildAgain, FAR } from "./transcript-scroll";

/** Ranges of the page where `query` appears under `root` (text split across elements included). */
export function textRanges(root: Node, query: string): Range[] {
    const q = foldCase(query);
    if (!q) return [];
    const nodes: Text[] = [];
    const starts: number[] = [];
    let all = "";
    // Not the page's own labels (a code block's language), which find doesn't count.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.parentElement?.closest("[data-find-skip]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        nodes.push(n as Text);
        starts.push(all.length);
        all += n.nodeValue ?? "";
    }
    // The text node holding position `pos` (for an end, the one it closes).
    const locate = (pos: number, end: boolean): [Text, number] => {
        let lo = 0;
        let hi = nodes.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (end ? starts[mid]! < pos : starts[mid]! <= pos) lo = mid;
            else hi = mid - 1;
        }
        return [nodes[lo]!, pos - starts[lo]!];
    };
    const f = foldCase(all);
    const out: Range[] = [];
    for (let i = f.indexOf(q); i >= 0 && out.length < MAX_MATCHES; i = f.indexOf(q, i + q.length)) {
        const r = document.createRange();
        const [sn, so] = locate(i, false);
        const [en, eo] = locate(i + q.length, true);
        r.setStart(sn, so);
        r.setEnd(en, eo);
        out.push(r);
    }
    return out;
}

/**
 * Scrolls each box between the match and `outer` that scrolls (a long shell
 * output, a wide code line) so the match is in it, innermost first; the
 * transcript itself is placed by the caller.
 */
function revealInBoxes(r: Range, outer: Element) {
    for (let el = r.startContainer.parentElement; el && el !== outer; el = el.parentElement) {
        const cs = getComputedStyle(el);
        // One skipped while out of sight (a reply's code block, transcript.css) measures as if it held nothing: drawn
        // for this, and left to the page again at the next frame, once the caller has brought it into view.
        if (cs.contentVisibility === "auto") {
            const box = el as HTMLElement;
            box.style.contentVisibility = "visible";
            requestAnimationFrame(() => box.style.removeProperty("content-visibility"));
        }
        const sy = el.scrollHeight > el.clientHeight && /auto|scroll/.test(cs.overflowY);
        const sx = el.scrollWidth > el.clientWidth && /auto|scroll/.test(cs.overflowX);
        if (!sx && !sy) continue;
        const box = r.getBoundingClientRect();
        const view = el.getBoundingClientRect();
        if (sy && (box.top < view.top || box.bottom > view.bottom)) el.scrollTop += box.top - view.top - (view.height - box.height) / 2;
        if (sx && (box.left < view.left || box.right > view.right)) el.scrollLeft += box.left - view.left - (view.width - box.width) / 2;
    }
}

const canPaint = () => typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";

/** Marks the matches on the page, and the current one apart (CSS ::highlight, so the page itself isn't touched). */
function paintMatches(all: Range[], current?: Range) {
    if (!canPaint()) return;
    CSS.highlights.set("find-match", new Highlight(...all));
    if (current) CSS.highlights.set("find-current", new Highlight(current));
    else CSS.highlights.delete("find-current");
}

function clearPaint() {
    if (!canPaint()) return;
    CSS.highlights.delete("find-match");
    CSS.highlights.delete("find-current");
}

export function highlightMatches(col: HTMLElement, findQuery: () => string, p: {
    scroller: () => HTMLElement | undefined;
    dock: () => number;
    onNavigate?: () => void;
}) {
    let current: Range | undefined, shown: FindMatch | undefined;
    const repaint = () => {
        if (!findQuery()) return clearPaint();
        paintMatches(textRanges(col, findQuery()), current);
    };

    /** The match on the page, scrolled to when it's out of sight. */
    const focusMatch = (m: FindMatch, scroll: boolean) => {
        const scroller = p.scroller();
        if (!scroller) return;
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

    // Streamed text, a row opened or a code block highlighted: the marks follow.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(() => shown ? focusMatch(shown, false) : repaint(), 200);
    });
    observer.observe(col, { childList: true, subtree: true, characterData: true });
    return {
        show(match?: FindMatch) {
            current = undefined;
            shown = match;
            if (match) focusMatch(match, true);
            else repaint();
        },
        dispose() {
            observer.disconnect();
            clearTimeout(timer);
            clearPaint();
        },
    };
}
