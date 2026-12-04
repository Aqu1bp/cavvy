// What the session list shows: every session, or only those in one state, or
// on one machine. Set from its filter pills and a machine's sheet.

import type { Row } from "../state/app";
import { Store } from "../state/store";

export type StatusFilter = "all" | "waiting" | "running" | "unread" | "settled";

export const STATUS_FILTERS: { id: StatusFilter; label: string; has: (r: Row, unread: boolean) => boolean }[] = [
    { id: "all", label: "All sessions", has: () => true },
    { id: "waiting", label: "Needs you", has: (r) => r.status === "waiting" },
    { id: "running", label: "Working", has: (r) => r.status === "running" },
    { id: "unread", label: "Unread", has: (_r, unread) => unread },
    { id: "settled", label: "Settled", has: (r) => r.settled },
];

export const listFilter = new Store<{ status: StatusFilter; machineId?: string }>({ status: "all" });
