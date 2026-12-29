import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "../src/server/rpc-error";
import { initProject } from "../scripts/native-search/project";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function ask(p: ReturnType<typeof startPhone>, id: string) {
    await until(() => p.views.get("list")?.rows?.some((r: any) => r.id === id));
    p.tell("open", "sheets", "sheets", "{}");
    p.tell("open", "toasts", "toasts", "{}");
    const sheet = () => p.views.get("sheets").up.find((a: any) => a.page === "archive");
    await p.run("archive", { id });
    const a = await until(sheet);
    p.tell("open", "form", "page:archive", JSON.stringify(a.params));
    const page = () => p.views.get("form");
    const button = (id: string) => page()?.buttons?.find((r: any) => r.id === id);
    const run = (r: any, extra = {}) => p.run(r.do[0], { ...r.do[1], ...extra });
    await until(() => button("only"));
    return { sheet, page, button, run, seq: a.params.seq, close: () => {
        p.tell("close", "form");
        return p.run("sheet.away", { page: "archive", seq: a.params.seq });
    } };
}

test("an archive tap confirms only the ignored files the phone showed", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    try {
        // A real worktree with its commit on a private, local remote.
        const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: m.cwd, stdio: "pipe" }).toString();
        const bare = join(m.dir, "origin.git");
        git("init", "-q", "--bare", bare);
        git("remote", "add", "origin", bare);
        git("push", "-q", "origin", "main");
        writeFileSync(join(m.cwd, ".git", "info", "exclude"), "*.tmp\n");
        const { path } = await m.handle("projects.createWorktree", { path: m.cwd, branch: "draft" }) as { path: string };
        const { state: { id } } = await m.handle("session.create", { cwd: path }) as { state: { id: string } };
        await m.handle("session.send", { id, text: "hello" });
        writeFileSync(join(path, "one.tmp"), "first");
        await until(() => p.views.get("list")?.rows.some((r: any) => r.id === id && r.status === "done"));
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", {});
        await p.run("project", { path });
        const home = () => p.views.get("home");
        await until(() => home()?.cwd === path && home()?.git);
        const { sheet, page, button, run } = await ask(p, id);
        const first = button("remove");
        expect(first?.label).toBe("Archive and remove worktree");
        await run(first);
        expect(JSON.stringify(page())).toContain("one.tmp");
        const second = button("remove");
        expect(second.label).toBe("Delete them and remove");
        await run(first);
        expect(existsSync(path)).toBeTrue();
        writeFileSync(join(path, "two.tmp"), "second");
        await run(second);
        expect(JSON.stringify(page())).toContain("two.tmp");
        await run(second);
        expect(existsSync(path)).toBeTrue();
        await run(button("remove"));
        expect(sheet()).toBeUndefined();
        expect(existsSync(path)).toBeFalse();
        expect(git("branch", "--list", "draft")).toContain("draft");
        await until(() => home()?.cwd === m.cwd && home()?.git);
        const toast = p.views.get("toasts").find((t: any) => t.text.includes("worktree removed"));
        await p.run("toast.do", { id: toast.id });
        await until(() => p.views.get("list").rows.some((r: any) => r.id === id));
        expect(existsSync(path)).toBeFalse();
    } finally { p.end(); await m.stop(); }
}, 30_000);

type Machine = Awaited<ReturnType<typeof startMachine>>;
function fakeOffer(m: Machine, removable = true) {
    const calls: { method: string; params: any }[] = [];
    const handle = m.engine.handle;
    const worktree = { path: join(m.cwd, ".claude", "worktrees", "branch"), main: m.cwd };
    const answer = {
        trust: async (): Promise<unknown> => null,
        archive: async (): Promise<unknown> => ({ archived: true, removed: true }),
    };
    m.engine.handle = async (client, method, params) => {
        if (method === "session.archiveOffer") return { worktree, removable, reason: removable ? undefined : "Unpushed commits." };
        if (method !== "session.archive" && method !== "projects.trust") return handle.call(m.engine, client, method, params);
        calls.push({ method, params });
        return method === "projects.trust" ? answer.trust() : answer.archive();
    };
    return { calls, answer, worktree };
}

test("the phone only trusts the requested folder on an unopened session's machine, and stops when closed", async () => {
    const m = await startMachine();
    const { calls, answer } = fakeOffer(m);
    const p = startPhone(m);
    const wait = Promise.withResolvers<void>();
    try {
        answer.archive = async () => { throw new RpcError("Trust this folder", "needs_trust", m.cwd); };
        answer.trust = () => wait.promise;
        const a = await ask(p, m.session);
        const first = a.button("remove");
        await a.run(first);
        const trust = a.button("remove");
        expect(trust.label).toBe("Trust and remove");
        await a.run(first);
        await a.run(trust, { trust: join(m.cwd, "other") });
        expect(calls).toHaveLength(1);
        const result = a.run(trust);
        await until(() => calls.length > 1);
        expect(calls[1]).toEqual({ method: "projects.trust", params: { path: m.cwd, trust: true } });
        await a.run(trust);
        await a.close();
        const next = await ask(p, m.session);
        await p.run("sheet.away", { page: "archive", seq: a.seq });
        expect(next.sheet()?.params.seq).toBe(next.seq);
        wait.resolve();
        await result;
        expect(calls).toHaveLength(2);
        expect(next.sheet()).toBeDefined();
        expect(next.button("remove").label).toBe("Archive and remove worktree");
        expect(next.button("remove").do[0]).not.toBe(first.do[0]);
    } finally { wait.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("Archive only never removes a kept worktree or closes a later request", async () => {
    const m = await startMachine();
    const { calls, answer } = fakeOffer(m, false);
    const p = startPhone(m);
    const hold = Promise.withResolvers<void>();
    try {
        answer.archive = () => hold.promise;
        const a = await ask(p, m.session);
        expect(a.button("remove")).toBeUndefined();
        expect(JSON.stringify(a.page())).toContain("Unpushed commits.");
        const only = a.button("only");
        const result = a.run(only);
        await until(() => calls.length === 1);
        await a.run(only);
        await a.close();
        const next = await ask(p, m.session);
        hold.resolve();
        await result;
        expect(calls).toEqual([{ method: "session.archive", params: { id: m.session, archived: true } }]);
        expect(next.sheet()).toBeDefined();
        expect(p.views.get("toasts").some((t: any) => t.text.includes("Unpushed commits"))).toBeTrue();
        const late = Promise.withResolvers<void>();
        answer.archive = () => late.promise;
        const refused = next.run(next.button("only"));
        await until(() => calls.length === 2);
        await next.close();
        late.reject(new Error("Could not archive"));
        await refused;
        expect(p.views.get("toasts").some((t: any) => t.text.includes("Could not archive"))).toBeTrue();
    } finally { hold.resolve(); p.end(); await m.stop(); }
}, 30_000);


test("an archive on an older machine names the worktree when no trust folder came back", async () => {
    const m = await startMachine();
    const { calls, answer, worktree } = fakeOffer(m);
    const p = startPhone(m);
    try {
        answer.archive = async () => { throw new RpcError("Trust first", "needs_trust"); };
        const a = await ask(p, m.session);
        await a.run(a.button("remove"));
        const trust = a.button("remove");
        expect(trust.label).toBe("Trust and remove");
        expect(a.page().sections.some((s: any) => s.rows?.some((r: any) => JSON.stringify(r).includes(worktree.path)))).toBeTrue();
        answer.archive = async () => ({ archived: true, removed: true });
        await a.run(trust);
        expect(calls.map((c) => c.method)).toEqual(["session.archive", "projects.trust", "session.archive"]);
        expect(calls[1]?.params).toEqual({ path: worktree.path, trust: true });
        expect(a.sheet()).toBeUndefined();
    } finally { p.end(); await m.stop(); }
}, 30_000);

test("an unreadable trust folder can never turn into permission for a shorter path", async () => {
    const m = await startMachine();
    const { calls, answer } = fakeOffer(m);
    const p = startPhone(m);
    try {
        const a = await ask(p, m.session);
        for (const folder of ["a\0b", "/".padEnd(66_000, "x")]) {
            answer.archive = async () => { throw new RpcError("Trust here", "needs_trust", folder); };
            await a.run(a.button("remove"));
            expect(a.button("remove").label).toBe("Archive and remove worktree");
            expect(JSON.stringify(a.page())).toContain("folder to trust couldn't be read");
        }
        expect(calls.map((c) => c.method)).toEqual(["session.archive", "session.archive"]);
    } finally { p.end(); await m.stop(); }
}, 30_000);
