import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initProject } from "../scripts/native-search/project";
import { RpcError } from "../src/server/rpc-error";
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

// ---- a repository cloned from a Git URL (docs/starting-sessions.md), on its page over New session

/** New session with the page up. `answer`: what the machine says instead of cloning, or of where it would go. */
async function cloning(answer: { clone?: (params: any, say: (e: object) => void) => unknown; target?: () => unknown; cancel?: () => unknown } = {}) {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m, { storage: { "phone.machines": JSON.stringify([{ key: "Mac", name: "Den", id: m.id, platform: "darwin" }]) } });
    const calls: { method: string; params: any }[] = [];
    const handle = m.engine.handle;
    m.engine.handle = async (client, method, params) => {
        if (method.startsWith("projects.clone")) {
            calls.push({ method, params });
            if (method === "projects.clone" && answer.clone) return answer.clone(params, (e) => client.send({ type: "projects.cloning", id: (params as { id: string }).id, ...e } as never)) as never;
            if (method === "projects.cloneTarget" && answer.target) return answer.target() as never;
            if (method === "projects.cloneCancel" && answer.cancel) return answer.cancel() as never;
        }
        return handle.call(m.engine, client, method, params);
    };
    for (const v of ["home", "box", "toasts", "sheets"]) p.tell("open", v, v, "{}");
    await p.run("start.on", {});
    await until(() => p.views.get("home")?.cwd === m.cwd && !p.views.get("home").asking);
    const sheet = (name: string) => p.views.get("sheets").up.find((s: any) => s.page === name);
    /** As Swift does: the sheets that are up are drawn. */
    const show = async (name = "clone") => {
        const { params } = await until(() => sheet(name));
        p.tell("open", name, `page:${name}`, JSON.stringify(params));
        await until(() => p.views.get(name)?.title);
        return params;
    };
    const ask = async () => (await p.run("clone.ask", {}), show());
    const page = () => p.views.get("clone");
    const row = (id: string) => page()?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === id);
    const button = () => page().buttons[0];
    const run = (r: any, extra = {}) => p.run(r.do[0], { ...r.do[1], ...extra });
    await ask();
    return {
        m, p, page, row, button, run, ask, show, sheet, home: () => p.views.get("home"),
        asked: (method: string) => calls.filter((c) => c.method === method).map((c) => c.params),
        said: () => p.views.get("toasts").map((t: any) => t.text),
        type: async (text: string) => { await run(row("url"), { text }); await until(() => row("url").value === text); },
        end: async () => { p.end(); await m.stop(); },
    };
}

test("a clone goes in the folder picked on that machine, and New session is in it with the message kept", async () => {
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    const f = await cloning();
    // Git's plain file protocol, on this machine only.
    const web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (r) => { const file = Bun.file(join(f.m.dir, "web", new URL(r.url).pathname)); return (await file.exists()) ? new Response(file) : new Response("", { status: 404 }); } });
    try {
        const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
        git("clone", "-q", "--bare", f.m.cwd, join(f.m.dir, "web", "tools.git"));
        git(`--git-dir=${join(f.m.dir, "web", "tools.git")}`, "update-server-info");
        const into = join(f.m.dir, "code");
        mkdirSync(into);
        await f.p.run("typed", { text: "Explain this repository", draft: "home@Mac" });

        expect(f.page()).toMatchObject({ title: "Clone a repository", sub: "Den" });
        expect([f.button().label, f.button().off, f.row("to")]).toEqual(["Clone", true, undefined]);
        await f.type(`http://127.0.0.1:${web.port}/tools.git`);
        await until(() => f.row("to"));
        expect(f.row("to")).toMatchObject({ label: "Goes in", value: "Change…" });
        // Another folder, by the page every folder on a machine is picked with. (Nothing here is ever cloned without it:
        // a temporary folder isn't one to go beside, so it would go in the real ~/Projects.)
        const change = async () => {
            const changing = f.run(f.row("to"));
            await f.show("folder");
            const folder = () => f.p.views.get("folder");
            expect([folder().title, folder().buttons[0].label]).toEqual(["Clone into", "Choose this folder"]);
            await f.p.run("folder.go", { path: into });
            await until(() => folder().at === into && !folder().loading);
            await f.run(folder().buttons[0]);
            await changing;
            f.p.tell("close", "folder");
            await until(() => f.row("to")?.detail?.endsWith("/code/tools") || f.row("there"));
            expect(f.sheet("folder")).toBeUndefined();
        };
        await change();

        await f.run(f.button());
        const made = join(into, "tools");
        await until(() => f.home().cwd === made && !f.home().asking, 15_000);
        expect(f.asked("projects.clone")).toMatchObject([{ parent: into }]);
        expect(existsSync(join(made, ".git"))).toBeTrue();
        expect(f.home()).toMatchObject({ project: "tools", git: true });
        expect([f.sheet("clone"), f.said(), f.p.storage["phone.project.Mac"]]).toEqual([undefined, [], made]);
        expect(f.p.views.get("box").text).toBe("Explain this repository");
        await until(() => f.home().projects.some((x: any) => x.path === made && x.on));
        // The same again: it's there.
        await f.ask();
        expect(f.row("url").value).toBe("");
        await f.p.run("project", { path: f.m.cwd });
        await f.type(`http://127.0.0.1:${web.port}/tools.git`);
        await until(() => f.row("to"));
        await change();
        await until(() => f.button().label === "Open it");
        expect([f.row("there").label, f.row("error"), f.page().buttons.map((b: any) => b.label)]).toEqual([expect.stringMatching(/^Already cloned in .*\/code\/tools\.$/), undefined, ["Open it", "Clone as tools-2"]]);
        await f.run(f.button());
        await until(() => f.home().cwd === made);
        expect([f.sheet("clone"), f.asked("projects.clone").length]).toEqual([undefined, 1]);
        // Or another copy beside it.
        await f.ask();
        await f.type(`http://127.0.0.1:${web.port}/tools.git`);
        await until(() => f.row("to"));
        if (!f.row("there")) await change();
        await until(() => f.page().buttons[1]);
        await f.run(f.page().buttons[1]);
        await until(() => f.home().cwd === `${made}-2`, 15_000);
        expect([f.asked("projects.clone")[1].name, f.sheet("clone"), existsSync(join(`${made}-2`, ".git"))]).toEqual(["tools-2", undefined, true]);
    } finally {
        void web.stop(true);
        await f.end();
        for (const [k, v] of [["GIT_CONFIG_GLOBAL", saved.global], ["GIT_CONFIG_NOSYSTEM", saved.system]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
}, 40_000);

test("how far a clone is, Cancel, and why one couldn't, in the machine's words", async () => {
    let clone = Promise.withResolvers<unknown>();
    const stopped = Promise.withResolvers<null>();
    let say!: (e: object) => void;
    const f = await cloning({ clone: (_, tell) => ((say = tell), clone.promise), cancel: () => stopped.promise });
    try {
        await f.type("o/repo");
        await f.run(f.button());
        await until(() => f.row("step"));
        expect([f.row("step").label, f.row("url").off, f.button().label, f.page().buttons.length]).toEqual(["Cloning…", true, "Cancel", 1]);
        await until(() => f.row("to")?.off);
        say({ step: "Receiving", percent: 42 });
        await until(() => f.row("percent"));
        expect(f.row("percent")).toMatchObject({ label: "Receiving…", value: "42%", pct: 42 });
        const cancelling = f.run(f.button());
        await until(() => f.row("step")?.label === "Cancelling…");
        expect(f.button().off).toBeTrue();
        clone.reject(new RpcError("Cancelled.", "cancelled"));
        stopped.resolve(null);
        await cancelling;
        // As it was before Clone.
        await until(() => f.button().label === "Clone");
        expect([f.row("url").value, f.row("url").off, f.row("step"), f.row("percent"), f.row("error")]).toEqual(["o/repo", false, undefined, undefined, undefined]);
        expect(f.asked("projects.cloneCancel")).toEqual([{ id: f.asked("projects.clone")[0].id }]);

        for (const [message, code] of [["That isn't a Git URL.", "bad_url"], ["Couldn't get that repository. If it's private, run `gh auth login` in a terminal.", "sign_in"], ["~/code/repo already exists. Choose another place.", "exists"]] as const) {
            clone = Promise.withResolvers();
            const before = f.asked("projects.clone").length;
            await f.run(f.button());
            await until(() => f.asked("projects.clone").length > before);
            clone.reject(new RpcError(message, code));
            await until(() => f.row("error")?.label === message);
            expect([f.row("error").tone, f.row("url").tone, f.button().label]).toEqual(["danger", "danger", "Clone"]);
            await f.type(`o/${code}`);
            expect(f.row("error")).toBeUndefined();
        }
        expect([f.home().cwd, f.said()]).toEqual([f.m.cwd, []]);
        // Closed: gone, and its buttons with it. Asked for again it's a new one.
        const old = f.button();
        await f.p.run("sheet.away", { page: "clone", ...f.sheet("clone").params });
        f.p.tell("close", "clone");
        expect(f.sheet("clone")).toBeUndefined();
        await expect(f.run(old)).rejects.toThrow("no action");
        await f.ask();
        expect(f.row("url").value).toBe("");
    } finally { await f.end(); }
}, 20_000);

test("an older Cavvy says so, by the name its user gave it", async () => {
    const old = () => { throw new RpcError("Unknown method", "unknown_method"); };
    const f = await cloning({ target: old, clone: old });
    try {
        await f.type("o/repo");
        await until(() => f.row("error"));
        expect(f.row("error").label).toBe("Update Cavvy on Den to clone there.");
        await f.run(f.button());
        await until(() => f.asked("projects.clone").length && f.button().label === "Clone");
        expect(f.row("error").label).toBe("Update Cavvy on Den to clone there.");
    } finally { await f.end(); }
}, 20_000);

test("put away, a clone goes on: its page is there again when asked for, and a toast opens the folder", async () => {
    let clone = Promise.withResolvers<unknown>();
    const f = await cloning({ clone: () => clone.promise });
    try {
        await f.type("o/repo");
        await f.run(f.button());
        await until(() => f.row("step") && f.asked("projects.clone").length === 1);
        const first = f.sheet("clone").params;
        const close = async () => { await f.p.run("sheet.away", { page: "clone", ...f.sheet("clone").params }); f.p.tell("close", "clone"); };
        await close();
        expect([f.sheet("clone"), f.asked("projects.cloneCancel")]).toEqual([undefined, []]);
        await f.ask();
        expect([f.row("url").value, f.button().label]).toEqual(["o/repo", "Cancel"]);
        // The first dismissal arriving late isn't this page's.
        await f.p.run("sheet.away", { page: "clone", ...first });
        expect(f.sheet("clone")).toBeTruthy();
        await close();
        // It failed meanwhile: said, and the URL is still there to try again.
        clone.reject(new RpcError("Couldn't reach github.com.", "clone_failed"));
        await until(() => f.said().length);
        expect(f.said()).toEqual(["Couldn't reach github.com."]);
        await f.ask();
        expect([f.row("url").value, f.row("error").label]).toEqual(["o/repo", "Couldn't reach github.com."]);
        clone = Promise.withResolvers();
        await f.run(f.button());
        await until(() => f.row("step") && f.asked("projects.clone").length === 2);
        await close();
        const made = join(f.m.dir, "made");
        mkdirSync(made);
        clone.resolve(await f.m.handle("projects.inspect", { path: made }));
        await until(() => f.said().includes("Cloned made"));
        expect(f.home().cwd).toBe(f.m.cwd);
        // From a session's screen too: New session is gone to.
        await f.p.run("activate", { id: f.m.session });
        const toast = f.p.views.get("toasts").find((t: any) => t.text === "Cloned made");
        expect(toast.actions).toEqual(["Open"]);
        expect(await f.p.run("toast.do", { id: toast.id, i: 0 })).toEqual({ home: true });
        await until(() => f.home().cwd === made);
        expect(f.p.storage["phone.project.Mac"]).toBe(made);
    } finally { await f.end(); }
}, 20_000);

for (const watched of [true, false]) {
    test(`the connection goes while it clones: nothing's stuck, and ${watched ? "New session is in the folder once it's done" : "put away, it's said"}`, async () => {
        let path = "";
        const f = await cloning({ clone: () => new Promise(() => {}), target: () => ({ name: "repo", parent: f.m.dir, path }) });
        path = join(f.m.dir, "repo");
        try {
            await f.type("o/repo");
            await until(() => f.row("to"));
            await f.run(f.button());
            await until(() => f.row("step"));
            f.p.drop();
            await until(() => f.row("error"));
            expect(f.row("error").label).toBe("Disconnected. It may still be cloning, and will be in the project menu when it's done.");
            expect([f.row("step"), f.row("percent"), f.button().label]).toEqual([undefined, undefined, "Clone"]);
            if (!watched) await f.p.run("sheet.away", { page: "clone", ...f.sheet("clone").params });
            // Done there, with nobody told.
            mkdirSync(path);
            await f.m.handle("projects.remember", { path });
            if (watched) await until(() => f.home().cwd === path, 10_000);
            else {
                await until(() => f.said().includes("Cloned repo"), 10_000);
                expect(f.home().cwd).toBe(f.m.cwd);
            }
            expect(f.sheet("clone")).toBeUndefined();
            expect(f.asked("projects.clone")).toHaveLength(1);
        } finally { await f.end(); }
    }, 20_000);
}
