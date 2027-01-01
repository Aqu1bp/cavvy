import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { RpcError } from "../src/server/rpc-error";
import { branchReply } from "../scripts/native-search/branches";
import { initProject } from "../scripts/native-search/project";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("phone branches use the open session and preserve a pasted PR's repository", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const requests: string[] = [], checkouts: string[] = [], lookups: string[] = [];
    const handle = m.engine.handle;
    m.engine.handle = async (client, method, params) => {
        if (method === "session.gitPrState") {
            lookups.push((params as { id: string }).id);
            return JSON.parse(branchReply(JSON.stringify({ id: 1, method, params }), true)!).result;
        }
        if (method === "git.sync") return { branch: "main", upstream: "origin/main", ahead: 0, behind: 1 };
        if (method === "git.pull") throw new Error("Local changes");
        if (method === "git.branches") {
            requests.push(method);
            return {
                current: "main", local: [
                    { name: "main", upstream: "origin/main" }, { name: "elsewhere", worktree: m.cwd },
                    { name: "gone", worktree: "/example/gone", worktreeGone: true },
                ], remote: [{ name: "origin/main" }, { name: "origin/other" }],
            } as never;
        }
        if (method === "git.pullRequests") {
            requests.push(method);
            return { repo: "example/one", prs: [{ number: 42, title: "Local fix", branch: "topic", author: "developer", draft: true, fork: false }] } as never;
        }
        if (method === "git.prWorktree") {
            checkouts.push((params as { pr: string }).pr);
            throw new Error("Different repository");
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const id = m.session;
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
        p.tell("open", "branches", "page:git", JSON.stringify({ id }));
        const rows = () => p.views.get("branches")?.sections.flatMap((s: any) => s.rows) ?? [];
        const row = (key: string) => rows().find((r: any) => r.id === key);
        await until(() => row("w:elsewhere"));
        expect(row("w:elsewhere").do[1].session).toBe(id);
        await until(() => row("openpr"));
        expect(row("openpr").label).toBe("Pull request #17");
        const other = (await m.handle("session.create", { cwd: m.cwd })).state.id;
        await m.handle("session.send", { id: other, text: "Newer session" });
        await until(() => row("w:elsewhere")?.do[1].session === other);
        await m.handle("session.archive", { id: other, archived: true });
        await until(() => row("w:elsewhere")?.do[1].session === id);
        expect(row("l:main").do).toBeUndefined();
        expect(row("l:gone").detail).toContain("Folder missing");
        expect(row("r:origin/main")).toBeUndefined();
        expect(row("r:origin/other")).toBeDefined();
        const search = (text: string) => p.run(p.views.get("branches").search.do[0], { text });
        await search("main");
        expect(row("openpr")).toBeUndefined();
        expect(lookups).toEqual([id]);
        expect(row("create")).toBeUndefined();
        await search("#42");
        expect(row("create")).toBeUndefined();
        expect(row("pr").do[1].ref).toBe("#42");
        await p.run(row("kind").do[0], { value: "pr" });
        await until(() => row("42"));
        await search("developer");
        expect(row("42").label).toContain("Local fix");
        await search("99");
        expect(row("n99").do[1].ref).toBe("99");
        const url = "https://github.com/example/two/pull/42";
        await search(url);
        const action = rows().find((r: any) => r.do?.[0]?.startsWith("git.pr:")).do;
        await p.run(action[0], action[1]);
        expect(checkouts).toEqual([url]);
        expect(row("42")).toBeUndefined();
        expect(row("note").label).toContain("Different repository");
        expect(requests).toEqual(["git.branches", "git.pullRequests"]);
        // A refused pull can still have fetched new branches.
        await p.run(row("kind").do[0], { value: "branch" });
        await p.run(row("pull").do[0], {});
        await until(() => requests.length === 3);
        expect(requests[2]).toBe("git.branches");
        expect(row("note").label).toContain("local changes");
    } finally { p.end(); await m.stop(); }
}, 30_000);

type Phone = ReturnType<typeof startPhone>;
type Machine = Awaited<ReturnType<typeof startMachine>>;
async function openGit(m: Machine, p: Phone) {
    const params = JSON.stringify({ id: m.session });
    await until(() => p.views.get("list")?.rows?.length);
    p.tell("open", "session", "session", params);
    await p.run("activate", { id: m.session });
    await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
    p.tell("open", "toasts", "toasts", "{}");
    return async () => {
        p.tell("open", "git", "page:git", params);
        const sheet = () => p.views.get("git");
        const row = (id: string) => sheet()?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === id);
        const run = (r: any, params = {}) => p.run(r.do[0], { ...r.do[1], ...params });
        const search = (text: string) => run(sheet().search, { text });
        await until(() => row("l:main"));
        return { run, row, search, close: () => p.tell("close", "git") };
    };
}

for (const offline of [false, true]) test(`opening Git early waits for the session's ${offline ? "error" : "folder"}`, async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, ready = Promise.withResolvers<void>();
    const branches: unknown[] = [];
    let opening = false;
    m.engine.handle = async (client, method, params) => {
        if (method === "session.open") {
            opening = true;
            await ready.promise;
            if (offline) throw new RpcError("Connection refused", "disconnected");
        }
        if (method === "git.branches") branches.push(params);
        return handle.call(m.engine, client, method, params);
    };
    try {
        const id = m.session, params = JSON.stringify({ id });
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "session", "session", params);
        const going = p.run("activate", { id });
        await until(() => opening);
        p.tell("open", "git", "page:git", params);
        const view = () => p.views.get("git");
        expect(view().loading).toBe(true);
        expect(view().search).toBeUndefined();
        ready.resolve();
        await going;
        await until(() => !view().loading);
        if (offline) {
            expect(view().error).toContain("Connection refused");
            expect(branches).toEqual([]);
        } else {
            expect(branches).toEqual([{ cwd: m.cwd, sessionId: m.session }]);
            expect(view().search).toBeDefined();
        }
    } finally { ready.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("the trust button belongs to one failed branch request, even when both name the same folder", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, trust = Promise.withResolvers<void>();
    const actions: string[] = [];
    m.engine.handle = async (client, method, params: any) => {
        if (method === "git.createBranch") {
            actions.push("create " + params.name);
            throw new RpcError("Trust this folder", "needs_trust", m.cwd);
        }
        if (method === "projects.trust") {
            actions.push("trust " + params.path);
            if (params.path === m.cwd) await trust.promise;
            return null;
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const open = await openGit(m, p);
        const { run, row, search, close } = await open();
        await search("first");
        await run(row("create"));
        const old = row("trust");
        await search("second");
        expect(row("trust")).toBeUndefined();
        await run(row("create"));
        const next = row("trust");
        expect(next).toBeDefined();
        await run(next, { folder: "/elsewhere" });
        expect(actions).toEqual(["create first", "create second"]);
        const stale = run(old);
        const waiting = run(next);
        await until(() => actions.length >= 3);
        const twice = run(next);
        close();
        const reopened = await open();
        trust.resolve();
        await Promise.all([stale, waiting, twice]);
        expect(actions).toEqual(["create first", "create second", "trust " + m.cwd]);
        expect(reopened.row("trust")).toBeUndefined();
        expect(reopened.row("l:main")).toBeDefined();
    } finally { trust.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("checkout stays busy while opening its session, and failure stays in the dialog", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, hold = Promise.withResolvers<void>();
    const calls: string[] = [];
    m.engine.handle = async (client, method, params: any) => {
        if (method === "git.prWorktree") {
            calls.push("checkout " + params.pr);
            return { path: m.cwd, branch: "preview", pr: { number: 12, title: "Review", url: "https://example.invalid/12", state: "OPEN" } };
        }
        if (method === "session.create") {
            calls.push("session");
            await hold.promise;
            throw new RpcError("Can't open the PR session", "busy");
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const open = await openGit(m, p);
        const { run, row, search } = await open();
        await search("#12");
        const pick = row("pr");
        const result = run(pick).catch((e) => e);
        await until(() => calls.length >= 2);
        const busy = row("pr").busy;
        const again = run(pick).catch((e) => e);
        hold.resolve();
        await Promise.all([result, again]);
        expect(calls).toEqual(["checkout #12", "session"]);
        expect(row("note").label).toContain("Can't open the PR session");
        expect(busy).toBe(true);
        expect(!!row("pr").busy).toBeFalse();
    } finally { hold.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("closing while checking out neither creates a new session nor closes the next dialog", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, hold = Promise.withResolvers<void>();
    const calls: string[] = [];
    m.engine.handle = async (client, method, params: any) => {
        if (method === "git.prWorktree") {
            calls.push("checkout " + params.pr);
            await hold.promise;
            return { path: m.cwd, branch: "preview", pr: { number: 12, title: "Review", url: "https://example.invalid/12", state: "OPEN" } };
        }
        if (method === "session.create") calls.push("session");
        return handle.call(m.engine, client, method, params);
    };
    try {
        const open = await openGit(m, p);
        const first = await open();
        await first.search("#12");
        const pick = first.row("pr");
        const result = first.run(pick);
        await until(() => calls.length === 1);
        first.close();
        const next = await open();
        await next.search("#14");
        hold.resolve();
        expect(await result).toBeNull();
        expect(calls).toEqual(["checkout #12"]);
        expect(next.row("pr").do[0]).not.toBe(pick.do[0]);
        expect(next.row("pr").do[1].ref).toBe("#14");
    } finally { hold.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("after trusting a checkout the phone opens its session once with the original PR draft", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const calls: string[] = [];
    let trusted = false;
    m.engine.handle = async (client, method, params: any) => {
        if (method === "git.prWorktree") {
            calls.push(`checkout ${params.pr}`);
            return { path: m.cwd, branch: "topic", pr: { number: 4, title: "Earlier", url: "https://example.invalid/4", state: "OPEN" } };
        }
        if (method === "session.create") {
            calls.push(`open ${params.project}`);
            if (!trusted) throw new RpcError("Trust before opening", "needs_trust");
        }
        if (method === "projects.trust") {
            calls.push(`trust ${params.path}`);
            trusted = true;
            return null;
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const open = await openGit(m, p);
        const { run, row, search } = await open();
        await search("#4");
        await run(row("pr"));
        expect(row("note").label).toContain(m.cwd);
        const result = await run(row("trust"));
        expect(calls).toEqual(["checkout #4", "open " + m.cwd, "trust " + m.cwd, "open " + m.cwd]);
        expect(result.close).toBe(1);
        expect(result.open).toBeTruthy();
        expect(result.open).not.toBe(m.session);
        p.tell("open", "box", "box", JSON.stringify({ id: result.open }));
        await until(() => p.views.get("box")?.text);
        expect(p.views.get("box").text).toBe("Pull request #4: Earlier\nhttps://example.invalid/4\n\n");
    } finally { p.end(); await m.stop(); }
}, 30_000);

test("a branch created from the phone really switches, then the previous branch can be picked again", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    try {
        const open = await openGit(m, p);
        const name = () => execFileSync("git", ["branch", "--show-current"], { cwd: m.cwd, encoding: "utf8" }).trim();
        const first = await open();
        await first.search("review/notes");
        const create = first.row("create");
        expect(await first.run(create)).toEqual({ close: 1 });
        expect(name()).toBe("review/notes");
        first.close();
        const next = await open();
        expect(next.row("l:review/notes").on).toBeTrue();
        expect(next.row("l:main").do[0]).not.toBe(create.do[0]);
        expect(await next.run(next.row("l:main"))).toEqual({ close: 1 });
        expect(name()).toBe("main");
    } finally { p.end(); await m.stop(); }
}, 30_000);

test("a trust refusal arriving after the query changed cannot ask to run the old command", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, hold = Promise.withResolvers<void>();
    const calls: string[] = [];
    m.engine.handle = async (client, method, params: any) => {
        if (method === "git.createBranch") {
            calls.push(params.name);
            await hold.promise;
            throw new RpcError("Trust to create this branch", "needs_trust", m.cwd);
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const open = await openGit(m, p);
        const { row, run, search } = await open();
        await search("original");
        const result = run(row("create"));
        await until(() => calls.length === 1);
        await search("different");
        hold.resolve();
        await result;
        expect(row("trust")).toBeUndefined();
        expect(row("create").do[1].name).toBe("different");
        expect(calls).toEqual(["original"]);
    } finally { hold.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("GitHub sign-in belongs to the visible request, with one answer per tap sequence", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, hold = Promise.withResolvers<void>();
    const calls: string[] = [];
    let signedIn = false;
    m.engine.handle = async (client, method, params: any) => {
        if (method === "git.pullRequests") {
            calls.push("list");
            if (!signedIn) throw new RpcError("Sign in to list pull requests", "sign_in");
            return { repo: "example/test", prs: [{ number: 3, title: "Third", branch: "three", author: "test" }] } as never;
        }
        if (method === "session.askSignIn") {
            calls.push(params.target + " " + params.id);
            await hold.promise;
            signedIn = true;
            return "signed-in";
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const open = await openGit(m, p);
        const { row, run } = await open();
        await run(row("kind"), { value: "pr" });
        const button = await until(() => row("signin"));
        const signing = run(button);
        await until(() => calls.length === 2);
        const second = run(button);
        hold.resolve();
        await Promise.all([signing, second]);
        await until(() => row("3"));
        expect(row("signin")).toBeUndefined();
        await run(button);
        expect(calls).toEqual(["list", "gh " + m.session, "list"]);
    } finally { hold.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("the worktree picker changes Home once and closes only its own page", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, hold = Promise.withResolvers<void>();
    let looking = false;
    try {
        const { path } = await m.handle("projects.createWorktree", { path: m.cwd, branch: "topic" }) as { path: string };
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", {});
        await p.run("project", { path: m.cwd });
        const home = () => p.views.get("home");
        await until(() => home()?.git && !home().asking && home().cwd === m.cwd);
        m.engine.handle = async (client, method, params: any) => {
            if (method === "projects.inspect" && params.path === path) {
                looking = true;
                await hold.promise;
            }
            return handle.call(m.engine, client, method, params);
        };
        const open = async () => {
            p.tell("open", "git", "page:git", JSON.stringify({ cwd: m.cwd }));
            return until(() => p.views.get("git")?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === "w:topic"));
        };
        const old = await open();
        const first = p.run(old.do[0], old.do[1]);
        await until(() => looking);
        p.tell("close", "git");
        const next = await open();
        hold.resolve();
        expect(await first).toBeNull();
        expect(home().cwd).toBe(m.cwd);
        expect(await p.run(next.do[0], next.do[1])).toEqual({ close: 1, home: true });
        await until(() => home().cwd === path);
    } finally { hold.resolve(); p.end(); await m.stop(); }
}, 30_000);
