// Diffs in one scroller whose lines wrap (the diff reader's): at a new width the row being read stays where it was,
// however much the files, the pieces and the lines above it grow or shrink. One hold for all of them, by where the
// row is on the page: each diff making up for its own rows alone would miss the diffs above it, and the scroll that
// the browser itself moves back as the page gets shorter.

/** The first row to be read in a diff: how far below the scroller's top, and how tall. */
export interface Spot {
    e: HTMLElement;
    top: number;
    height: number;
}

/** A diff's rows, as the hold needs them (blocks/DiffView). */
export interface DiffRows {
    /** At another width than they were measured at. */
    stale(): boolean;
    /** The row to be read, as it was before the width changed. */
    spot(): Spot | undefined;
    /** Finds that row again: something moved it without a scroll. */
    look(): void;
    measure(): void;
    /** Draws the rows near the view. */
    draw(): void;
}

/** `cover`: how much of the scroller's top a stuck header hides. `held`: called once everything is in place. */
export function diffHold(scroller: () => HTMLElement | undefined, cover: () => number, held?: () => void) {
    const views = new Set<DiffRows>();
    return {
        add(v: DiffRows): () => void {
            views.add(v);
            return () => void views.delete(v);
        },
        /** Where on the page reading begins, and the scroller's own top. */
        edge() {
            const top = scroller()?.getBoundingClientRect().top ?? 0;
            return { top, read: top + cover() };
        },
        stale: () => [...views].some((v) => v.stale()),
        look: () => views.forEach((v) => v.look()),
        refit() {
            const sc = scroller();
            if (!sc) return;
            const under = cover();
            const spots = [...views].flatMap((v) => v.spot() ?? []).sort((a, b) => a.top - b.top);
            const at = spots.find((s) => s.top + s.height > under + 1) ?? spots.at(-1);
            // Partly scrolled past, a row keeps the share of it that was: a long line can get shorter than that.
            const past = at && at.top < under && at.height ? (under - at.top) / at.height : 0;
            const put = () => {
                if (!at?.e.isConnected || sc.scrollTop <= 0) return;
                const r = at.e.getBoundingClientRect();
                sc.scrollTop += r.top - sc.getBoundingClientRect().top - (past ? under - past * r.height : at.top);
            };
            views.forEach((v) => v.measure());
            put();
            views.forEach((v) => v.draw());
            put();
            views.forEach((v) => v.look());
            held?.();
        },
    };
}
export type DiffHold = ReturnType<typeof diffHold>;
