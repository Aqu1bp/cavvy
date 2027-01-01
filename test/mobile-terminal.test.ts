import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function terminal() {
    const m = await startMachine();
    const phone = startPhone(m);
    const place = { on: "Mac", cwd: m.cwd };
    const handle = m.engine.handle;
    const calls: { method: string; params: any }[] = [];
    let send!: (event: any) => void;
    let exitCode: number | undefined;
    let waiting: Promise<void> | undefined;
    m.engine.handle = async (client, method, params) => {
        if (!method.startsWith("terminal.")) return handle.call(m.engine, client, method, params);
        send = (event) => client.send(event);
        calls.push({ method, params });
        if (method === "terminal.list") return [];
        if (method === "terminal.open" || method === "terminal.close") await waiting;
        return method === "terminal.attach" ? { id: (params as any).id, cwd: m.cwd, ...(exitCode === undefined ? {} : { exitCode }) } : null;
    };
    const tabs = () => phone.views.get("panel");
    const called = (name: string) => calls.filter((c) => c.method === "terminal." + name).map((c) => c.params);
    try {
        await until(() => phone.views.get("list")?.rows.length);
        phone.tell("open", "panel", "terminals", JSON.stringify(place));
        await until(() => tabs()?.ready);
        const tab = await phone.run("term.add", place);
        await until(() => tabs()?.tabs[0]?.id === tab);
        const act = (name: string, args?: object) => phone.run("term." + name, { tab, ...args });
        return {
            tab, act, called, send: (event: { type: string; exitCode?: number; [k: string]: unknown }) => {
                if (event.type === "terminal.exit") exitCode = event.exitCode;
                send({ id: tab, ...event });
            },
            async barrier() {
                const other = await phone.run("term.add", place);
                send({ type: "terminal.exit", id: other, exitCode: 0 });
                await until(() => tabs()?.tabs[1]?.ended);
            },
            async nextTab() {
                const next = await phone.run("term.add", place);
                await phone.run("term.size", { tab: next, cols: 80, rows: 24 });
                await until(() => called("resize").some((row) => row.id === next));
                return next;
            },
            size: (cols = 80) => act("size", { cols, rows: 24 }),
            row: () => tabs()?.tabs[0],
            printed: () => phone.views.get("term:" + tab),
            hold() {
                let release!: () => void;
                waiting = new Promise<void>((resolve) => (release = resolve));
                return release;
            },
            async end() { phone.end(); await m.stop(); },
        };
    } catch (e) {
        phone.end();
        await m.stop();
        throw e;
    }
}

test("a phone screen replaced before its shell opens waits for it and gets a full replay", async () => {
    const t = await terminal();
    const release = t.hold();
    try {
        await t.size();
        await until(() => t.called("open").length);
        await t.act("hidden");
        await t.size(110);
        await t.act("input", { data: "after showing" });
        release();
        await until(() => t.called("resize").length);
        expect(t.called("open")).toHaveLength(1);
        expect(t.called("attach")).toEqual([{ id: t.tab }]);
        expect(t.called("write")).toEqual([{ id: t.tab, data: "after showing" }]);
        expect(t.called("resize")).toEqual([{ id: t.tab, cols: 110, rows: 24 }]);
    } finally {
        release();
        await t.end();
    }
}, 30_000);

test("a late phone restart cannot create another shell after the user closes the tab", async () => {
    const t = await terminal();
    let release: (() => void) | undefined;
    try {
        await t.size();
        await until(() => t.called("resize").length);
        t.send({ type: "terminal.exit", exitCode: 0 });
        await until(() => t.row()?.ended);
        release = t.hold();
        const pending = t.act("restart");
        await until(() => t.called("close").length);
        await t.act("close");
        release();
        await pending;
        await until(() => !t.row());
        // A round trip on the same socket puts any stray open before this one.
        const next = await t.nextTab();
        expect(t.called("open").map((request) => request.id)).toEqual([t.tab, next]);
        expect(t.printed()).toBeUndefined();
    } finally {
        release?.();
        await t.end();
    }
}, 30_000);


test("a shell that exited while its screen was gone still shows the last output on return", async () => {
    const t = await terminal();
    try {
        await t.size();
        await until(() => t.called("resize").length);
        await t.act("hidden");
        t.send({ type: "terminal.exit", exitCode: 2 });
        await until(() => t.row()?.ended);
        await t.size();
        await t.nextTab();
        expect(t.called("attach")).toEqual([{ id: t.tab }]);
        expect(t.row()?.ended).toBe("Shell exited (2)");
    } finally { await t.end(); }
}, 30_000);

test("a new emulator does not claim earlier output or acknowledge the old screen's drawing", async () => {
    const t = await terminal();
    const release = t.hold();
    try {
        await t.size();
        await until(() => t.called("open").length);
        t.send({ type: "terminal.data", data: "first", pos: 5 });
        const before = await until(() => t.printed());
        await t.act("hidden");
        await t.act("input", { data: "stale" });
        await t.size(300);
        t.send({ type: "terminal.data", data: "second", pos: 11 });
        t.send({ type: "terminal.data", data: "third", pos: 16 });
        // A separate request on this channel cannot overtake the events.
        await t.barrier();
        release();
        await until(() => t.called("resize").length);
        expect(t.called("attach")).toEqual([{ id: t.tab }]);
        t.send({ type: "terminal.data", data: "firstsecondthird", pos: 16, reset: true });
        const now = await until(() => t.printed()?.reset && t.printed());
        await t.act("drew", { n: 65536, epoch: before.epoch });
        await t.act("drew", { n: now.n, epoch: now.epoch });
        await until(() => t.called("ack").length);
        expect(t.called("ack")).toEqual([{ id: t.tab, chars: 16 }]);
        expect(t.called("write")).toBeEmpty();
    } finally {
        release();
        await t.end();
    }
}, 30_000);

test("a phone shell keeps its PTY and replays its output after a screen change and a reconnect", async () => {
    const m = await startMachine();
    const phone = startPhone(m);
    const env = { SHELL: process.env.SHELL, HOME: process.env.HOME };
    process.env.SHELL = "/bin/sh";
    process.env.HOME = m.dir;
    const requests: { method: string; params: any }[] = [];
    const handle = m.engine.handle;
    m.engine.handle = async (client, method, params) => {
        if (method.startsWith("terminal.")) requests.push({ method, params });
        return handle.call(m.engine, client, method, params);
    };
    const calls = (name: string) => requests.filter((c) => c.method === "terminal." + name).map((c) => c.params);
    try {
        await until(() => phone.views.get("list")?.rows.length);
        const at = { on: "Mac", cwd: m.cwd };
        phone.tell("open", "panel", "terminals", JSON.stringify(at));
        const panel = () => phone.views.get("panel");
        await until(() => panel()?.ready);
        const tab = await phone.run("term.add", at);
        const act = (name: string, args?: object) => phone.run("term." + name, { tab, ...args });
        let output = "";
        const set = phone.views.set.bind(phone.views);
        phone.views.set = (k, v) => {
            if (k === "term:" + tab) output = (v.reset ? "" : output) + v.data;
            return set(k, v);
        };
        await act("size", { cols: 110, rows: 31 });
        await act("input", { data: "sample=orbit; printf 'ready:%s\\n' \"$sample\"\r" });
        await until(() => output.includes("ready:orbit"));
        expect(calls("open")).toEqual([{ id: tab, cwd: m.cwd, cols: 110, rows: 31 }]);
        await act("hidden");
        output = "";
        await act("size", { cols: 100, rows: 29 });
        await until(() => output.includes("ready:orbit") && calls("resize").length === 2);
        expect(calls("attach")).toEqual([{ id: tab }]);
        phone.drop();
        await until(() => calls("resize").length === 3, 10_000);
        expect(calls("attach")).toHaveLength(2);
        expect(calls("attach")[1].have).toBeGreaterThan(0);
        await act("input", { data: "printf 'back:%s\\n' \"$sample\"; exit 7\r" });
        await until(() => panel().tabs[0]?.ended);
        expect(output).toContain("back:orbit");
        expect(panel().tabs[0].ended).toBe("Shell exited (7)");
        const writes = calls("write").length;
        await act("input", { data: "after exit" });
        await act("restart");
        await until(() => calls("resize").length === 4);
        expect(calls("write")).toHaveLength(writes);
        expect(calls("close")).toEqual([{ id: tab }]);
        const next = calls("open")[1].id;
        expect(next).not.toBe(tab);
        await act("close");
        await until(() => calls("close").length === 2);
        expect(calls("close")[1].id).toBe(next);
    } finally {
        phone.end();
        for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
        await m.stop();
    }
}, 30_000);

test("restoring a login checks the account once and refreshes the visible providers after the check", async () => {
    const m = await startMachine();
    const login = { provider: "example", accountId: "work", name: "Work" };
    const tab = "saved", info = { id: tab, cwd: m.cwd, login, exitCode: 0 };
    const checks: unknown[] = [], held = Promise.withResolvers<void>();
    let lists = 0, attaches = 0;
    const handle = m.engine.handle;
    m.engine.handle = async (client, method, params) => {
        if (method === "terminal.list") return [info];
        if (method === "terminal.attach") { attaches++; return info; }
        if (method === "accounts.list") { checks.push(params); await held.promise; return []; }
        if (method === "providers.list") { lists++; return []; }
        return handle.call(m.engine, client, method, params);
    };
    const p = startPhone(m);
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "accounts", "page:providers", JSON.stringify({ key: "Mac" }));
        p.tell("open", "panel", "terminals", JSON.stringify({ on: "Mac", cwd: m.cwd }));
        await until(() => p.views.get("panel")?.tabs?.[0]?.id === tab && p.views.get("accounts")?.sections && !p.views.get("accounts")?.busy);
        const before = lists;
        const show = () => p.run("term.size", { tab, cols: 80, rows: 24 });
        await show();
        await until(() => checks.length);
        await p.run("term.hidden", { tab });
        await show();
        await until(() => attaches === 2 && p.views.get("panel")?.tabs?.[0]?.ended === "Login exited (0)");
        expect(lists).toBe(before);
        held.resolve();
        await until(() => lists > before);
        expect(checks).toEqual([{ provider: "example", refresh: true }]);
    } finally { held.resolve(); p.end(); await m.stop(); }
});
