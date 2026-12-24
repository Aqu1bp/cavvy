// Diffs in one scroller whose lines wrap: at a new width the row being read stays where it was, however much the files,
// the pieces and the lines above it grow or shrink. One hold for all of them, by where the row is on the page: each
// diff making up for its own rows alone would miss the diffs above it, and the scroll that the browser itself moves
// back as the page gets shorter.

/** Something to hold in place: a row, or a file by where it starts (no height). How far below the scroller's top it was, and how tall. */
export interface Spot {
    e: HTMLElement;
    top: number;
    height: number;
}

/** What a diff's rows (blocks/DiffView), or the files' cards (ReviewPane), give the hold. */
export interface Held {
    /** At another width than it was measured at. */
    stale?(): boolean;
    /** The first thing in view, as it was before the width changed. */
    spot(): Spot | undefined;
    /** Finds that again: something moved it without a scroll. */
    look(): void;
    measure?(): void;
    /** Draws what's near the view. */
    draw?(): void;
}

function diffHold(sc: HTMLElement) {
    const views = new Set<Held>();
    /** How much of the scroller's top a file's stuck header hides. */
    const cover = () => sc.querySelector<HTMLElement>(".cfile-head")?.offsetHeight ?? 0;
    const hold = {
        /** Called once everything is in place. */
        done: () => {},
        add(v: Held): () => void {
            views.add(v);
            return () => void views.delete(v);
        },
        /** Where on the page reading begins, and the scroller's own top. */
        edge() {
            const top = sc.getBoundingClientRect().top;
            return { top, read: top + cover() };
        },
        stale: () => [...views].some((v) => v.stale?.()),
        look: () => views.forEach((v) => v.look()),
        refit() {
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
            views.forEach((v) => v.measure?.());
            put();
            views.forEach((v) => v.draw?.());
            put();
            views.forEach((v) => v.look());
            hold.done();
        },
    };
    return hold;
}
export type DiffHold = ReturnType<typeof diffHold>;

const holds = new WeakMap<HTMLElement, DiffHold>();
/** A scroller's hold: one for everything in it. */
export function holdOf(scroller: HTMLElement): DiffHold {
    let hold = holds.get(scroller);
    if (!hold) holds.set(scroller, (hold = diffHold(scroller)));
    return hold;
}
