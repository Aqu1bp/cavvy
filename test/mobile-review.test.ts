import { expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import { reviewReply } from "../scripts/native-search/review";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("opening GitHub for an unknown chat never falls back to the last repository", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    try {
        await until(() => p.views.get("list")?.rows.length);
        await p.run("gh.enter", { session: m.session });
        expect(JSON.parse(p.storage["phone.github"]!)).toEqual({ on: "Mac", cwd: m.cwd });
        await p.run("gh.enter", { session: "not-loaded" });
        expect(p.storage["phone.github"]).toBeUndefined();
    } finally {
        p.end();
        await m.stop();
    }
}, 15_000);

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

test("finish review shows drafts left off the diff, and sends only the ones kept", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
    const page = () => p.views.get("finish");
    const rows = () => page()?.sections.flatMap((s: any) => s.rows) ?? [];
    const send = () => page()?.buttons?.[0];
    const run = (r: any, extra = {}) => p.run(r.do[0], { ...r.do[1], ...extra });
    const sent: any[] = [];
    let changed = false;
    let done!: () => void;
    const hold = new Promise<void>((resolve) => { done = resolve; });
    m.engine.handle = async (client, method, params) => {
        if (method === "github.act") { sent.push(params); await hold; return {}; }
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        if (!json) return handle.call(m.engine, client, method, params);
        const { result } = JSON.parse(json);
        if (changed && method === "github.files") {
            result.files.shift();
            result.files[0].hunks[0].lines[0].text = "const updated = true";
            result.more = 1;
        }
        return result;
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "toasts", "toasts", "{}");
        p.tell("open", "item", "gh-item", JSON.stringify(at));
        await until(() => p.views.get("item")?.loaded);
        for (const [i, text] of ["Drop this", "Keep this", "Inline"].entries()) {
            const path = `file-${i}.ts`;
            p.tell("open", `file${i}`, "gh-file", JSON.stringify({ ...at, path }));
            const of = () => p.views.get(`file${i}`)?.of;
            await until(() => of());
            await p.run(`gh.comment::${path}:Mac\n${m.cwd}\npr\n4`, { from: 0, to: 0, of: of(), text });
        }
        p.tell("open", "finish", "page:gh-review", JSON.stringify(at));
        await until(() => page()?.buttons?.length);
        expect(JSON.stringify(page())).not.toContain("Drop this");
        changed = true;
        await p.run("gh.again", { ...at, files: true });
        expect(p.views.get("file0").gone).toBe(true);
        expect(JSON.stringify(page())).toContain("Drop this");
        expect(JSON.stringify(page())).toContain("Keep this");
        expect(JSON.stringify(page())).toContain("file-0.ts");
        expect(JSON.stringify(page())).toContain("file-1.ts");
        const remove = rows().filter((r: any) => r.label === "Remove comment");
        expect(remove).toHaveLength(2);
        await run(remove[0]);
        expect(JSON.stringify(page())).not.toContain("Drop this");
        expect(p.views.get("item").review.n).toBe(2);
        const undo = p.views.get("toasts").find((t: any) => t.text === "Comment removed");
        await p.run("toast.do", { id: undo.id });
        expect(JSON.stringify(page())).toContain("Drop this");
        expect(p.views.get("item").review.n).toBe(3);
        await run(remove[0]);
        const body = () => rows().find((r: any) => r.id === "body");
        await run(body(), { text: "My review" });
        const button = send();
        const answer = run(button);
        await until(() => sent.length > 0);
        await run(button);
        expect(sent).toHaveLength(1);
        expect(sent[0].action).toMatchObject({ do: "review", head: "abc", verdict: "comment", body: "My review\n\n`file-1.ts`: Keep this", comments: [{ path: "file-2.ts", body: "Inline", line: 1, side: "new" }] });
        p.tell("close", "finish");
        p.tell("open", "finish", "page:gh-review", JSON.stringify(at));
        await until(() => send()?.do[0] !== button.do[0] && body());
        expect(send().busy).toBe(true);
        await run(body(), { text: "Next review" });
        await run(send());
        expect(sent).toHaveLength(1);
        done();
        expect((await answer)?.close).toBeUndefined();
        await until(() => p.views.get("item").review.n === 0 && !send().busy);
        expect(body().value).toBe("Next review");
        expect(send().off).toBeFalsy();
        await run(body(), { text: " " });
        expect(send().off).toBe(true);
        await run(send());
        expect(sent).toHaveLength(1);
    } finally { done(); p.end(); await m.stop(); }
}, 30_000);

test("a refreshed pull cannot silently move the approval to another commit", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
    const page = () => p.views.get("finish");
    const run = (r: any) => p.run(r.do[0], r.do[1] ?? {});
    const sent: any[] = [];
    let head = "abc";
    let repo = "example/one";
    m.engine.handle = async (client, method, params) => {
        if (method === "github.act") { sent.push(params); return {}; }
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        if (!json) return handle.call(m.engine, client, method, params);
        const { result } = JSON.parse(json);
        if (method === "github.pull" || method === "github.files") result.headOid = head;
        if (method === "github.pull") result.about.repo = repo;
        return result;
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "toasts", "toasts", "{}");
        p.tell("open", "item", "gh-item", JSON.stringify(at));
        await until(() => p.views.get("item")?.loaded);
        p.tell("open", "finish", "page:gh-review", JSON.stringify(at));
        await until(() => page()?.buttons?.length);
        await run(page().sections[0].rows.find((r: any) => r.id === "approve"));
        expect(page().buttons[0].label).toBe("Approve");
        const approve = page().buttons[0];
        // A fork can have the very same head. Never carry this approval over to it.
        repo = "example/two";
        await p.run("gh.again", at);
        await run(approve);
        expect(sent).toHaveLength(0);
        expect(JSON.stringify(page())).toContain("Reopen");
        p.tell("close", "finish");
        p.tell("open", "finish", "page:gh-review", JSON.stringify(at));
        await until(() => page()?.buttons?.length && page().buttons[0].do[0] !== approve.do[0]);
        expect(page().buttons[0].off).toBe(true);
        await run(page().sections[0].rows.find((r: any) => r.id === "approve"));
        head = "xyz";
        await p.run("gh.again", at);
        await p.run("gh.again", { ...at, files: true });
        expect((await run(page().buttons[0]))?.close).toBeUndefined();
        expect(sent).toHaveLength(0);
        expect(p.views.get("toasts").some((t: any) => t.text.includes("New commits"))).toBe(true);
        expect(await run(page().buttons[0])).toEqual({ close: 1 });
        expect(sent).toHaveLength(1);
        expect(sent[0].repo).toBe(repo);
        expect(sent[0].action).toMatchObject({ do: "review", head, verdict: "approve" });
    } finally { p.end(); await m.stop(); }
}, 30_000);

test("editing a pull or issue saves just its changes and cannot take over the next editor", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
    const page = () => p.views.get("edit");
    const rows = () => page().sections[0].rows;
    const save = () => page().buttons[0];
    const run = (row: any, text?: string) => p.run(row.do[0], { ...row.do[1], text });
    const sent: any[] = [];
    const gate = Promise.withResolvers<void>();
    let title = "Original", repo = "example/one";
    m.engine.handle = async (client, method, params) => {
        if (method === "github.act") {
            sent.push(params);
            if (sent.length === 1) await gate.promise;
            if (sent.length === 2) throw new Error("Edit refused");
            return {};
        }
        if (method === "github.issue") return {
            id: "issue-5", number: 5, title: "Issue", state: "open", canEdit: true, mine: false, author: { login: "fixture" },
            about: { repo, me: "reviewer" }, labels: [], assignees: [], body: "", events: [], url: "https://github.com/example/one/issues/5",
        } as never;
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        if (!json) return handle.call(m.engine, client, method, params);
        const { result } = JSON.parse(json);
        if (method === "github.pull") {
            result.about.repo = repo;
            result.canEdit = true;
            result.title = title;
        }
        return result;
    };
    const open = async (item = at) => {
        p.tell("open", "edit", "page:gh-edit", JSON.stringify(item));
        await until(() => page()?.sections[0]?.rows?.length);
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "item", "gh-item", JSON.stringify(at));
        await until(() => p.views.get("item")?.loaded);
        await open();
        const oldTitle = rows()[0], oldSave = save();
        expect(save().off).toBe(true);
        await run(rows()[1], " release ");
        await run(rows()[0], " ");
        expect(save().off).toBe(true);
        await run(save());
        expect(sent).toHaveLength(0);
        await run(rows()[0], " Original  ");
        title = "Changed elsewhere";
        await p.run("gh.again", at);
        await until(() => p.views.get("item")?.title === title);
        const pending = run(save());
        await until(() => sent.length > 0);
        expect(sent[0]).toMatchObject({ number: 4, repo, cwd: m.cwd });
        expect(sent[0].action).toEqual({ do: "edit", base: "release" });
        expect(rows().every((r: any) => r.off)).toBe(true);
        await run(save());
        p.tell("close", "edit");
        await open();
        expect(rows()[0].value).toBe(title);
        await expect(run(oldTitle, "Wrong editor")).rejects.toThrow("no action");
        await expect(run(oldSave)).rejects.toThrow("no action");
        await run(rows()[0], " My draft ");
        gate.resolve();
        expect((await pending)?.close).toBeUndefined();
        expect(sent).toHaveLength(1);
        await run(save());
        expect(sent[1].action).toEqual({ do: "edit", title: "My draft" });
        expect(rows()[0].value).toBe(" My draft ");
        expect(save().off).toBeFalsy();
        repo = "example/two";
        title = "Another pull";
        await p.run("gh.again", at);
        await until(() => p.views.get("item")?.title === title);
        expect(page().error).toContain("Repository changed");
        await run(save());
        expect(sent).toHaveLength(2);
        p.tell("close", "edit");
        const issue = { ...at, kind: "issue", number: 5 };
        p.tell("open", "other", "gh-item", JSON.stringify(issue));
        await until(() => p.views.get("other")?.loaded);
        await open(issue);
        expect(rows()).toHaveLength(1);
        await run(rows()[0], "x".repeat(257));
        expect(page().error).toContain("256");
        expect(save().off).toBe(true);
        await run(rows()[0], "Shorter");
        expect(await run(save())).toEqual({ close: 1 });
        expect(sent[2]).toMatchObject({ number: 5, repo, action: { do: "edit", title: "Shorter" } });
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);

test("new issues keep the draft and picks with their repository, including during a refresh", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    const at = { on: "Mac", cwd: m.cwd };
    const page = () => p.views.get("new");
    const rows = () => page()?.sections[0]?.rows;
    const button = () => page().buttons[0];
    const run = (r: any, text?: string) => p.run(r.do[0], { ...r.do[1], text });
    const open = async () => {
        p.tell("open", "new", "page:gh-new", JSON.stringify(at));
        await until(() => rows()?.length && !rows()[0].off);
    };
    const pick = async (which: number) => {
        const [name, info] = page().sections[1].rows[which].go;
        p.tell("open", "picker", "page:" + name, JSON.stringify(info));
        const first = () => p.views.get("picker")?.sections[0]?.rows[0];
        await until(() => first()?.label);
        const choice = first();
        await run(choice);
        await run(choice);
        expect(first().on).toBe(true);
        p.tell("close", "picker");
        return choice;
    };
    let repo = "example/one", reads = 0;
    const choices = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const requests: any[] = [];
    m.engine.handle = async (client, method, params) => {
        if (method === "github.choices") {
            if (++reads === 2) await choices.promise;
            return { repo, labels: [{ name: "blue", color: "001aff" }], people: ["sam"] };
        }
        if (method === "github.list") return { repo, base: "main", me: "me", issues: [], total: 0 };
        if (method === "github.createIssue") {
            requests.push(params);
            if (requests.length === 1) throw new Error("Issue refused");
            await gate.promise;
            return { number: 42, url: "https://github.com/" + repo + "/issues/42" };
        }
        return handle.call(m.engine, client, method, params);
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        await open();
        await run(rows()[0], "x".repeat(257));
        expect(button().off).toBe(true);
        await run(rows()[0], "  Mine ");
        await run(rows()[1], "Old description");
        const stale = await pick(0);
        await pick(1);
        await run(button());
        expect(requests).toEqual([{ cwd: m.cwd, repo, title: "Mine", body: "Old description", labels: ["blue"], assignees: ["sam"] }]);
        expect(rows()[0].value).toBe("  Mine ");
        expect(rows()[2].label).toContain("Issue refused");
        const old = button();
        p.tell("close", "new");
        p.tell("open", "new", "page:gh-new", JSON.stringify(at));
        await until(() => reads === 2);
        repo = "example/two";
        const pending = run(button());
        choices.resolve();
        await pending;
        await until(() => page()?.error?.includes("Repository changed"));
        expect(requests).toHaveLength(1);
        expect(button().off).toBe(true);
        p.tell("close", "new");
        await open();
        expect(rows()[0].value).toBe("");
        expect(rows()[1].value).toBe("");
        await expect(run(stale)).rejects.toThrow("no action");
        await expect(run(old)).rejects.toThrow("no action");
        await run(rows()[0], "New");
        const saving = run(button());
        await until(() => requests.length === 2);
        expect(requests[1]).toMatchObject({ repo, title: "New", labels: [], assignees: [] });
        expect(rows()[0].off).toBe(true);
        await run(button());
        p.tell("close", "new");
        await open();
        await run(rows()[0], "Later draft");
        gate.resolve();
        expect(await saving).toBeFalsy();
        expect(rows()[0].value).toBe("Later draft");
        expect(requests).toHaveLength(2);
        expect(await run(button())).toEqual({ made: 42, ...at });
        expect(rows()[0].value).toBe("");
    } finally {
        choices.resolve();
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);

test("an older issue draft survives a failed refresh and closing while waiting never sends it", async () => {
    const m = await startMachine();
    const at = { on: "Mac", cwd: m.cwd };
    const key = `Mac\n${m.cwd}\nnew:`;
    const storage = {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]),
        "cavvy.github.drafts": JSON.stringify({ text: { [key + "title"]: "Earlier", [key + "body"]: "Notes" } }),
    };
    const p = startPhone(m, { storage });
    const gate = Promise.withResolvers<void>();
    const handle = m.engine.handle;
    let reads = 0, writes = 0;
    m.engine.handle = async (client, method, params) => {
        if (method === "github.choices") {
            if (++reads === 2 || reads === 3) throw new Error("Offline");
            if (reads === 4) await gate.promise;
            return { repo: "example/one", labels: [], people: [] };
        }
        if (method === "github.createIssue") {
            writes++;
            throw new Error("Did not expect a write");
        }
        return handle.call(m.engine, client, method, params);
    };
    const page = () => p.views.get("new");
    const make = () => p.run(page().buttons.find((b: any) => b.id === "make").do[0], {});
    const open = () => p.tell("open", "new", "page:gh-new", JSON.stringify(at));
    try {
        await until(() => p.views.get("list")?.rows.length);
        open();
        await until(() => page()?.sections[0]?.rows[0]?.value === "Earlier");
        expect(page().sections[0].rows[1].value).toBe("Notes");
        p.tell("close", "new");
        open();
        await until(() => page()?.error?.includes("Offline"));
        await make();
        expect(writes).toBe(0);
        expect(page().sections[0].rows[0].value).toBe("Earlier");
        const pending = make();
        await until(() => reads === 4);
        p.tell("close", "new");
        gate.resolve();
        expect(await pending).toBeFalsy();
        expect(writes).toBe(0);
        open();
        await until(() => page()?.sections[0]?.rows[0]?.value === "Earlier" && !page().loading);
        expect(page().sections[0].rows[1].value).toBe("Notes");
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);
