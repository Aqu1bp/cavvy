// The UI log keeps completed steps and drops work a retry took back.
import { expect, test } from "bun:test";
import type { SessionState, Turn } from "../src/server/protocol";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { Session } = await import("../src/agent/session");
const { UiLog } = await import("../src/server/history");
const { TurnRecords } = await import("../src/server/turn-records");

function fixture() {
    const session = Session.create(tempDir(), { persist: false });
    const ui = new UiLog(session.path, session.meta.id, false);
    const turn: Turn = { id: "turn", status: "running", pos: { seg: 0, index: 0 }, blocks: [] };
    const view = { state: {} as SessionState, turns: [turn], agents: [] };
    const records = new TurnRecords({
        session, ui, view: () => view, segment: () => 0, mode: () => "default", effort: () => undefined,
        estimatedContext: () => 10, streaming: () => true, agentText: () => undefined,
    });
    return { session, ui, records, turn };
}

test("closing keeps the partial reply, a retry removes it even after the logged steps were released", () => {
    const { session, ui, records, turn } = fixture();
    try {
        session.push({ role: "user", content: [{ type: "text", text: "test" }] });
        records.start(0, 1);
        records.noteBackend(turn.id);
        records.notePrompt();
        const block = { t: "text", id: "reply", text: "unfinished" } as const;
        turn.blocks.push(block);
        records.noteStep({ op: "block", turnId: turn.id, block });
        records.syncSteps();
        expect(ui.steps.size).toBe(0);
        records.syncSteps(true);
        expect(ui.steps.get("0:0")?.blocks).toEqual([block]);
        records.forgetSteps(turn.id);
        records.dropUnlogged(turn.id, block.id);
        expect(ui.steps.get("0:0")?.blocks).toEqual([]);
    } finally {
        ui.close();
    }
});

test("rewind forgets later usage and compaction forgets the earlier measurements too", () => {
    const { session, ui, records } = fixture();
    try {
        const prompt = () => session.push({ role: "user", content: [{ type: "text", text: "test" }] });
        prompt();
        records.context(100);
        prompt();
        records.context(200);
        session.rewind(1);
        expect(records.contextRewound()).toBe(100);
        prompt();
        expect(records.contextRewound()).toBe(10);
        session.rewind(1);
        records.compacted();
        expect(records.contextRewound()).toBe(10);
    } finally {
        ui.close();
    }
});
