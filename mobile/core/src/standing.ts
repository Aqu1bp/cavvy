// Where a session stands in the phone's list, and the word its row has for how it's doing.

import type { SessionSummary } from "@shared/protocol";
import { DAYS, type DayLabel } from "../../../gui/src/lib/session-order";
import { sessionStatus } from "../../../gui/src/lib/session-status";

/** The window's row status (Sidebar.tsx rowStatus). */
type Status = "away" | "working" | "needs" | "failed" | "stopped" | "done" | "idle";

/** How it's doing when that's news, as the window's row says it. One at work says for how long, which is the app's to count. */
export function wordOf(s: SessionSummary, status: Status, unread: boolean): string | undefined {
    if (status === "needs") return sessionStatus(s, 0)?.text;
    if (status === "failed") return "Stopped";
    if (status === "working" || status === "away") return undefined;
    return unread ? (s.stopped ? "Stopped" : "Done") : s.woke ? "Woke" : undefined;
}

/** Among what's going on, at the top: it waits on you, has something you haven't seen, or is at work (or was, when its machine was last heard from). */
export const isLive = (s: SessionSummary, status: Status, unread: boolean) => status === "needs" || status === "working" || status === "away" || unread || !!s.woke;

/**
 * Needs you, then what you haven't seen, then what's working, then the rest by day. `was`
 * keeps where each stood: one whose machine drops off no longer says what it was doing, and stays where it was.
 */
export function standingOrder<T extends { live?: boolean; status: string; day: DayLabel }>(rows: readonly { s: SessionSummary; row: T }[], was: Map<string, number>): T[] {
    const at = ({ s, row }: { s: SessionSummary; row: T }) => {
        if (!row.live) return was.delete(s.id), 3 + DAYS.indexOf(row.day);
        const now = row.status === "away" ? (was.get(s.id) ?? 2) : row.status === "needs" ? 0 : row.status === "working" ? 2 : 1;
        was.set(s.id, now);
        return now;
    };
    // Among those going on, as orderSessions has it but for the status, which goes with the machine.
    const within = (a: SessionSummary, b: SessionSummary) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
    return rows.map((r) => ({ ...r, at: at(r) })).sort((a, b) => a.at - b.at || (a.row.live ? within(a.s, b.s) : 0)).map((r) => r.row);
}

/** A machine's name where each row says it: "Ana's MacBook Pro" is MacBook Pro, unless another of `all` would be too. */
export function shortName(name: string, all: readonly string[]): string {
    const bare = (n: string) => n.replace(/^\S.*?['’]s\s+(?=\S)/, "");
    return all.filter((n) => bare(n) === bare(name) || n === bare(name)).length < 2 ? bare(name) : name;
}
