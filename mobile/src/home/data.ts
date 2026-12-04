// What every Home layout lists: each machine's sessions as rows (archived left
// out, in the desktop's order), which of them finished since you last looked,
// and the machines themselves.

import { useMemo, useSyncExternalStore } from "react";
import { allRows, lists, machines } from "../state/app";
import type { Machine } from "../state/machine";
import { isUnread, seen } from "../state/seen";
import { useStore } from "../state/store";
import { useClockTicks } from "../ui/useNow";

export function useHomeRows() {
    const all = useStore(lists);
    const ms = useStore(machines);
    const seenAt = useStore(seen);
    useClockTicks(30_000);
    const rows = useMemo(() => allRows(all), [all, ms]);
    // The same set while the same sessions are unread, so the rows aren't all drawn again when one changes.
    const unreadKeys = useMemo(
        () =>
            rows
                .filter((r) => isUnread(r.key, r, seenAt))
                .map((r) => r.key)
                .join("\n"),
        [rows, seenAt],
    );
    const unread = useMemo(() => new Set(unreadKeys ? unreadKeys.split("\n") : []), [unreadKeys]);
    return { rows, unread, ms };
}

export function useMachineStatus(m: Machine) {
    return useSyncExternalStore(m.status.subscribe, () => m.status.get());
}

/** How a machine stands, in a few words. */
export function linkWord(st: ReturnType<Machine["status"]["get"]>): string {
    if (st.phase === "open") return st.via ? `Via ${st.via}` : "Connected";
    if (st.phase === "off") return "Off";
    if (st.phase === "needs-you") return st.problem?.message ?? "Needs you";
    return st.attempt > 1 ? "Can't reach it" : "Connecting…";
}
