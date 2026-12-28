import { expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import { RpcError } from "../src/server/rpc-error";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("project search keeps earlier matches on the phone without sending them again while typing", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const calls: string[] = [];
    const pending = new Map<string, ReturnType<typeof Promise.withResolvers<never>>>();
    let cancels = 0;
    m.engine.handle = async (client, method, params) => {
        if (method === "fs.searchCancel") cancels++;
        if (method === "fs.search") {
            const q = (params as { query: string }).query;
            calls.push(q);
            if (q === "cancelled") return { cancelled: true, files: [], matches: 0 } as never;
            if (q.startsWith("hold")) {
                const job = Promise.withResolvers<never>();
                pending.set(q, job);
                return job.promise;
            }
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const id = m.session, params = JSON.stringify({ id });
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "session", "session", params);
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
        const view = () => p.views.get("one");
        p.tell("open", "one", "project-search", params);
        let rev = 0;
        const ask = (query: string, flags = {}) => p.run(view().action, { query, rev: ++rev, ...flags });
        const reply = () => until(() => view().rev === rev && view());

        await ask("team guide");
        const first = await reply();
        expect(first.line).toBe("1 result in 1 file");
        expect(first.files[0]).toMatchObject({ path: "team guide.md", hits: [{ line: 1, preview: { ranges: [[2, 12]] } }] });
        for (const q of ["t", "te", "tea", "team"]) await ask(q);
        await ask("team guide", { caseSensitive: true });
        expect(view()).toBe(first);
        expect((await reply()).line).toBe("No results");
        expect(calls).toEqual(["team guide", "team guide"]);
        await ask("guid", { wholeWord: true });
        expect((await reply()).matches).toBe(0);
        await ask("Team .+", { regex: true });
        expect((await reply()).matches).toBe(1);

        await ask("hold-old");
        await until(() => pending.has("hold-old"));
        await ask("team");
        const fresh = await reply();
        pending.get("hold-old")!.reject(new Error("Too late"));
        await ask("hold-clear");
        await until(() => pending.has("hold-clear"));
        expect(view()).toBe(fresh);
        await ask(" ");
        expect((await reply()).files).toBeUndefined();
        await until(() => cancels === 1);
        pending.get("hold-clear")!.resolve(first as never);
        await ask("cancelled");
        expect((await reply()).error).toBe("Search cancelled");
        await ask("[", { regex: true });
        expect((await reply()).error).toBeTruthy();

        await ask("hold-one");
        await until(() => pending.has("hold-one"));
        p.tell("open", "two", "project-search", params);
        const two = () => p.views.get("two");
        await p.run(two().action, { query: "hold-two", rev: 1 });
        await until(() => pending.has("hold-two"));
        p.tell("close", "one");
        pending.get("hold-one")!.reject(new Error("Closed"));
        pending.get("hold-two")!.resolve(first as never);
        await until(() => two().matches === 1);
        expect(cancels).toBe(1);
        await p.run(two().action, { query: "hold-close", rev: 2 });
        await until(() => pending.has("hold-close"));
        p.tell("close", "two");
        await until(() => cancels === 2);
        p.tell("open", "queued", "project-search", params);
        await p.run(p.views.get("queued").action, { query: "closed", rev: 1 });
        p.tell("close", "queued");
        await Bun.sleep(250);
        expect(calls).not.toContain("closed");
        expect(cancels).toBe(2);
    } finally {
        for (const job of pending.values()) job.reject(new Error("Finished"));
        p.end();
        await m.stop();
    }
}, 30_000);

test("a superseded search in Home cannot restart from a late project inspection", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]),
        "phone.project.Mac": m.cwd,
    } });
    const release = Promise.withResolvers<void>();
    try {
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", { on: "Mac" });
        await until(() => p.views.get("home")?.cwd === m.cwd && !p.views.get("home").asking);
        const handle = m.engine.handle, calls: string[] = [];
        let inspections = 0;
        m.engine.handle = async (client, method, params) => {
            if (method === "fs.search") {
                calls.push((params as { query: string }).query);
                if (calls.length < 3) throw new RpcError("Folder closed", "not_open");
            }
            if (method === "projects.inspect" && ++inspections === 1) await release.promise;
            return handle.call(m.engine, client, method, params);
        };
        p.tell("open", "find", "project-search", "{}");
        const view = () => p.views.get("find");
        await p.run(view().action, { query: "old", rev: 1 });
        await until(() => inspections === 1);
        await p.run(view().action, { query: "guide", rev: 2 });
        release.resolve();
        await until(() => view().rev === 2);
        expect(view().matches).toBe(1);
        expect(calls).toEqual(["old", "guide", "guide"]);
        expect(inspections).toBe(2);
    } finally { release.resolve(); p.end(); await m.stop(); }
}, 25_000);

for (const failed of [false, true]) test(`project search typed during open shows ${failed ? "the error" : "the matches"} without another edit`, async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle, ready = Promise.withResolvers<void>();
    let opening = false;
    m.engine.handle = async (client, method, params) => {
        if (method === "session.open") {
            opening = true;
            await ready.promise;
            if (failed) throw new RpcError("Connection refused", "disconnected");
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        const id = m.session, params = JSON.stringify({ id });
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "session", "session", params);
        const going = p.run("activate", { id });
        await until(() => opening);
        p.tell("open", "find", "project-search", params);
        const view = () => p.views.get("find");
        await p.run(view().action, { query: "team guide", rev: 1 });
        await Bun.sleep(220);
        expect(view().rev).toBe(0);
        ready.resolve();
        await going;
        await until(() => view().rev === 1);
        if (failed) expect(view().error).toContain("Connection refused");
        else expect(view().matches).toBe(1);
    } finally { ready.resolve(); p.end(); await m.stop(); }
}, 20_000);
