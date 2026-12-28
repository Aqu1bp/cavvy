// Session menu actions shared by the sidebar and phone. The desktop loads
// them with the menu, or when the user asks for a title from the header.
import { batch } from "solid-js";
import { snoozeBlocked, snoozeTimeProblem } from "../../../src/server/snooze-rules";
import { wakeTime } from "../lib/format";
import { sessionCount } from "../lib/rail-select";
import { app, handleFor, reportError, rowOf, rpc, setApp, toast } from "./app";
import { eachSession, rename } from "./actions";
import { unselect } from "./sidebar";
import { freeRail } from "./ui";

export const activeSummary = (id: string) => app.sessions.find((s) => s.id === id);

/** A request can arrive on the open session before the sidebar gets its new row. */
export function snoozeProblem(id: string, row = rowOf(id)) {
    return snoozeBlocked(row?.status, row?.archived) ?? snoozeBlocked(handleFor(id)?.view.state.status);
}

function setUntil(ids: readonly string[], until: (id: string) => number | undefined) {
    batch(() => {
        freeRail();
        for (const id of ids) setApp("sessions", (s) => s.id === id, "snoozedUntil", until(id));
    });
}

interface SnoozeChange {
    before: number | undefined;
    sent?: Promise<number | undefined>;
    error?: unknown;
}
const pendingSnoozes = new Map<string, SnoozeChange>();

/** The rows move immediately, even those still waiting for a free worker.
 * A newer choice replaces a queued one. For a write already sent, wait for
 * its result so Undo and rollback use the last time the server accepted. */
async function changeSnooze(ids: readonly string[], until: (id: string) => number | undefined) {
    const changes = new Map<string, SnoozeChange>();
    for (const id of ids) {
        const previous = pendingSnoozes.get(id);
        const change = previous ? { before: previous.before, sent: previous.sent } : { before: activeSummary(id)?.snoozedUntil };
        changes.set(id, change);
        pendingSnoozes.set(id, change);
    }
    const current = (id: string) => pendingSnoozes.get(id) === changes.get(id);
    setUntil(ids, until);
    const result = await eachSession(ids, async (id) => {
        if (!current(id)) return;
        const change = changes.get(id)!;
        if (change.sent) {
            change.before = await change.sent;
            if (!current(id)) return;
        }
        const at = until(id);
        const send = rpc.call("session.snooze", { id, until: at ?? null });
        change.sent = send.then(() => at, (error) => {
            change.error = error;
            return change.before;
        });
        await send;
    });
    const done = result.done.filter(current);
    const failed = result.failed.filter(current);
    for (const id of ids) if (current(id)) pendingSnoozes.delete(id);
    const before = (id: string) => changes.get(id)?.before;
    if (failed.length) setUntil(failed, before);
    // The first rejection in the batch may belong to a replaced choice.
    const error = failed.length ? changes.get(failed[0]!)?.error : undefined;
    return { done, failed, error, before };
}

/** Snoozed until `at`; the toast's Undo puts back what each was before (awake, or snoozed until another time). */
export async function snoozeSessions(ids: readonly string[], at: number) {
    const wrong = snoozeTimeProblem(at, Date.now());
    if (wrong) {
        reportError(new Error(wrong));
        return false;
    }
    for (const id of ids) {
        const blocked = snoozeProblem(id);
        if (blocked) {
            reportError(new Error(blocked));
            return false;
        }
    }
    const r = await changeSnooze(ids, () => at);
    if (r.failed.length) reportError(r.error);
    if (!r.done.length) return false;
    unselect(r.done);
    let left = r.done;
    toast(r.done.length === 1 ? `Snoozed until ${wakeTime(at, Date.now(), true)}` : `${sessionCount(r.done.length)} snoozed`, "info", {
        label: "Undo",
        run: async () => {
            // One whose old time has passed meanwhile is just woken.
            const was = (id: string) => {
                const t = r.before(id);
                return t !== undefined && t > Date.now() ? t : undefined;
            };
            // An older Undo must leave any newer snooze or wake alone.
            const back = await changeSnooze(left.filter((id) => activeSummary(id)?.snoozedUntil === at), was);
            if (back.failed.length) {
                // Retry only the sessions whose Undo has not succeeded yet.
                left = back.failed;
                throw back.error;
            }
        },
    });
    return true;
}

/** Back in the list now. */
export async function wakeSessions(ids: readonly string[]) {
    const r = await changeSnooze(ids, () => undefined);
    if (r.failed.length) reportError(r.error);
    unselect(r.done);
}

/** Sessions being named again: a second click meanwhile does nothing. */
const naming = new Set<string>();

/**
 * Named again by the small model from the conversation so far (the row's menu, or the title bar's). Undo puts the old
 * title back; a failure leaves it as it was and says why.
 */
export async function regenerateTitle(id: string) {
    if (naming.has(id)) return;
    naming.add(id);
    const before = rowOf(id)?.title ?? handleFor(id)?.view.state.title;
    let title: string;
    try {
        ({ title } = await rpc.call("session.regenerateTitle", { id }));
    } catch (e) {
        // The server says why: nothing to name it after yet, no model that can, or that it couldn't.
        return void toast((e instanceof Error && e.message) || "Couldn't make a title.", "warn");
    } finally {
        naming.delete(id);
    }
    // The model came back with the title it has: nothing to undo.
    if (title === before) return void toast("Title unchanged", "info");
    toast("Title regenerated", "info", before ? { label: "Undo", run: () => rename(id, before) } : undefined);
}

/** Never settled by itself when it's been idle (Settings → General), or as any other again. */
export async function neverSettle(id: string, on: boolean) {
    const before = activeSummary(id)?.neverSettle;
    setApp("sessions", (s) => s.id === id, "neverSettle", on || undefined);
    await rpc.call("session.neverSettle", { id, on }).catch((e) => {
        setApp("sessions", (s) => s.id === id, "neverSettle", before);
        reportError(e);
    });
}
