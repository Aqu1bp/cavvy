import { catchError, createMemo, createRoot, onCleanup } from "solid-js";
import type { SessionHandle } from "../../../gui/src/state/app";
import { createSteering } from "../../../gui/src/state/steering";

// Swift opens the conversation and every turn as independent views. A turn
// can even outlive the conversation as a screen closes. Keep one index and
// steering state until the last reader of that particular handle goes.
function track(h: SessionHandle) {
    // This root can outlive any of its views, including their error handlers.
    return createRoot((dispose) => catchError(() => {
        const turns = () => h.view.turns;
        const positions = createMemo(() => {
            const map = new Map<string, number>();
            turns().forEach((turn, i) => map.set(turn.id, i));
            return map;
        });
        return { readers: 0, dispose, positions, ...createSteering(turns) };
    }, (e) => console.error("turns:", e)), null);
}

const watching = new WeakMap<SessionHandle, NonNullable<ReturnType<typeof track>>>();

export function watchTurns(handle: () => SessionHandle | undefined) {
    return createMemo(() => {
        const h = handle();
        if (!h) return;
        const entry = watching.get(h) ?? track(h);
        if (!entry) return;
        if (entry.readers === 0) watching.set(h, entry);
        entry.readers++;
        onCleanup(() => {
            if (--entry.readers) return;
            watching.delete(h);
            entry.dispose();
        });
        return entry;
    });
}
