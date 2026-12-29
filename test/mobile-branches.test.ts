import { expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("phone branches use the open session and preserve a pasted PR's repository", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const requests: string[] = [], checkouts: string[] = [];
    const handle = m.engine.handle;
    m.engine.handle = async (client, method, params) => {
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
        const other = (await m.handle("session.create", { cwd: m.cwd })).state.id;
        await m.handle("session.send", { id: other, text: "Newer session" });
        await until(() => row("w:elsewhere")?.do[1].session === other);
        await m.handle("session.archive", { id: other, archived: true });
        await until(() => row("w:elsewhere")?.do[1].session === id);
        expect(row("l:main").do).toBeUndefined();
        expect(row("l:gone").detail).toContain("Folder missing");
        expect(row("r:origin/main")).toBeUndefined();
        expect(row("r:origin/other")).toBeDefined();
        const search = (text: string) => p.run("git.q", { text });
        await search("main");
        expect(row("create")).toBeUndefined();
        await search("#42");
        expect(row("create")).toBeUndefined();
        expect(row("pr").do[1].ref).toBe("#42");
        await p.run("git.kind", { value: "pr" });
        await until(() => row("42"));
        await search("developer");
        expect(row("42").label).toContain("Local fix");
        await search("99");
        expect(row("n99").do[1].ref).toBe("99");
        const url = "https://github.com/example/two/pull/42";
        await search(url);
        const action = rows().find((r: any) => r.do?.[0] === "git.pr").do;
        await p.run(action[0], action[1]);
        expect(checkouts).toEqual([url]);
        expect(row("42")).toBeUndefined();
        expect(row("note").label).toContain("Different repository");
        expect(requests).toEqual(["git.branches", "git.pullRequests"]);
        // A refused pull can still have fetched new branches.
        await p.run("git.kind", { value: "branch" });
        await p.run("git.pull");
        await until(() => requests.length === 3);
        expect(requests[2]).toBe("git.branches");
        expect(row("note").label).toContain("local changes");
    } finally { p.end(); await m.stop(); }
}, 30_000);
