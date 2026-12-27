import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { SessionOp } from "../src/server/protocol";
import { steering } from "../scripts/native-search/steering";

test("steering carries the work, and only a live tool takes over the activity label", async () => {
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
    } finally {
        p.end();
        await machine.stop();
    }
}, 30_000);
