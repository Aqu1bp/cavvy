// A session row's state in a word or two, as VoiceOver reads it (SessionRow.tsx).

import type { SessionSummary } from "@shared/protocol";
import { ago } from "../../../gui/src/lib/format";
import { sessionStatus } from "../../../gui/src/lib/session-status";

/** How it stands; at rest, when it last moved, or how it ended while that's not been seen ("Done", "Stopped"). */
export function said(row: SessionSummary, unread: boolean, now: number): string {
    if (row.status !== "idle" || unread) return sessionStatus(row, now)?.text ?? ago(row.updatedAt, now);
    return ago(row.updatedAt, now);
}
