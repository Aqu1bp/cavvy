// How Home groups the sessions it lists, as the desktop's sidebar does (gui/src/lib/session-order.ts sidebarEntries):
// what waits on you first, then the rest by day; snoozed ones out of those until they wake, under Snoozed, the next to
// wake first; settled ones under Settled, at the end.

import type { SessionSummary } from "@shared/protocol";
import { DAYS, dayOf, isSnoozed, orderSessions } from "../../../gui/src/lib/session-order";

export interface HomeGroup<R> {
    label: string;
    rows: R[];
    /** What waits on you: its heading in the colour that says so. */
    needs?: boolean;
}

type Listed = Pick<SessionSummary, "status" | "pinned" | "updatedAt" | "settled" | "snoozedUntil">;

/**
 * In the desktop's order (orderSessions): what waits on you, then pinned ones, then what's working, then the latest.
 * The same rows, sorted.
 */
export function homeOrder<R extends SessionSummary>(list: readonly R[]): R[] {
    return orderSessions(list) as R[];
}

/** `list` (in homeOrder) in its groups, empty ones left out. */
export function homeGroups<R extends Listed>(list: readonly R[], now: number): HomeGroup<R>[] {
    const out: HomeGroup<R>[] = [];
    const add = (label: string, rows: R[], needs?: boolean) => rows.length && out.push({ label, rows, ...(needs ? { needs } : {}) });
    // Waiting on you is never snoozed (the machine wakes it), settled or not.
    add(
        "Needs you",
        list.filter((r) => r.status === "waiting"),
        true,
    );
    const rest = list.filter((r) => r.status !== "waiting");
    const by = new Map<string, R[]>();
    for (const r of rest) {
        if (r.settled || isSnoozed(r)) continue;
        const day = dayOf(r, now);
        by.set(day, [...(by.get(day) ?? []), r]);
    }
    for (const day of DAYS) add(day, by.get(day) ?? []);
    add(
        "Snoozed",
        rest.filter(isSnoozed).sort((a, b) => a.snoozedUntil! - b.snoozedUntil!),
    );
    add(
        "Settled",
        rest.filter((r) => r.settled && !isSnoozed(r)),
    );
    return out;
}
