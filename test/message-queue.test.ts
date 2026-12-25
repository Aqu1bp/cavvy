// The queue keeps its order across failed saves and restarts.
import { expect, test } from "bun:test";
import { renameSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { MessageQueue } = await import("../src/server/message-queue");

test("moves apply in memory even when saving fails, and the next save keeps that order", () => {
    const dir = tempDir();
    const session = { path: join(dir, "session"), meta: { id: "one" }, persisted: true, accountId: () => "default" };
    const seen: string[] = [];
    const host: ConstructorParameters<typeof MessageQueue>[0] = {
        session,
        provider: () => undefined,
        waits: () => undefined,
        setState: ({ queued }) => seen.push(queued.join(" ")),
        warn: (text) => seen.push(text),
    };
    const queue = new MessageQueue(host);
    const a = queue.add({ text: "a", mode: "queue" });
    const b = queue.add({ text: "b", mode: "queue" });
    const c = queue.add({ text: "c", mode: "steer" });
    expect(queue.moveQueued(c.id, -1)).toBe(true);
    expect(queue.nextQueued()).toBe(c);
    renameSync(join(dir, "queue"), join(dir, "old"));
    writeFileSync(join(dir, "queue"), "blocked");
    expect(queue.moveQueued(c.id, 99)).toBe(true);
    expect(queue.moveQueued(a.id, 1)).toBe(true);
    expect(seen).toEqual(["a", "a b", "a b c", "c a b", "a b c", "Couldn’t save queue changes.", "b a c"]);
    expect(queue.items).toEqual([b, a, c]);
    renameSync(join(dir, "queue"), join(dir, "blocker"));
    expect(queue.dequeue(a.id)).toBe(a);
    expect(queue.moveQueued(a.id, 0)).toBe(false);
    const reopened = new MessageQueue(host);
    const state = {};
    reopened.restore(state);
    expect(state).toMatchObject({ queued: ["b", "c"], queuedModes: ["held", "held"] });
    expect(reopened.nextQueued()).toBeUndefined();
    reopened.sendNow(reopened.items[1]!, true);
    expect(reopened.nextQueued()?.text).toBe("c");
});
