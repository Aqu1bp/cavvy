import { stepTarget } from "../../../src/agent/queue";
import { handleFor, receiveDraft, rpc, toast } from "./app";

// A row keeps its numeric id across reorders, including while its menu is open.
export async function sendQueuedNow(id: string, queueId: number) {
    const r = await rpc.call("session.sendQueuedNow", { id, queueId });
    if (!r.sent) toast("Already sent", "info");
}

export async function takeQueued(id: string, queueId: number, edit: boolean) {
    const r = await rpc.call("session.dequeue", { id, queueId, edit });
    if (!r.removed) toast("Already sent", "info");
    else if (edit) receiveDraft(id, { text: r.text ?? "", images: r.images, files: r.files });
}

/** A drag has a destination. A step from a menu is relative to the latest list. */
export async function moveQueued(id: string, queueId: number, target: number | "up" | "down") {
    let to: number;
    if (typeof target === "number") to = target;
    else {
        const ids = handleFor(id)?.view.state.queueIds;
        if (!ids || (target !== "up" && target !== "down")) return false;
        const from = ids.indexOf(queueId);
        if (from < 0) toast("Already sent", "info");
        const step = stepTarget(from, target, ids.length);
        if (step === undefined) return false;
        to = step;
    }
    const r = await rpc.call("session.moveQueued", { id, queueId, to });
    if (!r.moved) toast("Already sent", "info");
    return r.moved;
}
