import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initProject } from "../scripts/native-search/project";
import { RpcError } from "../src/server/rpc-error";
import { startMachine, startPhone, until } from "./helpers/phone-core";

const plan = "release-plan";
const text = "# Release\n\nCheck the notes.";

async function sheet(m: Awaited<ReturnType<typeof startMachine>>, p: ReturnType<typeof startPhone>) {
    const id = m.session;
    await until(() => p.views.get("list")?.rows.length);
    p.tell("open", "toasts", "toasts", "{}");
    await p.run("activate", { id });
    m.engine.runtimes.get(id)!.session.addPlan(plan, text);
    const open = (kind: string, key = "form", tool = plan) => p.tell("open", key, "page:plan", JSON.stringify({ id, plan: tool, kind }));
    const page = (key = "form") => p.views.get(key);
    const row = (name: string, key?: string) => page(key)?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === name);
    const button = (key?: string) => page(key)?.buttons?.[0];
    const run = (r: any, extra = {}) => p.run(r.do[0], { ...r.do[1], ...extra });
    return { id, page, open, row, button, run };
}

test("a late file-exists error for A never authorizes replacing B, even with a stale tap", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const gate = Promise.withResolvers<void>();
    try {
        const { open, row, button, run } = await sheet(m, p);
        const a = join(m.cwd, "a.md"), b = join(m.cwd, "b.md");
        writeFileSync(a, "original A");
        writeFileSync(b, "original B");
        const handle = m.engine.handle;
        const saves: any[] = [];
        m.engine.handle = async (c, method, params) => {
            if (method === "session.savePlan") {
                saves.push(params);
                await gate.promise;
            }
            return handle.call(m.engine, c, method, params);
        };
        open("save");
        const path = await until(() => row("path"));
        await run(path, { text: a, edit: 1 });
        const save = button();
        const first = run(save), again = run(save);
        await until(() => saves.length);
        await run(path, { text: b, edit: 2 });
        gate.resolve();
        await Promise.all([first, again]);
        expect(saves).toHaveLength(1);
        expect(row("path")).toMatchObject({ value: a, ack: 2 });
        const replaceA = button();
        expect(replaceA.label).toBe("Replace");
        await run(path, { text: b, edit: 3 });
        await run(replaceA);
        expect(readFileSync(b, "utf8")).toBe("original B");
        expect(button().label).toBe("Save");
        await run(button());
        expect(button().label).toBe("Replace");
        await run(replaceA);
        expect(readFileSync(b, "utf8")).toBe("original B");
        expect(await run(button())).toMatchObject({ close: 1 });
        expect(readFileSync(a, "utf8")).toBe("original A");
        expect(readFileSync(b, "utf8").trim()).toBe(text);
        expect(saves.map((s) => [s.path, s.replace])).toEqual([[a, false], [b, false], [b, true]]);
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);

test("closing a plan sheet retires its buttons and a late save cannot dismiss another page", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const gate = Promise.withResolvers<void>();
    try {
        const { open, row, button, run } = await sheet(m, p);
        let saves = 0;
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.savePlan") { saves++; await gate.promise; }
            return handle.call(m.engine, c, method, params);
        };
        open("save");
        await until(() => row("path"));
        await run(row("here"));
        const file = row("path").value;
        expect(file).toStartWith(join(m.cwd, "plans") + "/");
        const old = button();
        const held = run(old);
        await until(() => saves);
        p.tell("close", "form");
        open("save", "next");
        const fresh = await until(() => row("path", "next"));
        await run(fresh, { text: "other.md", edit: 1 });
        gate.resolve();
        expect((await held)?.close).toBeUndefined();
        expect(existsSync(file)).toBeTrue();
        await expect(run(old)).rejects.toThrow("no action");
        expect(saves).toBe(1);
        expect(row("path", "next").value).toBe("other.md");
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);

test("a plan trusts only the folder requested and stops after trust if its sheet closes", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const gate = Promise.withResolvers<void>();
    try {
        const { open, row, button, run } = await sheet(m, p);
        const handle = m.engine.handle;
        const creates: any[] = [], trusts: any[] = [];
        m.engine.handle = async (c, method, params) => {
            if (method === "session.implementPlan") {
                creates.push(params);
                throw new RpcError("Trust the project", "needs_trust", m.cwd);
            }
            if (method === "projects.trust") {
                trusts.push(params);
                await gate.promise;
                return {} as never;
            }
            return handle.call(m.engine, c, method, params);
        };
        open("worktree");
        const field = await until(() => row("branch"));
        await run(field, { text: "release/next", edit: 1 });
        await run(button());
        const trust = button();
        expect(trust.label).toBe("Trust and continue");
        expect(row("trust").label).toContain(m.cwd);
        await run(field, { text: "release/last", edit: 2 });
        expect(button().label).toBe("Create and start");
        await run(trust);
        expect(trusts).toEqual([]);
        await run(button());
        await run(button(), { trust: "/unrelated" });
        expect(trusts).toEqual([]);
        const held = run(button());
        await until(() => trusts.length);
        expect(row("branch").off).toBeTrue();
        p.tell("close", "form");
        gate.resolve();
        expect((await held)?.open).toBeUndefined();
        expect(trusts).toEqual([{ path: m.cwd, trust: true }]);
        expect(creates.map((r) => r.branch)).toEqual(["release/next", "release/last"]);
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);

test("the phone implements the named plan in the selected Git worktree and opens its session", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    try {
        const { id, open, row, button, run, page } = await sheet(m, p);
        open("view");
        const tree = await until(() => button());
        expect(tree.off).toBeFalse();
        await run(tree);
        await run(row("branch"), { text: " ship/next ", edit: 1 });
        await run(row("base"), { text: "missing-base", edit: 1 });
        await run(row("acceptEdits"));
        const target = join(m.cwd, ".claude", "worktrees", "ship-next");
        expect(page().sections[0].foot).toEndWith("worktrees/ship-next");
        await run(button());
        expect(page().sections[1].foot).toContain("missing-base");
        expect(existsSync(target)).toBeFalse();
        await run(row("base"), { text: " main ", edit: 2 });
        const result = await run(button());
        expect(result.open).toBeString();
        expect(result.open).not.toBe(id);
        const next = m.engine.runtimes.get(result.open)!;
        expect(next.view.state.cwd).toBe(target);
        expect(next.view.state.mode).toBe("acceptEdits");
        expect(next.session.planLinks).toMatchObject([{ role: "from", base: "main" }]);
        expect(m.engine.runtimes.get(id)!.session.planLinks).toMatchObject([{ role: "to", base: "main" }]);
    } finally {
        p.end();
        await m.stop();
    }
}, 20_000);

test("a kept checkout can only resume there, then a delivery failure offers the existing session", async () => {
    const m = await startMachine({ older: 1, archived: 0 }, { project: initProject });
    const p = startPhone(m);
    try {
        const { open, row, button, run, page } = await sheet(m, p);
        const calls: any[] = [];
        const handle = m.engine.handle;
        const path = join(m.cwd, ".claude/worktrees/ship-next"), folder = join(path, "nested");
        m.engine.handle = async (c, method, params) => {
            if (method === "session.implementPlan") {
                calls.push(params);
                const made = { path, branch: "ship/next" };
                if (calls.length === 1) return { ...made, failed: { message: "Missing permissions" } };
                if (calls.length === 2) return { ...made, failed: { code: "needs_trust", folder, message: "Trust this folder" } };
                return { ...made, sessionId: m.older[0], failed: { message: "Could not send" } };
            }
            if (method === "projects.trust") { calls.push(params); return {}; }
            return handle.call(m.engine, c, method, params);
        };
        open("worktree");
        const branch = await until(() => row("branch"));
        await run(branch, { text: "ship/next", edit: 1 });
        await run(row("base"), { text: "release-v2", edit: 1 });
        const create = button();
        await run(create);
        expect(row("branch").off).toBeTrue();
        expect(row("base").off).toBeTrue();
        await run(branch, { text: "wrong", edit: 2 });
        await run(row("base"), { text: "wrong", edit: 2 });
        await run(create);
        expect(calls).toHaveLength(1);
        const retry = button();
        expect(retry.label).toBe("Start the session");
        await run(retry);
        expect(button().label).toBe("Trust and continue");
        expect(JSON.stringify(page().sections)).toContain(folder);
        await run(retry);
        expect(calls).toHaveLength(2);
        await run(button());
        expect(row("failed").label).toContain("Could not send");
        expect(button().label).toBe("Open the session");
        expect(await run(button())).toMatchObject({ open: m.older[0] });
        const req = { id: m.session, toolId: plan, branch: "ship/next", base: "release-v2", mode: "default" };
        expect(calls).toEqual([req, { ...req, resume: path }, { path: folder, trust: true }, { ...req, resume: path }]);
    } finally {
        p.end();
        await m.stop();
    }
}, 20_000);

test("leaving a plan while the new session loads does not open it over another sheet", async () => {
    const m = await startMachine({ older: 1, archived: 0 }, { project: initProject });
    const p = startPhone(m);
    const gate = Promise.withResolvers<void>();
    try {
        const { open, row, button, run } = await sheet(m, p);
        const handle = m.engine.handle;
        let opening = false;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.implementPlan") return { path: join(m.cwd, "tree"), branch: "release", sessionId: m.older[0] };
            if (method === "session.open" && params.id === m.older[0]) {
                opening = true;
                await gate.promise;
            }
            return handle.call(m.engine, c, method, params);
        };
        open("worktree");
        await until(() => row("branch"));
        const held = run(button());
        await until(() => opening);
        p.tell("close", "form");
        gate.resolve();
        expect((await held)?.open).toBeUndefined();
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);

test("a plan remains readable outside Git and a missing plan has a visible error", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    try {
        const { open, page, row, button } = await sheet(m, p);
        open("view");
        await until(() => row("plan"));
        expect(button().off).toBeTrue();
        expect(page().buttons[1].off).toBeFalsy();
        open("worktree", "direct");
        await until(() => row("git", "direct"));
        expect(button("direct")).toBeUndefined();
        open("save", "missing", "other-plan");
        await until(() => page("missing") && !page("missing").loading);
        expect(page("missing").error).toBeTruthy();
        expect(button("missing")).toBeUndefined();
    } finally {
        p.end();
        await m.stop();
    }
}, 20_000);
