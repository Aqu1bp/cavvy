import { expect, test } from "bun:test";
import type { SessionOp, Turn } from "../src/server/protocol";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("Copy response includes narration and text before a stop, and stays off an empty limit card", async () => {
    const m = await startMachine(), p = startPhone(m);
    try {
        const id = m.session;
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        const page = () => p.views.get("session");
        await until(() => page()?.turns?.length && !page().busy);
        const socket = [...p.sockets].find(([, w]) => !w.watch && !w.lane)![0];
        let seq = 10_000;
        const update = (...ops: SessionOp[]) => p.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, ops, seq: ++seq } }));
        const question = { text: "Do not copy the prompt" };
        const turns: Turn[] = [
            { id: "older", prompt: question, status: "done", blocks: [{ t: "text", id: "a", text: "Earlier." }] },
            { id: "blank", prompt: question, status: "done", blocks: [{ t: "text", id: "b", text: " \n " }] },
            {
                id: "latest", prompt: question, status: "running", blocks: [
                    { t: "text", id: "c", text: "Looking…" },
                    { t: "thinking", id: "d", text: "Thought" },
                    { t: "tool", id: "e", name: "Read", title: "Read", status: "ok" },
                    { t: "notice", id: "f", level: "info", text: "Notice" },
                    { t: "text", id: "g", text: "  Found " },
                ],
            },
        ];
        update({ op: "reset", turns }, { op: "state", patch: { busy: true } });
        await until(() => page().turns.includes("latest"));
        for (const { id: turn } of turns) p.tell("open", turn, "turn", JSON.stringify({ session: id, turn }));
        const copy = (key: string) => p.views.get(key)?.rows.find((row: any) => row.k === "foot")?.copy;
        await until(() => copy("older") && p.views.has("blank") && p.views.has("latest"));
        expect(copy("blank")).toBeUndefined();
        expect(copy("latest")).toBeUndefined();
        update(
            { op: "append", turnId: "latest", blockId: "g", field: "text", text: "it.\n" },
            { op: "turn.patch", turnId: "latest", patch: { status: "aborted" } },
            { op: "state", patch: { busy: false } },
        );
        await until(() => copy("latest"));
        for (const turn of ["latest", "older"]) await p.run("copyReply", { session: id, turn });
        expect(p.copied).toEqual(["Looking…\n\n  Found it.\n", "Earlier."]);
        const row = (key: string) => p.views.get("latest")?.rows.find((r: any) => r.k === key);
        expect(row("end")?.text).toBe("Stopped");
        const limit = { provider: "test", name: "Test", accountId: "test" };
        update(
            { op: "turn.patch", turnId: "latest", patch: { status: "error", endedAt: 1000 } },
            { op: "block", turnId: "latest", block: { id: "card", t: "notice", level: "error", text: "Limit", limit } },
        );
        await until(() => !row("end") && row("foot")?.time);
        expect(copy("latest")).toBe(true);
        update(
            { op: "block.patch", turnId: "latest", blockId: "c", patch: { text: "" } },
            { op: "block.patch", turnId: "latest", blockId: "g", patch: { text: "  " } },
        );
        await until(() => !row("foot"));
        expect(row("end")).toBeUndefined();
        update({ op: "block.remove", turnId: "latest", blockId: "card" });
        await until(() => row("end") && row("foot"));
        expect(row("end").text).toBe("Stopped with an error");
        expect(copy("latest")).toBeUndefined();
    } finally {
        p.end();
        await m.stop();
    }
});
