import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { SessionOp } from "../src/server/protocol";
import { steering } from "../scripts/native-search/steering";

type Updates = (ops: SessionOp[]) => void;

async function inChat(check: (p: ReturnType<typeof startPhone>, id: string, update: Updates) => Promise<void>) {
    const machine = await startMachine();
    const p = startPhone(machine);
    try {
        const id = machine.session, session = () => p.views.get("session");
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => session()?.turns?.length && !session().busy);
        const socket = [...p.sockets].find(([, w]) => !w.watch && !w.lane)![0];
        let seq = 10_000;
        const update = (ops: SessionOp[]) => p.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, ops, seq: ++seq } }));
        await check(p, id, update);
    } finally {
        p.end();
        await machine.stop();
    }
}

test("steering carries the work, and only a live tool takes over the activity label", () =>
    inChat(async (p, id, update) => {
        const session = () => p.views.get("session");
        const s = steering(40);
        update(s.reset);
        await until(() => session()?.turns?.length === 40);
        for (const turn of session().turns) p.tell("open", turn, "turn", JSON.stringify({ session: id, turn }));
        const line = (turn = s.last) => p.views.get(turn)?.rows.find((r: any) => r.k === "live");
        update(s.thought(1));
        await until(() => line()?.detail === "Thinking step 1");
        const prev = p.views.get(s.previous);
        update(s.thought(2));
        await until(() => line()?.detail === "Thinking step 2");
        expect(p.views.get(s.previous)).toBe(prev);
        update(s.steer);
        await until(() => session().held?.includes(s.previous));
        expect(line().label).toBe(s.label);
        // Swift can replace the session before its individual turns close.
        p.tell("open", "other", "turn", JSON.stringify({ session: id, turn: s.last }));
        p.tell("close", "session");
        update(s.tool);
        await until(() => line()?.label === "Working");
        expect(line("other").label).toBe("Working");
        p.tell("close", s.last);
        update(s.done);
        await until(() => line("other")?.label === s.label);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        expect(session().held).toEqual([s.previous]);
        update(s.finish);
        await until(() => !session().busy);
        expect(session().held).toEqual([]);
        expect(line("other")).toBeUndefined();
    }), 30_000);

test("the phone moves the caret and the thought step with the active block", () =>
    inChat(async (p, id, update) => {
        const { last, reset, thought } = steering(2);
        const rows = () => p.views.get(last)?.rows ?? [];
        const line = () => rows().find((r: any) => r.k === "live");
        const row = (key: string) => rows().find((r: any) => r.id === key);
        const text = (key: string): SessionOp => ({ op: "block", turnId: last, block: { t: "text", id: key, text: key } });
        const activity = (label: string): SessionOp => ({ op: "state", patch: { activity: { label, since: 1 } } });
        update(reset);
        await until(() => p.views.get("session")?.turns.includes(last));
        p.tell("open", last, "turn", JSON.stringify({ session: id, turn: last }));
        update(thought(1));
        await until(() => line()?.detail === "Thinking step 1");
        expect(line().step).toBe("thought");
        expect(row("thought")).toBeUndefined();
        p.tell("open", "detail", "step", JSON.stringify({ session: id, ids: [line().step] }));
        const detail = () => p.views.get("detail");
        await until(() => detail()?.live);
        update(thought(2));
        await until(() => detail()?.parts?.[0]?.text?.endsWith("Thinking step 2"));
        update([{ op: "block.patch", turnId: last, blockId: "thought", patch: { durationMs: 0 } }]);
        await until(() => row("thought")?.opens);
        expect(detail().live).toBeUndefined();
        expect(line().label).toBe("Thinking");
        expect(line().step).toBeUndefined();
        update([text("first"), activity("Writing")]);
        await until(() => row("first")?.writing);
        expect(line()).toBeUndefined();
        update([{ op: "block", turnId: last, block: { id: "note", t: "notice", level: "info", text: "Note" } }]);
        await until(() => row("note"));
        expect(row("first").writing).toBe(true);
        update([{ op: "block", turnId: last, block: { id: "call", t: "tool", name: "Read", title: "Read", status: "ok" } }]);
        await until(() => row("first") && !row("first").writing);
        update([text("second")]);
        await until(() => row("second")?.writing);
        expect(row("first").writing).toBeUndefined();
        update([activity("Thinking")]);
        await until(() => line()?.label === "Thinking" && !row("second").writing);
        expect(line().step).toBeUndefined();
    }), 30_000);
