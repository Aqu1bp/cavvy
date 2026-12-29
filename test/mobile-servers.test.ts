import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

const unknown = { host: "build.example", fingerprints: ["sample (ED25519)", "older"] };
const draft = { name: "build", destination: "dev@build.example", identityFile: "~/sample" };
const clis = [{ product: "Agent", installed: true, signedIn: false }];

async function setup() {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const calls: [string, any][] = [];
    const gate = Promise.withResolvers<void>();
    let refuse: string | undefined;
    const finishing = Promise.withResolvers<void>();
    m.engine.handle = async (client, method, params) => {
        if (method === "servers.add" || method === "servers.setSync" || method === "servers.sync" || method === "servers.check") {
            calls.push([method, params]);
            if (method === "servers.setSync" && refuse === "late") {
                await finishing.promise;
                throw new Error("Sync failed later");
            }
            if (method === refuse) throw new Error("Try later");
            if (method === "servers.add") {
                client.send({ type: "servers.progress", name: "build", text: "Checking", percent: 32 });
                client.send({ type: "servers.progress", name: "other", text: "Another machine" });
                await gate.promise;
                if ((params as any).destination === "bad") return { status: "failed", problem: { message: "Check the address.", detail: "Invalid" } };
                if (!(params as any).trust) return { status: "unknown-host", unknown };
                return { status: "added", name: "build", note: "Added.", left: "older settings" };
            }
            if (method === "servers.sync") return { results: [{ name: "build", ok: true }] };
            if (method === "servers.check") return { clis, service: true, git: true, browser: true, gh: { installed: true } };
            return null;
        }
        return handle.call(m.engine, client, method, params);
    };
    const get = () => p.views.get("form");
    const button = (id: string) => get().buttons.find((r: any) => r.id === id);
    const rows = () => get().sections.flatMap((s: any) => s.rows);
    const run = (r: any, extra?: object) => p.run(r.do[0], { ...r.do[1], ...extra });
    const edit = (id: string, text: string) => run(rows().find((r: any) => r.id === id), { text });
    const open = async (from?: "machine") => {
        p.tell("open", "form", "page:add-server", JSON.stringify({ key: "Mac", from }));
        expect(button("add").off).toBe(true);
        await edit("name", "  build ");
        await edit("to", " dev@build.example ");
        await edit("file", " ~/sample ");
        expect(button("add").off).toBeFalsy();
    };
    const close = () => p.tell("close", "form");
    const end = async () => { gate.resolve(); finishing.resolve(); p.end(); await m.stop(); };
    await until(() => p.views.get("list")?.rows.length);
    return { get, rows, button, calls, open, close, edit, run, gate, finishing, p, refuse: (s: string) => { refuse = s; }, end };
}

test("only the visible setup can add, accept a displayed key and choose to sync", async () => {
    const f = await setup();
    try {
        await f.open("machine");
        const add = f.button("add");
        const pending = f.run(add);
        await until(() => f.rows()?.[0]?.label === "Checking 32%");
        expect(f.calls).toEqual([["servers.add", draft]]);
        const repeat = f.run(add);
        f.gate.resolve();
        await expect(repeat).rejects.toThrow("no action");
        await pending;
        expect(f.get().title).toBe("Trust build.example?");
        expect(f.rows().map((r: any) => [r.label, r.value])).toEqual([["ED25519", "sample"], ["Key", "older"]]);
        const trust = f.button("yes");
        await f.run(f.button("no"));
        await f.run(f.button("add"));
        await expect(f.run(trust)).rejects.toThrow("no action");
        expect(f.calls).toHaveLength(2);
        await f.run(f.button("yes"));
        expect(f.calls[2]).toEqual(["servers.add", { ...draft, trust: unknown.fingerprints }]);
        expect(f.get().title).toBe("Sync build?");
        const sync = f.button("yes");
        await f.run(f.button("no"));
        await expect(f.run(sync)).rejects.toThrow("no action");
        expect(f.calls.slice(3)).toEqual([["servers.setSync", { name: "build", on: false }], ["servers.check", { name: "build" }]]);
        expect(f.get().title).toBe("build is ready");
        expect(f.rows().map((r: any) => r.label)).toEqual(["Added.", "Agent isn't signed in there."]);
        expect(await f.run(f.button("done"))).toEqual({ close: 2 });
    } finally { await f.end(); }
});

test("an address can be fixed and a failed sync or readiness check never asks to add a second time", async () => {
    const f = await setup();
    try {
        f.gate.resolve();
        for (const fail of ["servers.sync", "servers.setSync", "servers.check"]) {
            await f.open();
            await f.edit("to", "bad");
            await f.run(f.button("add"));
            expect(f.rows()[0].label).toBe("Check the address.");
            await f.run(f.button("back"));
            await f.edit("to", draft.destination);
            await f.run(f.button("add"));
            await f.run(f.button("yes"));
            f.refuse(fail);
            const start = f.calls.length;
            await f.run(f.button("yes"));
            expect(f.calls.slice(start).map(([m]) => m)).toEqual(fail === "servers.setSync" ? ["servers.setSync", "servers.check"] : ["servers.setSync", "servers.sync", "servers.check"]);
            expect(f.calls[start]).toEqual(["servers.setSync", { name: "build", on: true }]);
            expect(f.get().title).toBe("build is ready");
            expect(f.rows().map((r: any) => r.label)).toEqual(fail === "servers.check" ? ["Added."] : ["Added. Try later", "Agent isn't signed in there."]);
            expect(await f.run(f.button("done"))).toEqual({ close: 1 });
            f.close();
        }
    } finally { await f.end(); }
});

test("closing setup discards a pending key question and its controls cannot act on a new form", async () => {
    const f = await setup();
    try {
        await f.open();
        const add = f.button("add");
        const sent = f.run(add);
        await until(() => f.calls.length);
        f.close();
        await f.open();
        f.gate.resolve();
        await sent;
        expect(f.get().title).toBe("Add a server");
        await expect(f.run(add)).rejects.toThrow("no action");
        expect(f.calls).toHaveLength(1);
    } finally { await f.end(); }
});

test("a sync failure after closing setup is reported without changing a new form", async () => {
    const f = await setup();
    try {
        f.p.tell("open", "toasts", "toasts", "{}");
        f.gate.resolve();
        await f.open();
        await f.run(f.button("add"));
        await f.run(f.button("yes"));
        f.refuse("late");
        const pending = f.run(f.button("yes"));
        await until(() => f.calls.length === 3);
        f.close();
        await f.open();
        f.finishing.resolve();
        await pending;
        expect(f.get().title).toBe("Add a server");
        expect(f.p.views.get("toasts").some((t: any) => t.text.includes("Sync failed later"))).toBe(true);
        expect(f.calls).toHaveLength(3);
    } finally { await f.end(); }
});

async function menu() {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    let on = false, removed = false, started = false;
    const calls: [string, any][] = [];
    const gate = Promise.withResolvers<void>();
    m.engine.handle = async (client, method, params) => {
        if (method === "servers.list") return { servers: removed ? [] : [{ name: "build", destination: "dev@build.example", behind: true, syncOn: on, rented: true }] };
        if (method === "servers.setSync" || method === "servers.sync" || method === "servers.update" || method === "servers.remove" || method === "servers.restore") {
            calls.push([method, params]);
            if (method === "servers.setSync") on = (params as any).on;
            if (method === "servers.remove") removed = true;
            if (method === "servers.restore") removed = false;
            if (method === "servers.update") {
                await gate.promise;
                if (!(params as any).stop) return { status: "busy", working: 1, waiting: 1 };
                if (!(params as any).trust) return { status: "unknown-host", unknown };
                return { status: "updated" };
            }
            if (method === "servers.sync") {
                if (!started) {
                    started = true;
                    await gate.promise;
                    return { results: [{ name: "build", ok: false, error: "Superseded response" }] };
                }
                return { results: [{ name: "build", ok: true }] };
            }
            return null;
        }
        return handle.call(m.engine, client, method, params);
    };
    const row = () => p.views.get("servers")?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === "build");
    const open = async () => {
        p.tell("open", "servers", "page:servers", JSON.stringify({ key: "Mac" }));
        await until(row);
    };
    const click = (r: any) => p.run(r.do[0], r.do[1] ?? {});
    const notices = () => p.views.get("toasts") as { id: number; text: string; actions: string[] }[];
    const answer = async (label: string) => {
        const t = notices().find((n) => n.actions.includes(label));
        if (!t) throw new Error("Missing action " + label);
        await p.run("toast.do", { id: t.id });
    };
    const end = async () => { gate.resolve(); p.end(); await m.stop(); };
    await until(() => p.views.get("list")?.rows.length);
    p.tell("open", "toasts", "toasts", "{}");
    await open();
    return { row, open, click, calls, notices, answer, gate, end, p };
}

test("a late sync result cannot override a later choice on the phone", async () => {
    const f = await menu();
    try {
        const first = f.click(f.row().more[0]);
        await until(() => f.calls.length === 2);
        // Another list sees the switch turned on while the remote copy is pending.
        await f.open();
        expect(f.row().more[0].label).toBe("Stop syncing");
        await f.click(f.row().more[0]);
        expect(f.notices().some((t) => t.text === "build no longer syncs")).toBe(true);
        f.gate.resolve();
        await first;
        expect(f.calls.filter(([k]) => k === "servers.setSync").map(([, p]) => p.on)).toEqual([true, false]);
        expect(f.notices().some((t) => t.text === "Superseded response")).toBe(false);
    } finally { await f.end(); }
});

test("updating once waits for both the stop decision and the key on the original computer", async () => {
    const f = await menu();
    try {
        const first = f.click(f.row()), second = f.click(f.row());
        await until(() => f.calls.length);
        f.gate.resolve();
        await Promise.all([first, second]);
        expect(f.calls).toHaveLength(1);
        expect(f.notices().map((t) => t.text)).toContain("2 sessions on build would stop");
        await f.answer("Update anyway");
        await until(() => f.calls.length === 2);
        expect(f.calls[1]).toEqual(["servers.update", { name: "build", stop: true }]);
        await until(() => f.notices().some((t) => t.text.includes(unknown.fingerprints[0]!)));
        await f.answer("Trust");
        await until(() => f.notices().some((t) => t.text === "Updated build"));
        expect(f.calls.slice(2)).toEqual([["servers.update", { name: "build", stop: true, trust: unknown.fingerprints }]]);
    } finally { await f.end(); }
});

test("a closed server list can't act on the next one and Undo restores a removed entry", async () => {
    const f = await menu();
    try {
        const old = f.row().more[1];
        await f.open();
        await expect(f.click(old)).rejects.toThrow("no action");
        expect(f.calls).toHaveLength(0);
        await f.click(f.row().more[1]);
        await until(() => !f.row());
        expect(f.notices().map((t) => t.text)).toContain("Removed build. Its server still runs.");
        await f.answer("Undo");
        await until(f.row);
        expect(f.calls).toEqual([["servers.remove", { name: "build" }], ["servers.restore", { name: "build" }]]);
    } finally { await f.end(); }
});

test("removing a server retires a pending update confirmation", async () => {
    const f = await menu();
    try {
        f.gate.resolve();
        await f.click(f.row());
        const question = f.notices().find((t) => t.actions.includes("Update anyway"))!;
        expect(question).toBeTruthy();
        await f.click(f.row().more[1]);
        await until(() => !f.row());
        expect(f.notices().some((t) => t.id === question.id)).toBe(false);
        await f.p.run("toast.do", { id: question.id });
        expect(f.calls.map(([name]) => name)).toEqual(["servers.update", "servers.remove"]);
    } finally { await f.end(); }
});
