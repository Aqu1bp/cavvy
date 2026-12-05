// A list asked of a Cavvy and the changes to it the Cavvy sends as they happen: a change can reach the window while
// the list is on its way and be older than the list, or newer (it was sent between the list being made and its
// answer going out). Each change and each list carries its place among them (`seq`, src/server/engine.ts listSeq),
// so the window puts back on top of the list exactly the changes it doesn't have.

/** The changes heard while lists are on their way, kept for each list asked. */
export function listChanges<E extends { seq?: number }>() {
    const open = new Set<E[]>();
    return {
        /** A change heard: kept for each list on its way. */
        heard(ev: E) {
            for (const got of open) got.push(ev);
        },
        /**
         * Asks for a list, and gives it back with the changes heard meanwhile that it doesn't have, in the order they
         * came: those after its `seq`, or every one when it has none (a Cavvy from before seq).
         */
        async during<T>(ask: () => Promise<T>, seqOf: (list: T) => number | undefined): Promise<[T, E[]]> {
            const got: E[] = [];
            open.add(got);
            try {
                const list = await ask();
                const seq = seqOf(list);
                return [list, got.filter((ev) => seq === undefined || ev.seq === undefined || ev.seq > seq)];
            } finally {
                open.delete(got);
            }
        },
    };
}
