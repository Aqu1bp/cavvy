import { expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import { reviewReply } from "../scripts/native-search/review";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("the review list and diffs share open thread and draft counts across refresh and dismissal", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    let resolved = false, reads = 0;
    m.engine.handle = async (client, method, params) => {
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        if (!json) return handle.call(m.engine, client, method, params);
        const { result } = JSON.parse(json);
        if (method === "github.files") reads++;
        if (method === "github.pull") result.threads[0].resolved = resolved;
        return result;
    };
    try {
        const id = m.session;
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
        const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
        const path = "file-0.ts";
        p.tell("open", "item", "gh-item", JSON.stringify(at));
        await until(() => p.views.get("item")?.title);
        const open = () => p.tell("open", "files", "gh-files", JSON.stringify(at));
        const files = () => p.views.get("files")?.files;
        open();
        await until(() => files()?.length === 100);
        expect(files().every((f: any) => f.comments === 1)).toBe(true);
        p.tell("open", "file", "gh-file", JSON.stringify({ ...at, path }));
        const diff = () => p.views.get("file");
        await until(() => diff()?.on?.length === 2);
        const add = () => p.run(`gh.comment::${path}:Mac\n${m.cwd}\npr\n4`, { from: 0, to: 0, of: diff().of, text: "Check this" });
        await add();
        await until(() => files()[0].comments === 2);
        expect(diff().on).toHaveLength(3);
        expect(files()[1].comments).toBe(1);
        resolved = true;
        await p.run("gh.again", at);
        await until(() => files()[0].comments === 1);
        expect(diff().on).toHaveLength(3);
        p.tell("close", "files");
        await p.run("gh.draft.remove", { ...at, draft: diff().on[2].draft.id });
        await until(() => diff().on.length === 2);
        p.tell("close", "file");
        open();
        await until(() => files()?.length === 100);
        expect(files()[0].comments).toBeUndefined();
        expect(reads).toBe(1);
    } finally { p.end(); await m.stop(); }
}, 30_000);

// Exercise the page and the real cache. No test talks to GitHub.
test("an open pull request backs off, refreshes on return and leaves no work behind when closed", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const waits: number[] = [], timers: number[] = [];
    let reads = 0, files = 0, checking = true;
    p.allowTimer = (ms, id) => {
        if (!reads || ![1500, 3000, 6000, 12000, 24000, 48000].includes(ms)) return true;
        waits.push(ms);
        timers.push(id);
        return false; // Fire the real callbacks below without waiting 94 seconds.
    };
    m.engine.handle = async (client, method, params) => {
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        if (!json) return handle.call(m.engine, client, method, params);
        const { result } = JSON.parse(json);
        if (method === "github.pull") {
            result.title = `Read ${++reads}`;
            if (checking) result.merge.status = "checking";
        }
        if (method === "github.files") files++;
        return result;
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
        const open = () => p.tell("open", "item", "gh-item", JSON.stringify(at));
        open();
        await until(() => files === 1 && p.views.get("item")?.title);
        for (let i = 0; i < 6; i++) {
            expect(timers).toHaveLength(i + 1);
            p.tell("fire", timers[i]);
            await until(() => p.views.get("item")?.title === `Read ${i + 2}`);
        }
        expect(reads).toBe(7);
        expect(waits).toEqual([1500, 3000, 6000, 12000, 24000, 48000]);
        checking = false;
        await p.run("gh.again", at);
        checking = true;
        await p.run("gh.again", at);
        expect(waits).toHaveLength(7);
        expect(waits.at(-1)).toBe(1500);
        p.tell("close", "item");
        open();
        await until(() => waits.length >= 8);
        expect(reads).toBe(9);
        p.tell("shown", false);
        p.tell("fire", timers[7]);
        await p.run("gh.again", { ...at, files: true });
        expect(reads).toBe(9);
        p.tell("shown", true);
        await until(() => p.views.get("item")?.title === "Read 10");
        p.tell("shown", false);
        p.idle();
        p.tell("shown", true);
        await until(() => p.views.get("item")?.title === "Read 11");
        p.tell("close", "item");
        p.tell("fire", timers.at(-1));
        p.tell("shown", false);
        p.idle();
        p.tell("shown", true);
        await p.run("gh.again", { ...at, files: true });
        expect(reads).toBe(11);
        expect(files).toBe(3);
    } finally { p.end(); await m.stop(); }
}, 30_000);

test("reopening a guide waits for the write already asked for, even if it just finished", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
    const open = () => p.tell("open", "guide", "gh-guide", JSON.stringify(at));
    const shown = () => p.views.get("guide");
    const call = () => p.run(`gh.guide.write:Mac\n${m.cwd}\npr\n4`, {});
    const guide = { headOid: "abc", base: "main", at: 2, model: "mock:opus", summary: "Done", steps: [] };
    const sent: string[] = [];
    let follow: number | undefined;
    p.allowTimer = (ms, id) => {
        if (ms !== 2000 || sent.length !== 2) return true;
        follow = id;
        return false;
    };
    let release!: () => void, finish!: () => void;
    const reading = new Promise<void>((r) => { release = r; });
    const rewriting = new Promise<void>((r) => { finish = r; });
    m.engine.handle = async (client, method, params) => {
        if (method === "github.guide") {
            const { write, wait } = params as { write?: boolean; wait?: boolean };
            sent.push(write ? "write" : wait ? "wait" : "read");
            if (sent.length === 1) { await reading; return { writing: true }; }
            if (write) { await rewriting; return { guide: { ...guide, at: 3 } }; }
            // An older server ignores wait. Another read can still return the completed guide.
            if (sent.length === 2) return { writing: true };
            return { guide };
        }
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        return json ? JSON.parse(json).result : handle.call(m.engine, client, method, params);
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "item", "gh-item", JSON.stringify(at));
        await until(() => p.views.get("item")?.loaded);
        open();
        await until(() => sent.length === 1);
        p.tell("close", "guide");
        release();
        // Let the original reply through before reopening on the same connection.
        await p.run("gh.again", at);
        expect(sent).toEqual(["read"]);
        open();
        await until(() => sent.length >= 2);
        expect(sent).toEqual(["read", "wait"]);
        await until(() => follow !== undefined);
        p.tell("shown", false);
        p.tell("fire", follow);
        await p.run("gh.again", at);
        expect(sent).toEqual(["read", "wait"]);
        p.tell("shown", true);
        await until(() => shown()?.at === 2);
        expect(sent).toEqual(["read", "wait", "wait"]);
        const first = call();
        await until(() => shown()?.writing && sent.length === 4);
        const second = call();
        finish();
        await Promise.all([first, second]);
        await until(() => shown()?.at === 3 && !shown().writing);
        expect(sent).toEqual(["read", "wait", "wait", "write"]);
    } finally { release(); finish(); p.end(); await m.stop(); }
}, 30_000);

test("a rejected guide preserves the last version, and retries require a tap", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
    const shown = () => p.views.get("guide");
    const write = () => p.run(`gh.guide.write:Mac\n${m.cwd}\npr\n4`, {});
    const guide = { headOid: "abc", base: "main", at: 2, model: "mock:opus", summary: "Done", steps: [] };
    let starts = 0;
    m.engine.handle = async (client, method, params) => {
        if (method === "github.guide") {
            const { wait, write } = params as { write?: boolean; wait?: boolean };
            if (wait) throw new Error("No guide returned");
            if (!write) return { guide, writing: true };
            if (++starts === 1) throw new Error("No model");
            return { guide: { ...guide, at: 3 } };
        }
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        return json ? JSON.parse(json).result : handle.call(m.engine, client, method, params);
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "item", "gh-item", JSON.stringify(at));
        await until(() => p.views.get("item")?.loaded);
        p.tell("open", "guide", "gh-guide", JSON.stringify(at));
        await until(() => shown()?.failed);
        expect(shown()).toMatchObject({ at: 2, failed: "No guide returned" });
        expect(starts).toBe(0);
        await write();
        expect(shown()).toMatchObject({ at: 2, failed: "No model" });
        await write();
        await until(() => shown()?.at === 3);
        expect(shown().failed).toBeUndefined();
        expect(starts).toBe(2);
    } finally { p.end(); await m.stop(); }
}, 30_000);
