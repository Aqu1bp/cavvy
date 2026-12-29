import { createStore } from "solid-js/store";
import { scheduleControls, type ScheduleAction, type ScheduleInfo } from "../../../src/agent/schedule-info";
import { handleFor, reportError, rpc, toast } from "./app";

// A limit card and a schedule can offer the same action. Use the same slot
// for adding and cancelling the continuation, even while the card changes.
const [pending, setPending] = createStore<Record<string, true | undefined>>({});
const key = (id: string, job?: ScheduleInfo) => `${id}\0${job && job.kind !== "resume" ? job.id : ""}`;
export const scheduleBusy = (id: string, job?: ScheduleInfo) => Boolean(pending[key(id, job)]);

async function submit(k: string, send: () => Promise<unknown>) {
    if (pending[k]) return;
    setPending(k, true);
    try {
        await send();
    } catch (err) {
        reportError(err);
    } finally {
        setPending(k, undefined);
    }
}

export function continueAfterLimit(id: string) {
    return submit(key(id), () => rpc.call("session.resumeAfterLimit", { id }));
}

export function changeSchedule(id: string, scheduleId: string, action: ScheduleAction) {
    const job = handleFor(id)?.view.state.schedules?.find((s) => s.id === scheduleId);
    const finished = () => toast("That schedule has already finished", "info");
    if (!job) {
        finished();
        return;
    }
    // A phone menu can outlive the state it was drawn for.
    const controls = scheduleControls(job);
    if (action === "run" && !controls.canRun) return;
    if (action !== "run" && action !== "delete" && (!controls.toggle || action !== controls.toggle)) return;
    return submit(key(id, job), async () => {
        const result = await rpc.call("session.schedule", { id, scheduleId, action });
        if (!result.found) finished();
    });
}
