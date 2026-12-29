import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initProject } from "../scripts/native-search/project";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function worktrees(p: ReturnType<typeof startPhone>, path?: string) {
    await until(() => p.views.get("list")?.rows?.length);
    p.tell("open", "home", "home", "{}");
    await p.run("start.on", {});
    if (path) await p.run("project", { path });
    const home = () => p.views.get("home");
    await until(() => home()?.git && !home().asking && (!path || home().cwd === path));
    p.tell("open", "work", "page:worktrees", "{}");
    const row = (id: string, view = "form") => p.views.get(view)?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === id);
    const button = () => p.views.get("form")?.buttons[0];
    const run = (r: any, extra = {}) => p.run(r.do[0], { ...r.do[1], ...extra });
    await until(() => row("new", "work"));
    return { home, row, button, run };
}

test("the phone keeps typing through a branch suggestion and creates only with the setup preview the user saw", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const suggested = Promise.withResolvers<void>(), creating = Promise.withResolvers<void>();
    const previews: ReturnType<typeof Promise.withResolvers<any>>[] = [];
    const script = { id: "install", name: "Install", command: "echo install" };
    const preview = { main: m.cwd, trusted: true, script };
    const creates: unknown[] = [], trusts: unknown[] = [];
    let asked = false;
    m.engine.handle = async (client, name, params) => {
        if (name === "scripts.setupInfo") {
            const next = Promise.withResolvers<any>();
            previews.push(next);
            return next.promise;
        }
        if (name === "projects.suggestBranch") {
            asked = true;
            await suggested.promise;
            return { branch: "unwanted", model: "test" } as never;
        }
        if (name === "projects.trust") { trusts.push(params); return {} as never; }
        if (name === "projects.createWorktree") {
            creates.push(params);
            await creating.promise;
            throw new Error("Checkout refused");
        }
        return handle.call(m.engine, client, name, params);
    };
    const refresh = () => m.engine.broadcast({ type: "scripts.changed", project: m.cwd });
    try {
        const { row, button, run } = await worktrees(p);
        const open = () => p.tell("open", "form", "page:new-worktree", JSON.stringify(row("new", "work").go[1]));
        open();
        await until(() => previews.length === 1);
        await run(row("branch"), { text: "idea", edit: 1 });
        expect(button().off).toBeTrue();
        await run(button());
        expect(creates).toHaveLength(0);
        const pending = run(row("suggest"));
        await until(() => asked);
        await run(row("branch"), { text: "review/notes", edit: 2 });
        suggested.resolve();
        await pending;
        expect(row("branch")).toMatchObject({ value: "review/notes", ack: 2 });
        expect(row("folder").value).toBe("review-notes");
        previews[0]!.resolve(preview);
        await until(() => row("cmd"));
        const first = button();
        refresh();
        await until(() => previews.length === 2);
        expect(button().off).toBeTrue();
        refresh();
        await until(() => previews.length === 3);
        previews[2]!.resolve({ ...preview, trusted: false });
        await until(() => row("trust"));
        previews[1]!.resolve(preview);
        await run(first);
        expect(creates).toHaveLength(0);
        expect(trusts).toHaveLength(0);
        const trusting = run(row("trust"));
        await until(() => previews.length === 4);
        expect(trusts).toEqual([{ path: m.cwd, trust: true }]);
        previews[3]!.resolve({ ...preview, script: { ...script, command: "echo new" } });
        await trusting;
        await until(() => row("cmd")?.value === "echo new");
        await run(first);
        expect(creates).toHaveLength(0);
        const checkout = run(button());
        await until(() => creates.length === 1);
        await run(button());
        creating.resolve();
        await checkout;
        expect(creates).toHaveLength(1);
        expect(creates[0]).toMatchObject({ branch: "review/notes", folder: "review-notes", setupScript: { id: script.id, command: "echo new" } });
        expect(JSON.stringify(p.views.get("form"))).toContain("Checkout refused");
        await run(row("setup"), { on: false });
        await run(row("folder"), { text: "other name", edit: 3 });
        await run(button());
        expect(creates[1]).not.toHaveProperty("setup");
        expect(creates[1]).toMatchObject({ folder: "other name" });
        const old = button();
        p.tell("close", "form");
        open();
        await until(() => previews.length === 5);
        expect(button().do[0]).not.toBe(old.do[0]);
        await expect(run(old)).rejects.toThrow("no action");
        expect(creates).toHaveLength(2);
    } finally {
        creating.resolve();
        suggested.resolve();
        for (const next of previews) next.resolve(preview);
        p.end();
        await m.stop();
    }
}, 30_000);

test("removal through a symlink returns Home to the main folder and only the current list of ignored files can be confirmed", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    try {
        // This is a real second checkout inside startMachine's private scratch repo.
        const path = join(m.cwd, ".claude", "worktrees", "scratch");
        const alias = join(m.dir, "alias");
        writeFileSync(join(m.cwd, ".git", "info", "exclude"), "*.tmp\n");
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "-b", "scratch", path], { cwd: m.cwd });
        const other = join(m.cwd, ".claude", "worktrees", "second");
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "-b", "second", other], { cwd: m.cwd });
        symlinkSync(path, alias, "dir");
        writeFileSync(join(path, "one.tmp"), "one");
        const { home, row, button, run } = await worktrees(p, alias);
        const remove = row(path, "work").more[0].do[1];
        expect(remove).toMatchObject({ cwd: alias, path, main: m.cwd });
        p.tell("open", "form", "page:remove-worktree", JSON.stringify(remove));
        const first = button();
        await run(first);
        expect(button().label).toBe("Delete them and remove");
        const second = button();
        await run(first);
        expect(existsSync(path)).toBeTrue();
        writeFileSync(join(path, "two.tmp"), "two");
        await run(second);
        expect(JSON.stringify(p.views.get("form"))).toContain("two.tmp");
        await run(second);
        expect(existsSync(path)).toBeTrue();
        expect(home().cwd).toBe(alias);
        await run(button());
        expect(existsSync(path)).toBeFalse();
        await until(() => home().cwd === m.cwd);
        expect(home().git).toBeTrue();
        // Swift pops the form, keeping the picker underneath it mounted.
        p.tell("close", "form");
        await until(() => row(other, "work") && !row(path, "work"));
        const next = row(other, "work").more[0].do[1];
        expect(next.cwd).toBe(m.cwd);
        p.tell("open", "form", "page:remove-worktree", JSON.stringify(next));
        await run(button());
        expect(existsSync(other)).toBeFalse();
        p.tell("close", "form");
        await until(() => row("new", "work") && !row(other, "work"));
        p.tell("open", "form", "page:new-worktree", JSON.stringify(row("new", "work").go[1]));
        await run(row("branch"), { text: "next" });
        await until(() => !button()?.off);
        expect(row("base")?.value).toBe("main");
    } finally { p.end(); await m.stop(); }
}, 30_000);

for (const during of ["restoring tabs", "waiting for the screen", "opening the shell", "staying here"] as const) {
    test(`worktree setup checks Home while ${during}`, async () => {
        const m = await startMachine(undefined, { project: initProject });
        const p = startPhone(m);
        const gate = Promise.withResolvers<void>();
        let restoring = false;
        const calls: string[] = [];
        let setup: string | undefined;
        const handle = m.engine.handle;
        m.engine.handle = async (client, method, params) => {
            if (method === "terminal.list") {
                restoring = true;
                if (during === "restoring tabs") await gate.promise;
            }
            // Record the first-shell protocol. No command is sent to a real shell.
            if (method === "scripts.run" || method === "terminal.arm" || method === "terminal.close") {
                calls.push(method);
                if (method === "scripts.run") {
                    setup = (params as { setup: string }).setup;
                    if (during === "opening the shell") await gate.promise;
                }
                return {} as never;
            }
            return handle.call(m.engine, client, method, params);
        };
        try {
            await m.handle("projects.trust", { path: m.cwd, trust: true });
            await m.handle("scripts.save", { cwd: m.cwd, name: "Setup", command: "echo ready", runOnWorktreeCreate: true });
            p.tell("open", "sheets", "sheets", "{}");
            p.tell("open", "toasts", "toasts", "{}");
            const terminal = () => p.views.get("sheets")?.up.find((s: any) => s.page === "terminal");
            const warning = () => p.views.get("toasts")?.some((t: any) => t.text.includes("didn't run"));
            const { home, row, button, run } = await worktrees(p);
            p.tell("open", "form", "page:new-worktree", JSON.stringify(row("new", "work").go[1]));
            await until(() => row("setup")?.on);
            await run(row("branch"), { text: "next", edit: 1 });
            const next = join(m.cwd, ".claude", "worktrees", "next");
            expect(button().off).toBeFalsy();
            expect(await run(button())).toMatchObject({ close: 2 });
            await until(() => restoring && home()?.cwd === next);
            expect(existsSync(next)).toBeTrue();
            const leave = async () => {
                await p.run("project", { path: m.cwd });
                await until(() => home()?.cwd === m.cwd);
            };
            if (during === "restoring tabs") {
                await leave();
                gate.resolve();
                await until(() => warning() || terminal());
                expect(terminal()).toBeUndefined();
                expect(warning()).toBeTrue();
                expect(calls).toEqual([]);
                return;
            }
            const { tab, cwd, on } = (await until(terminal)).params;
            expect(cwd).toBe(next);
            p.tell("open", "panel", "terminals", JSON.stringify({ cwd, on }));
            await until(() => p.views.get("panel")?.tabs?.length);
            expect(p.views.get("panel").tabs[0]).toMatchObject({ id: tab, label: "Setup · next" });
            if (during === "waiting for the screen") await leave();
            await p.run("term.size", { tab, cols: 80, rows: 24 });
            if (during === "opening the shell") {
                await until(() => calls.length);
                await leave();
                gate.resolve();
            }
            await until(() => calls.length > 1 || p.views.get("panel").tabs[0]?.ended);
            if (during === "waiting for the screen") {
                expect(calls).toEqual([]);
            } else {
                expect(calls).toEqual(["scripts.run", during === "staying here" ? "terminal.arm" : "terminal.close"]);
                expect(setup).toBeTruthy();
                expect(JSON.stringify(p.storage)).not.toContain(setup!);
            }
            if (during !== "staying here") expect(p.views.get("panel").tabs[0].ended).toContain("didn't run");
        } finally {
            gate.resolve();
            p.end();
            await m.stop();
        }
    }, 30_000);
}

test("Starts from keeps the search through a late list and drops the chooser's actions on close", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    let requests = 0;
    const gate = Promise.withResolvers<void>();
    m.engine.handle = async (client, method, params) => {
        if (method === "git.branches") {
            requests++;
            await gate.promise;
            return { current: "main", local: [{ name: "main" }, { name: "release/2" }], remote: [{ name: "origin/release/2" }] } as never;
        }
        const result = await handle.call(m.engine, client, method, params);
        if (method === "projects.inspect") return { ...(result as object), worktreeFrom: "origin/trunk" } as never;
        return result;
    };
    try {
        const { home, run } = await worktrees(p);
        expect(home().start).toBe("origin/trunk");
        const start = () => p.views.get("from");
        const rows = () => start()?.sections.flatMap((s: any) => s.rows);
        const row = (ref: string) => rows().find((r: any) => r.id === ref);
        p.tell("open", "from", "page:start-from", "{}");
        await until(() => start()?.loading && requests === 1);
        const search = start().search.do[0];
        await p.run(search, { text: "release" });
        gate.resolve();
        await until(() => !start().loading && rows().length === 2);
        expect(rows().map((r: any) => r.id)).toEqual(["refs/heads/release/2", "refs/remotes/origin/release/2"]);
        const option = row("refs/remotes/origin/release/2");
        await run(option);
        await until(() => home().start === "origin/release/2");
        expect(row(option.id).on).toBe(true);
        await p.run(search, { text: "" });
        await until(() => row("usual"));
        expect(row("usual")).toMatchObject({ label: "origin/trunk", value: "Default" });
        await run(row("usual"));
        await until(() => home().start === "origin/trunk");
        expect(requests).toBe(1);
        // The page can still deliver a tap for the original folder after Home moved.
        const next = join(m.cwd, "next");
        mkdirSync(next);
        initProject(next);
        await p.run("project", { path: next });
        await until(() => home().cwd === next && start().error);
        expect(rows()).toEqual([]);
        await run(option);
        await p.run("project", { path: m.cwd });
        await until(() => home().cwd === m.cwd && !home().asking);
        expect(home().start).toBe("origin/trunk");
        p.tell("close", "from");
        await expect(run(option)).rejects.toThrow("no action");
        await expect(p.run(search, { text: "main" })).rejects.toThrow("no action");
        expect(home().start).toBe("origin/trunk");
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 30_000);
