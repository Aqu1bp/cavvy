import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

const providers = ["one", "two"].map((id) => ({
    id, name: id.toUpperCase(), kind: "openai", configured: true, requiresKey: true, masked: "old…0000",
}));

async function fixture() {
    const m = await startMachine();
    const runs: { method: string; params: any }[] = [];
    const handle = m.engine.handle;
    const finish = Promise.withResolvers<void>();
    let refuse = false;
    m.engine.handle = async (client, method, params) => {
        if (method === "providers.list") return providers;
        if (method === "providers.setKey" || method === "providers.removeKey") {
            runs.push({ method, params });
            await finish.promise;
            if (refuse) throw new Error("Can't use that key");
            if (method === "providers.removeKey") return { reset: ["model"] };
            return { provider: (params as any).provider ?? "one", masked: "mock…1111", warning: "Check the provider" };
        }
        return handle.call(m.engine, client, method, params);
    };
    const p = startPhone(m);
    const row = (id: string, page = "keys") => p.views.get(page)?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === id);
    const show = async (id?: string, page = "keys") => {
        p.tell("open", page, id ? "page:provider" : "page:providers", JSON.stringify({ key: "Mac", id }));
        await until(() => row(id ? "new" : "paste", page));
    };
    const send = (row: any, extra?: object) => p.run(row.do[0], { ...row.do[1], ...extra });
    const toasts = () => p.views.get("toasts").map((t: any) => t.text).join("\n");
    p.tell("open", "toasts", "toasts", "{}");
    await until(() => p.views.get("list")?.rows.length);
    return {
        runs, show, row, send, toasts, finish, refuse: () => { refuse = true; }, close: () => p.tell("close", "keys"),
        async end() { finish.resolve(); p.end(); await m.stop(); },
    };
}

for (const quick of [true, false]) {
    const field = quick ? "paste" : "new";
    const action = quick ? "add" : "save";
    test(`a delayed phone ${quick ? "quick add" : "provider key save"} submits once and keeps a later edit`, async () => {
        const { runs, show, row, send, toasts, finish, end } = await fixture();
        try {
            await show(quick ? undefined : "one");
            await send(row(field), { text: "draft-one", edit: 1 });
            const tap = row(action);
            const pending = send(tap);
            await until(() => runs.length > 0);
            const duplicate = send(tap);
            const blocked = row(field).off;
            await send(row(field), { text: "draft-two", edit: 2 });
            finish.resolve();
            await Promise.all([pending, duplicate]);
            expect(runs).toEqual([{ method: "providers.setKey", params: quick ? { key: "draft-one" } : { key: "draft-one", provider: "one" } }]);
            expect(row(field).value).toBe("draft-two");
            expect(row(field).ack).toBe(2);
            expect(blocked).toBe(true);
            expect(row(action).off).toBeFalsy();
            expect(toasts()).toContain("mock…1111");
            expect(toasts()).toContain("Check the provider");
            expect(toasts()).not.toContain("draft-one");
            await send(row(action));
            expect(runs).toHaveLength(2);
            expect(row(field).value).toBe("");
            await send(tap);
            expect(runs).toHaveLength(2);
        } finally { await end(); }
    }, 15_000);
}

test("phone key edits, saves and confirmations belong to the page that drew them", async () => {
    const { runs, show, row, send, toasts, close, finish, end } = await fixture();
    try {
        await show("one");
        const edit = row("new"), save = row("save"), remove = row("off");
        await show("two", "second");
        await send(edit, { text: "for-one" });
        await send(row("new", "second"), { text: "for-two" });
        finish.resolve();
        await send(save);
        expect(runs).toEqual([{ method: "providers.setKey", params: { key: "for-one", provider: "one" } }]);
        expect(row("new", "second").value).toBe("for-two");
        close();
        for (const r of [edit, save, remove]) await expect(send(r, { text: "late" })).rejects.toMatchObject({ message: expect.stringContaining("no action") });
        expect(runs).toHaveLength(1);
        await send(row("off", "second"));
        expect(runs.at(-1)).toEqual({ method: "providers.removeKey", params: { provider: "two" } });
        expect(toasts()).toContain("Removed the TWO key");
        expect(toasts()).toContain("Default model is now Automatic");
    } finally { await end(); }
}, 15_000);

test("a refused key stays editable and a late failure is reported after leaving the page", async () => {
    for (const leave of [true, false]) {
        const { show, row, send, toasts, close, refuse, runs, finish, end } = await fixture();
        try {
            refuse();
            await show("one");
            await send(row("new"), { text: "first" });
            const action = send(row("save"));
            await until(() => runs.length > 0);
            if (leave) {
                close();
                await show("two");
                await send(row("new"), { text: "second" });
            }
            finish.resolve();
            await action;
            expect(row("new").value).toBe(leave ? "second" : "first");
            expect(row("save").off).toBeFalsy();
            if (leave) {
                expect(toasts()).toContain("Can't use that key");
                expect(row("error")).toBeUndefined();
            } else {
                expect(row("error").label).toContain("Can't use that key");
                expect(toasts()).not.toContain("Can't use that key");
            }
        } finally { await end(); }
    }
}, 20_000);
