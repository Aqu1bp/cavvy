import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Store } from "../state/store";

/** The time for a list's rows: each row reads the words it shows from it, and draws again only when they change. */
export const clock = new Store(Date.now());

/** Moves `clock` on every `ms` while the screen is in front. */
export function useClockTicks(ms: number) {
    useFocusEffect(
        useCallback(() => {
            clock.set(Date.now());
            const t = setInterval(() => clock.set(Date.now()), ms);
            return () => clearInterval(t);
        }, [ms]),
    );
}

/** The time, moved on every `ms` while the screen is in front: for "3m" and "Working 4m". */
export function useNow(ms: number): number {
    const [now, setNow] = useState(Date.now);
    useFocusEffect(
        useCallback(() => {
            setNow(Date.now());
            const t = setInterval(() => setNow(Date.now()), ms);
            return () => clearInterval(t);
        }, [ms]),
    );
    return now;
}
