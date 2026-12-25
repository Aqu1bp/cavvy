// A goal command may stop a turn or remove queued goals without dropping ordinary messages.
import { expect, test } from "bun:test";
import type { SessionState } from "../src/server/protocol";
import type { Queued } from "../src/server/message-queue";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { SessionGoal } = await import("../src/server/session-goal");
const { Session } = await import("../src/agent/session");

function fixture(items: Queued[] = []) {
    const notices: string[] = [];
    const interrupts: boolean[] = [];
    const state = {} as SessionState;
    const goals = new SessionGoal({
        session: Session.create(tempDir(), { persist: false }),
        queue: { items, remove: (drop) => { for (const q of drop) items.splice(items.indexOf(q), 1); } },
        agent: () => undefined, model: () => ({ provider: "codex", id: "test" }), smallModel: () => undefined,
        ready: async () => {}, closed: () => false, busy: () => true, idle: () => false, backgroundRunning: () => 0,
        complete: async () => "", notice: (text) => notices.push(text), alert() {}, startTurn: async () => {},
        setState: (patch) => Object.assign(state, patch), setStatus() {}, activity() {},
        interrupt: (o) => interrupts.push(o.queueBack), nextQueued: () => items[0],
    }, state, false);
    return { goals, notices, state, interrupts };
}

test("a native pause is sent once after the stop and completion is announced only once", () => {
    const { goals, notices, state, interrupts } = fixture();
    try {
        const goal = { provider: "codex", status: "active", condition: "tests pass", since: 1 } as const;
        goals.native.reported(goal);
        expect(state.goal?.condition).toBe("tests pass");
        expect(goals.nativeGoalCommand("/goal pause", "pause")).toBe(true);
        expect(interrupts).toEqual([true]);
        expect(goals.takeAfterStop()).toBe("/goal pause");
        expect(goals.takeAfterStop()).toBeUndefined();
        goals.native.reported({ ...goal, status: "complete" });
        goals.native.reported({ ...goal, status: "complete" });
        expect(state.goal).toBeUndefined();
        expect(notices).toHaveLength(1);
    } finally {
        goals.dispose();
    }
});

test("an invalid clear leaves the queue intact, a valid clear keeps literal messages", async () => {
    const items: Queued[] = [{ id: 1, mode: "queue", text: "/goal tests pass" }, { id: 2, mode: "queue", text: "/goal tests pass", literal: true }];
    const { goals } = fixture(items);
    try {
        await expect(goals.goalCommand("clear", [{ type: "image", data: "", mediaType: "image/png" }])).rejects.toThrow("takes attachments");
        expect(items).toHaveLength(2);
        await goals.goalCommand("clear");
        expect(items.map((q) => q.id)).toEqual([2]);
    } finally {
        goals.dispose();
    }
});
