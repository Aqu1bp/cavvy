// What you can do with a message sent while a turn ran, before the turn takes
// it: by its id, so a queue that moved on meanwhile never acts on another one.

import type { FollowUpMode } from "@shared/protocol";
import { say, type OpenSession } from "../state/app";

const GONE = "Already sent";

/** Steer it into the running turn, or (none running) send it now. */
export async function sendQueuedNow(s: OpenSession, queueId: number) {
    try {
        const r = await s.machine.call("session.sendQueuedNow", { id: s.id, queueId });
        if (!r.sent) say(GONE);
    } catch (e) {
        say((e as Error).message || "Couldn't send", "error");
    }
}

/** Back into the box, out of the queue, with its images and files. */
export async function editQueued(s: OpenSession, queueId: number) {
    try {
        const r = await s.machine.call("session.dequeue", { id: s.id, queueId, edit: true });
        if (!r.removed) return say(GONE);
        s.draftBack.set({ text: r.text ?? "", images: r.images, files: r.files, after: false, at: Date.now() });
    } catch (e) {
        say((e as Error).message || "Couldn't edit", "error");
    }
}

/** To place `to` in the queue (0 goes next). */
export async function moveQueued(s: OpenSession, queueId: number, to: number) {
    try {
        const r = await s.machine.call("session.moveQueued", { id: s.id, queueId, to });
        if (!r.moved) say(GONE);
    } catch (e) {
        say((e as Error).message || "Couldn't move it", "error");
    }
}

/** Out of the queue. Undo sends it again the way it was going (at the end of the queue, if there is one). */
export async function removeQueued(s: OpenSession, queueId: number) {
    const st = s.store.get().view?.state;
    const at = st?.queueIds.indexOf(queueId) ?? -1;
    const was: FollowUpMode = st?.queuedModes?.[at] === "steer" || st?.queuedModes === undefined ? "steer" : "queue";
    try {
        const r = await s.machine.call("session.dequeue", { id: s.id, queueId, edit: true });
        if (!r.removed) return say(GONE);
        say("Removed", "info", {
            label: "Undo",
            run: async () => {
                const busy = s.store.get().view?.state.busy;
                await s.machine.call("session.send", {
                    id: s.id,
                    text: r.text ?? "",
                    ...(r.images?.length ? { images: r.images } : {}),
                    ...(r.files?.length ? { files: r.files } : {}),
                    ...(busy ? { mode: was } : {}),
                });
            },
        });
    } catch (e) {
        say((e as Error).message || "Couldn't remove", "error");
    }
}
