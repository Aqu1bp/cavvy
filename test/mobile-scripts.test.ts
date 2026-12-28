import { expect, test } from "bun:test";
import { RpcError } from "../src/server/rpc-error";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function project() {
    const m = await startMachine();
    const cwd = m.cwd;
    const seed = (name: string, setup = false) => m.handle("scripts.save", { cwd, name, command: `echo ${name}`, runOnWorktreeCreate: setup });
    await seed("First", true);
    await seed("Second");
    const events: { method: string; params: any }[] = [];
    const phone = startPhone(m);
    const handle = m.engine.handle;
    const hold = Promise.withResolvers<void>();
    let pending = "", fail = "";
    m.engine.handle = async (client, method, params) => {
        if (method.startsWith("scripts.")) events.push({ method, params });
        if (method === pending) {
            await hold.promise;
            if (fail) throw new Error(fail);
        }
        const value = await handle.call(m.engine, client, method, params);
        if (method === "scripts.reorder") await hold.promise;
        return value;
    };
    const open = (key: string, name: string, params: object) => phone.tell("open", key, name, JSON.stringify(params));
    const close = (key: string) => phone.tell("close", key);
    const view = (key: string) => phone.views.get(key);
    const rows = (key = "work") => view(key).sections.flatMap((s: any) => s.rows);
    const send = (row: any, extra?: object) => phone.run(row.do[0], { ...row.do[1], ...extra });
    const list = (key = "work") => open(key, "page:scripts", { id: m.session });
    const editor = (action = rows().find((r: any) => r.id === "add").go, key = "editor") => {
        open(key, "page:script", action[1]);
        const field = (id: string) => rows(key).find((r: any) => r.id === id);
        const put = (id: string, text: string, edit = 1) => send(field(id), { text, edit });
        const button = () => view(key).buttons[0];
        const save = button();
        return { field, button, put, submit: () => send(save), close: () => close(key), text: () => JSON.stringify(view(key)) };
    };
    const count = (name: string) => events.filter((e) => e.method === "scripts." + name).length;
    await until(() => view("list")?.rows.length);
    open("session", "session", { id: m.session });
    open("toast", "toasts", {});
    await phone.run("activate", { id: m.session });
    await until(() => view("session")?.turns?.length);
    list();
    await until(() => rows().length >= 2);
    return { phone, seed, rows, count, send, list, view, close, editor, events, delay: (method: string, error = "") => { pending = "scripts." + method; fail = error; },
        release: () => hold.resolve(), async end() { hold.resolve(); phone.end(); await m.stop(); } };
}

test("script menu actions and editor fields belong to their own page", async () => {
    const f = await project();
    try {
        const remove = f.rows()[0].more.at(-1);
        const old = f.editor();
        f.list("other");
        await until(() => f.rows("other").length === 3);
        const next = f.editor(f.rows("other")[1].more[0].do, "next");
        await old.put("name", "Mine");
        expect(next.field("name").value).toBe("Second");
        old.close();
        f.close("work");
        await expect(old.submit()).rejects.toThrow("no action");
        await expect(f.send(remove)).rejects.toThrow("no action");
        expect(f.count("delete")).toBe(0);
        expect(f.count("save")).toBe(0);
    } finally { await f.end(); }
});

test("script fields use the server's checks, name the setup being replaced and save without running", async () => {
    const f = await project();
    try {
        const e = f.editor();
        await e.put("name", "x".repeat(41));
        await e.put("command", "echo a\necho b");
        await e.submit();
        expect(e.button().off).toBeTrue();
        expect(e.text()).toContain("at most 40");
        await e.put("name", "  Install  ", 2);
        await e.submit();
        expect(e.text()).toContain("single line");
        expect(f.count("save")).toBe(0);
        await e.put("command", "  echo install  ", 2);
        await f.send(e.field("setup"), { on: true });
        await f.send(e.field("icon"), { value: "build" });
        expect(e.text()).toContain("Replaces “First”");
        expect(e.field("command").ack).toBe(2);
        expect(await e.submit()).toEqual({ close: 1 });
        await e.submit();
        await until(() => f.rows().length === 4);
        expect(f.rows()[0].value).toBeUndefined();
        expect(f.rows()[2]).toMatchObject({ icon: "hammer", label: "Install", detail: "echo install", value: "Setup" });
        expect(f.count("run")).toBe(0);
        expect(f.count("save")).toBe(1);
        expect(f.count("list")).toBe(2);
        const edit = f.editor(f.rows()[2].more[0].do);
        await edit.put("name", "First");
        await edit.submit();
        expect(edit.field("error").label).toContain("already has");
        await edit.put("name", "Renamed", 2);
        expect(edit.field("error")).toBeUndefined();
        expect(await edit.submit()).toEqual({ close: 1 });
        await until(() => f.rows()[2].label === "Renamed");
        const remove = f.rows()[2].more.at(-1);
        expect(remove.sure.title).toContain("Renamed");
        await f.send(remove);
        await until(() => f.rows().length === 3);
        expect(f.count("list")).toBe(4);
    } finally { await f.end(); }
});

for (const issue of ["", "Script store is read-only"]) test(`a delayed script save stays on its editor (${issue || "success"})`, async () => {
    const f = await project();
    try {
        f.delay("save", issue);
        const e = f.editor(f.rows()[1].more[0].do);
        await e.put("name", "Changed");
        const saves = Promise.all([e.submit(), e.submit()]);
        await until(() => f.count("save") > 0);
        await e.put("command", "echo ignored");
        const inFlight = e.field("command");
        e.close();
        const other = f.editor();
        await other.put("name", "My edit");
        f.release();
        const replies = await saves;
        expect(f.count("save")).toBe(1);
        expect(inFlight).toMatchObject({ off: true, value: "echo Second" });
        expect(replies.some((r) => r?.close)).toBeFalse();
        expect(other.field("name").value).toBe("My edit");
        if (issue) await until(() => JSON.stringify(f.view("toast")).includes(issue));
        else await until(() => f.rows()[1].label === "Changed");
    } finally { await f.end(); }
});

test("a late Move up cannot revert a newer list from another window", async () => {
    const f = await project();
    try {
        const move = f.send(f.rows()[1].more.find((r: any) => r.label === "Move up"));
        await until(() => f.rows()[0].label === "Second");
        await f.seed("Third");
        await until(() => f.rows().length === 4);
        f.release();
        await move;
        expect(f.rows().map((r: any) => r.label)).toEqual(["Second", "First", "Third", "Add script…"]);
        expect(f.count("list")).toBe(3);
        // Keep a second page open so we know the change has reached the phone.
        f.list("other");
        await until(() => f.rows("other").length === 4);
        expect(f.count("list")).toBe(4);
        f.close("work");
        await f.seed("Fourth");
        await until(() => f.rows("other").length === 5);
        expect(f.count("list")).toBe(5);
    } finally { await f.end(); }
});

for (const fail of [false, true]) test(`scripts wait for a session folder (${fail ? "opening failed" : "opened"})`, async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle, ready = Promise.withResolvers<void>();
    const folders: string[] = [];
    let opening = false;
    m.engine.handle = async (client, method, params) => {
        if (method === "session.open") {
            opening = true;
            await ready.promise;
            if (fail) throw new RpcError("Connection refused", "disconnected");
        }
        if (method === "scripts.list") folders.push((params as { cwd: string }).cwd);
        return handle.call(m.engine, client, method, params);
    };
    try {
        const id = m.session, params = JSON.stringify({ id });
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "session", "session", params);
        const going = p.run("activate", { id });
        await until(() => opening);
        p.tell("open", "menu", "page:scripts", params);
        const menu = () => p.views.get("menu");
        expect(menu().loading).toBeTrue();
        ready.resolve();
        await going;
        await until(() => !menu().loading);
        expect(folders).toEqual(fail ? [] : [m.cwd]);
        if (fail) expect(menu().error).toContain("Connection refused");
        else expect(menu().sections[0].rows[0].id).toBe("add");
    } finally { ready.resolve(); p.end(); await m.stop(); }
}, 20_000);

test("a script editor tracks setup changes and keeps its draft across a reconnect", async () => {
    const f = await project();
    try {
        const e = f.editor();
        await e.put("name", "Mine");
        await e.put("command", "echo draft");
        await f.send(e.field("setup"), { on: true });
        expect(e.text()).toContain("Replaces “First”");
        f.phone.tell("shown", false);
        f.phone.away = true;
        f.phone.drop();
        await until(() => f.view("list")?.machines?.[0]?.up === false);
        expect(e.button().off).toBeTrue();
        await e.submit();
        expect(f.count("save")).toBe(0);
        await f.seed("Their setup", true);
        f.phone.away = false;
        f.phone.tell("shown", true);
        await until(() => f.rows().length === 4);
        expect(e.button().off).toBeFalse();
        expect(e.field("command").value).toBe("echo draft");
        expect(e.text()).toContain("Replaces “Their setup”");
        expect(await e.submit()).toEqual({ close: 1 });
        await until(() => f.rows().length === 5);
        expect(f.rows()[3].value).toBe("Setup");
    } finally { await f.end(); }
}, 20_000);

test("a phone script menu switches machines even when the two projects have the same path", async () => {
    const m = await startMachine();
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([
            { key: "Mac", name: "Mac", id: m.id, platform: "darwin" },
            { key: "Other", name: "Other", id: "second", platform: "linux" },
        ]),
        "phone.project.Mac": m.cwd, "phone.project.Other": m.cwd,
    } });
    try {
        const handle = m.engine.handle;
        const writes: string[] = [];
        let reads = 0;
        m.engine.handle = async (client, method, params) => {
            if (method === "scripts.list") reads++;
            if (["scripts.save", "scripts.delete", "scripts.run"].includes(method)) {
                writes.push(method);
                return null;
            }
            return handle.call(m.engine, client, method, params);
        };
        await until(() => p.lists.length >= 2);
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", { on: "Mac" });
        p.tell("open", "menu", "page:scripts", "{}");
        const add = () => p.views.get("menu")?.sections[0]?.rows[0].go;
        const open = (key: string, params: object) => p.tell("open", key, "page:script", JSON.stringify(params));
        const first = await until(() => add());
        open("old", first[1]);
        const row = (i: number) => p.views.get("old").sections[0].rows[i];
        const send = (r: any, text?: string) => p.run(r.do[0], { ...r.do[1], text });
        await send(row(0), "Mine");
        await send(row(1), "echo test");
        const save = p.views.get("old").buttons[0];
        expect(save.off).toBeFalse();
        await p.run("start.on", { on: "Other" });
        await until(() => reads === 2 && add());
        expect(p.views.get("old").buttons[0].off).toBeTrue();
        await send(save);
        open("stale", first[1]);
        expect(p.views.get("stale").error).toContain("no longer open");
        expect(writes).toEqual([]);
        open("new", add()[1]);
        expect(p.views.get("new").error).toBeUndefined();
    } finally { p.end(); await m.stop(); }
}, 20_000);
