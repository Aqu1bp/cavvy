import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

type Phone = ReturnType<typeof startPhone>;
type Message = { id: number; text: string; up?: boolean; down?: boolean; hint: string; joining?: boolean; action?: string };

async function inQueue(check: (phone: Phone, id: string, messages: () => Message[], machine: Awaited<ReturnType<typeof startMachine>>) => Promise<void>) {
    const m = await startMachine({ older: 1, archived: 0 }, { keepOpen: true });
    const id = m.older[0]!;
    const { saveQueue } = await import("../src/agent/queue-store");
    const { findSessionAnywhere } = await import("../src/agent/session");
    saveQueue(findSessionAnywhere(id)!, id, [
        { mode: "queue", text: "same" },
        { mode: "queue", text: "same", attachments: [{ type: "image", mediaType: "image/png", data: "AA==" }] },
        { mode: "queue", text: "third" },
        { mode: "queue", text: "fourth" },
    ]);
    const p = startPhone(m);
    const messages = () => p.views.get("session")?.queue;
    try {
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "toasts", "toasts", "{}");
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => messages()?.length === 4);
        p.tell("open", "box", "box", JSON.stringify({ id }));
        await check(p, id, messages, m);
    } finally {
        p.end();
        await m.stop();
    }
}

test("Up next edits only the chosen duplicate, keeping attachments and later typing, then sends the other", () =>
    inQueue(async (p, id, rows) => {
        const [one, two, three, four] = rows();
        expect(rows().map((q) => q.text)).toEqual(["same", "same", "third", "fourth"]);
        expect(rows().every((q) => Number.isInteger(q.id))).toBe(true);
        expect(new Set(rows().map((q) => q.id)).size).toBe(4);
        await p.run("typed", { id, text: "still writing" });
        await p.run("queueEdit", { id, queue: two!.id, edit: true });
        await until(() => rows().length === 3 && p.views.get("box")?.text.includes("same"));
        expect(p.views.get("box").text).toBe("same\nstill writing");
        expect(p.views.get("box").attachments).toHaveLength(1);
        expect(rows().map((q) => q.id)).toEqual([one!.id, three!.id, four!.id]);
        await p.run("queueEdit", { id, queue: two!.id });
        await until(() => p.views.get("toasts").some((t: any) => t.text === "Already sent"));
        expect(rows().map((q) => q.id)).toEqual([one!.id, three!.id, four!.id]);
        expect(rows()[0]?.action).toBe("Send now");
        await p.run("queueNow", { id, queue: one!.id });
        await until(() => rows().length === 2 && !p.views.get("session").busy);
        expect(rows().map((q) => q.id)).toEqual([three!.id, four!.id]);
    }), 30_000);

test("Up next moves by id and direction, even after the list changed under the menu", () =>
    inQueue(async (p, id, rows, m) => {
        const ids = () => rows().map((q) => q.id);
        const [one, two, three, four] = ids();
        const calls: object[] = [];
        const handle = m.engine.handle;
        m.engine.handle = async (client, name, params) => {
            if (name === "session.moveQueued") calls.push(params);
            return handle.call(m.engine, client, name, params);
        };
        expect(rows().map((q) => [!!q.up, !!q.down])).toEqual([[false, true], [true, true], [true, true], [true, false]]);
        await p.run("queueEdit", { id, queue: one });
        await until(() => rows().length === 3);
        await p.run("queueMove", { id, queue: three, direction: "up" });
        await until(() => rows()[0]?.id === three);
        expect(ids()).toEqual([three, two, four]);
        await p.run("queueMove", { id, queue: three, direction: "up" });
        await p.run("queueMove", { id, queue: one, direction: "down" });
        await p.run("queueMove", { id, queue: three, direction: "down" });
        await until(() => rows()[1]?.id === three);
        expect(ids()).toEqual([two, three, four]);
        expect(calls).toEqual([{ id, queueId: three, to: 0 }, { id, queueId: three, to: 1 }]);
    }), 30_000);

test("a queued steer joins the running turn and leaves the other messages held", () =>
    inQueue(async (p, id, rows, m) => {
        const target = rows()[2]!.id;
        await m.handle("session.send", { id, text: "demo" });
        await until(() => p.views.get("session")?.card && rows()[2]?.action === "Steer");
        await p.run("queueNow", { id, queue: target });
        await until(() => rows()[2]?.joining);
        expect(rows().filter((r) => r.joining).map((r) => r.id)).toEqual([target]);
        expect(rows().map((r) => r.hint)).toEqual(["Held", "Held", "Next step", "Held"]);
        await m.handle("session.interrupt", { id });
    }), 30_000);

test("an edit returned after switching belongs to the original draft", () =>
    inQueue(async (p, id, rows, m) => {
        const taken = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        const handle = m.engine.handle;
        m.engine.handle = async (client, name, params) => {
            const result = await handle.call(m.engine, client, name, params);
            if (name === "session.dequeue") {
                taken.resolve();
                await release.promise;
            }
            return result;
        };
        const edit = p.run("queueEdit", { id, queue: rows()[2]!.id, edit: true });
        await taken.promise;
        try {
            await p.run("typed", { id, text: "just typed" });
            p.tell("open", "other", "box", JSON.stringify({ id: m.session }));
            await p.run("activate", { id: m.session });
            await p.run("typed", { id: m.session, text: "another chat" });
        } finally {
            release.resolve();
        }
        await edit;
        await until(() => p.views.get("box")?.text === "third\njust typed");
        expect(p.views.get("other").text).toBe("another chat");
    }), 30_000);

test("editing a queued duplicate behind a request keeps its image out of the reply", () =>
    inQueue(async (p, id, rows, m) => {
        const box = () => p.views.get("box");
        await m.handle("session.send", { id, text: "demo" });
        await until(() => box()?.answering);
        const ask = box().answering.id;
        await p.run("typed", { id, ask, draft: box().draft, text: "unsent notes" });
        await p.run("queueEdit", { id, queue: rows()[1]!.id, edit: true });
        await until(() => rows().length === 3 && box().text === "unsent notes");
        expect(box().attachments).toHaveLength(0);
        expect(rows()[0]?.text).toBe("same");
        for (const row of rows()) await p.run("queueEdit", { id, queue: row.id });
        await until(() => rows().length === 0);
        expect(box().answering.send).toBe("Deny, with this");
        await m.handle("session.respond", { id, interactionId: ask, response: { kind: "permission", choice: "no" } });
        await until(() => !box().answering);
        expect(box().text).toBe("same\n\nunsent notes");
        expect(box().attachments).toHaveLength(1);
    }), 30_000);
