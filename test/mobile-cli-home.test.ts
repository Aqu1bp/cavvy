// Where a new session starts from: a terminal's conversation (the phone, the real server and a synthetic Claude Code store
// in the test home), or no project at all.
import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RpcError } from "../src/server/rpc-error";
import { claudeSession } from "./helpers/cli-stores";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function project(length: number) {
    const m = await startMachine();
    const { saveAgentConfig } = await import("../src/providers/registry");
    const stub = join(m.dir, "test-agent");
    writeFileSync(stub, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    saveAgentConfig("claude-code", { path: stub });
    const turns = Array.from({ length }, (_, i) => ({ prompt: `What about section ${i}?`, reply: `Section ${i}: ${"x".repeat(1500)}` }));
    const { id } = claudeSession(process.env.CLAUDE_CONFIG_DIR!, { cwd: m.cwd, title: "A terminal session", turns });
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([
            { key: "Mac", name: "Mac", id: m.id, platform: "darwin" },
            { key: "Other", name: "Other", id: "second", platform: "linux" },
        ]),
        "phone.project.Mac": m.cwd, "phone.project.Other": m.cwd,
    } });
    const imports: any[] = [], opens: string[] = [];
    const handle = m.engine.handle;
    let hold: Promise<void> | undefined, fail = false;
    m.engine.handle = async (client, method, params) => {
        if (method === "cliSessions.import") {
            imports.push(params);
            if (hold) await hold;
            if (fail) {
                fail = false;
                throw new Error("Folder is unavailable");
            }
        }
        if (method === "session.open") opens.push((params as { id: string }).id);
        return handle.call(m.engine, client, method, params);
    };
    const open = async () => {
        await until(() => p.lists.length >= 2);
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", { on: "Mac" });
        p.tell("open", "terminal", "page:cli-sessions", "{}");
        return until(() => row()?.do && row());
    };
    const row = () => p.views.get("terminal")?.sections[0]?.rows[0];
    const tap = (r: any) => p.run(r.do[0], r.do[1]);
    return { m, p, imports, opens, row, tap, open, id, refuse: () => { fail = true; }, pause: (pending: Promise<void>) => { hold = pending; }, end: async () => { p.end(); await m.stop(); } };
}

test("import opens the page it received, with the rest available through Show earlier", async () => {
    const f = await project(120);
    try {
        const row = await f.open();
        expect(row.label).toBe("A terminal session");
        const { open } = await f.tap(row);
        expect(open).toBeString();
        f.p.tell("open", "chat", "session", JSON.stringify({ id: open }));
        const view = () => f.p.views.get("chat");
        await until(() => view()?.turns?.length);
        expect(f.opens).not.toContain(open);
        expect(f.imports).toMatchObject([{ cwd: f.m.cwd, source: "claude-code", id: f.id, budget: 16 * 1024 }]);
        expect(view().earlier).toBeGreaterThan(100);
        const last = view().turns.at(-1);
        await f.p.run("earlier", { id: open, all: true });
        await until(() => !view().earlier);
        expect(view().turns).toHaveLength(121);
        expect(view().turns.at(-1)).toBe(last);
    } finally { await f.end(); }
}, 20_000);

test("a saved button cannot import in the same path on a different machine", async () => {
    const f = await project(1);
    try {
        const row = await f.open();
        await f.p.run("start.on", { on: "Other" });
        await f.tap(row);
        expect(f.imports).toHaveLength(0);
        await until(() => f.row()?.do && f.row().do[1].revision !== row.do[1].revision);
        expect((await f.tap(f.row()))?.open).toBeString();
        expect(f.imports).toHaveLength(1);
    } finally { await f.end(); }
}, 20_000);

for (const leave of ["back", "machine"]) {
    test(`an import sent once for two taps cannot pull the phone back after a change of ${leave}`, async () => {
        const f = await project(1);
        const held = Promise.withResolvers<void>();
        try {
            const row = await f.open();
            f.pause(held.promise);
            const first = f.tap(row), second = f.tap(row);
            await until(() => f.imports.length);
            if (leave === "back") f.p.tell("close", "terminal");
            else await f.p.run("start.on", { on: "Other" });
            held.resolve();
            const answers = await Promise.all([first, second]);
            expect(f.imports).toHaveLength(1);
            expect(answers.every((r) => !r?.open && !r?.close)).toBeTrue();
            expect(f.opens).toHaveLength(0);
            expect(f.p.views.get("home")?.on).toBe(leave === "back" ? "Mac" : "Other");
        } finally { held.resolve(); await f.end(); }
    }, 20_000);
}

for (const change of [false, true]) {
    test(`a failed import is retryable${change ? " and doesn't follow Home to a new machine" : ""}`, async () => {
        const f = await project(2);
        try {
            const before = await f.open();
            const page = () => f.p.views.get("terminal");
            f.refuse();
            expect((await f.tap(before))?.open).toBeUndefined();
            await until(() => page()?.error && !f.row()?.off);
            expect(page().error).toContain("Folder is unavailable");
            if (change) {
                await f.p.run("start.on", { on: "Other" });
                await until(() => f.row()?.do && f.row().do[1].revision !== before.do[1].revision);
                expect(page().error).toBeUndefined();
            }
            expect((await f.tap(f.row()))?.open).toBeString();
            expect(f.imports).toHaveLength(2);
        } finally { await f.end(); }
    }, 20_000);
}

/** The phone on New session, every view it's sent of it kept: what was on screen for a moment counts too. */
function newSession(m: Awaited<ReturnType<typeof startMachine>>, storage: Record<string, string>) {
    const p = startPhone(m, { storage });
    const homes: any[] = [];
    const set = p.views.set.bind(p.views);
    p.views.set = (k, v) => (k === "home" && homes.push(v), set(k, v));
    for (const v of ["home", "box", "toasts", "sheets"]) p.tell("open", v, v, "{}");
    return { p, homes, home: () => p.views.get("home"), said: () => p.views.get("toasts").map((t: any) => t.text) };
}
/** Called "Den" by its user: what's said of it says so. */
const den = (m: { id: string }) => ({ "phone.machines": JSON.stringify([{ key: "Mac", name: "Den", id: m.id, platform: "darwin" }]) });

test("No project: picked, sent from, and come back to, never called by its folder's name", async () => {
    const m = await startMachine();
    const { chatsRoot } = await import("../src/config/paths");
    const root = chatsRoot();
    const handle = m.engine.handle;
    const creates: any[] = [];
    let hold: Promise<void> | undefined;
    m.engine.handle = async (client, method, params) => {
        if (method === "session.create") creates.push(params);
        if (hold && (method === "projects.inspect" || method === "projects.recent")) await hold;
        return handle.call(m.engine, client, method, params);
    };
    const unnamed = (homes: any[]) => expect(homes.flatMap((h) => h.project ?? []).filter((n) => n !== "No project" && n !== "project")).toEqual([]);
    const sent = async (f: ReturnType<typeof newSession>, text: string) => {
        expect((await f.p.run("submit", { text, draft: "home@Mac" })).how).toBe("sent");
        return until(() => f.p.views.get("list").rows.find((r: any) => r.project === "No project" && r.id !== before));
    };
    let before: string | undefined;
    let f = newSession(m, { ...den(m), "phone.project.Mac": m.cwd });
    try {
        await f.p.run("start.on", {});
        await until(() => f.home()?.asking === undefined && f.home().cwd === m.cwd);
        expect(f.home()).toMatchObject({ project: "project", trust: {} });
        expect(f.home().none).toBeUndefined();
        await f.p.run("noProject", {});
        await until(() => f.home().cwd === root && !f.home().asking);
        expect(f.home()).toMatchObject({ on: "Mac", project: "No project", none: true });
        for (const k of ["git", "own", "start", "trust", "error", "branch"]) expect(f.home()[k]).toBeUndefined();
        expect([f.p.storage["phone.project.Mac"], f.p.storage["phone.none.Mac"]]).toEqual([root, root]);
        // One of the projects is ticked, or it is: not both. And it isn't one of them.
        await until(() => f.home().projects.length);
        expect(f.home().projects.filter((x: any) => x.on || x.path === root)).toEqual([]);

        const row = await sent(f, "Sort my photos by date");
        expect(creates.at(-1)).toMatchObject({ cwd: root, worktree: { about: "Sort my photos by date" } });
        const at = (await m.handle("session.open", { id: row.id })).state.cwd;
        expect([dirname(at), existsSync(at)]).toEqual([root, true]);
        before = row.id;
        // Pull requests and a terminal there say the same.
        await f.p.run("leave", {});
        await f.p.run("start.on", {});
        expect(f.home()).toMatchObject({ cwd: root, project: "No project" });
        await f.p.run("gh.enter", {});
        f.p.tell("open", "pulls", "gh-list", JSON.stringify({ kind: "pr" }));
        await until(() => f.p.views.get("pulls")?.project);
        expect(f.p.views.get("pulls").project).toBe("No project");
        unnamed(f.homes);

        // Opened again with the folder gone, and the machine slow to say what it is.
        const { storage } = f.p;
        f.p.end();
        rmSync(root, { recursive: true, force: true });
        const gate = Promise.withResolvers<void>();
        hold = gate.promise;
        f = newSession(m, storage);
        await f.p.run("start.on", {});
        await until(() => f.home()?.cwd === root);
        expect(f.home()).toMatchObject({ project: "No project", none: true, asking: true });
        expect(f.home().git).toBeUndefined();
        hold = undefined;
        gate.resolve();
        await until(() => !f.home().asking);
        expect(f.home()).toMatchObject({ project: "No project", none: true });
        expect([f.home().error, f.home().trust, f.said()]).toEqual([undefined, undefined, []]);
        unnamed(f.homes);
        await sent(f, "Plan a week of dinners");
        expect(creates.at(-1).worktree).toEqual({ about: "Plan a week of dinners" });
        expect(existsSync(root)).toBeTrue();

        // A project again: everything of it is back.
        await f.p.run("start.on", {});
        await f.p.run("project", { path: m.cwd });
        await until(() => f.home().cwd === m.cwd && !f.home().asking);
        expect([f.home().project, f.home().none, f.p.storage["phone.project.Mac"]]).toEqual(["project", undefined, m.cwd]);
        // Nothing of it is left with the machine gone.
        await f.p.run("machine.remove", { key: "Mac" });
        expect([f.p.storage["phone.none.Mac"], f.p.storage["phone.project.Mac"]]).toEqual([undefined, undefined]);
    } finally { f.p.end(); await m.stop(); }
}, 30_000);

for (const old of [false, true]) {
    test(`a machine with no projects yet${old ? ", and an older Cavvy: a folder is to be picked, and No project says what it needs" : " starts with No project"}`, async () => {
        const m = await startMachine();
        const handle = m.engine.handle;
        m.engine.handle = async (client, method, params) => {
            if (method === "projects.recent") return [] as never;
            if (old && method === "projects.none") throw new RpcError("Unknown method projects.none", "unknown_method");
            return handle.call(m.engine, client, method, params);
        };
        const f = newSession(m, den(m));
        try {
            expect(await f.p.run("start.on", {})).toEqual({ on: true });
            if (!old) {
                await until(() => f.home()?.cwd && !f.home().asking);
                expect(f.home()).toMatchObject({ project: "No project", none: true });
                expect(f.said()).toEqual([]);
                return;
            }
            expect([f.home().on, f.home().cwd, f.home().project, f.said()]).toEqual(["Mac", undefined, undefined, []]);
            await f.p.run("project", { path: m.cwd });
            await until(() => f.home().cwd === m.cwd && !f.home().asking);
            await f.p.run("noProject", {});
            expect(f.said()).toEqual(["Update Cavvy on Den to start without a project."]);
            expect([f.home().cwd, f.home().project, f.p.storage["phone.project.Mac"]]).toEqual([m.cwd, "project", m.cwd]);
        } finally { f.p.end(); await m.stop(); }
    }, 20_000);
}
