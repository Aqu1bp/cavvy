// A session row's state in a word or two, as VoiceOver reads it (SessionRow.tsx).

import type { SessionSummary } from "@shared/protocol";
import { ago, wakeTime } from "../../../gui/src/lib/format";
import { isSnoozed } from "../../../gui/src/lib/session-order";
import { sessionStatus } from "../../../gui/src/lib/session-status";

/**
 * How it stands; at rest, how it ended while that's not been seen ("Done", "Stopped"), that it woke from a snooze
 * and hasn't been opened since, when a snoozed one wakes, else when it last moved. The desktop's row says the same.
 */
export function said(row: SessionSummary, unread: boolean, now: number): string {
    if (row.status !== "idle" || unread) return sessionStatus(row, now)?.text ?? ago(row.updatedAt, now);
    return meta(row, unread, now, true);
}

/**
 * The end of a row's first line, as the desktop's RowMeta: "Woke" while it hasn't been opened since a snooze ended,
 * when a snoozed one wakes ("Tomorrow 9:00 AM"; `spoken`: "Wakes tomorrow 9:00 AM"), else when it last moved.
 */
export function meta(row: SessionSummary, unread: boolean, now: number, spoken = false): string {
    if (row.woke && row.status !== "waiting" && row.status !== "running" && !unread) return "Woke";
    if (isSnoozed(row)) return spoken ? `Wakes ${wakeTime(row.snoozedUntil!, now, true)}` : wakeTime(row.snoozedUntil!, now);
    return ago(row.updatedAt, now);
}
