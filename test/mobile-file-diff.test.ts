import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import { initProject } from "../scripts/native-search/project";
import { pagedHistory } from "../scripts/native-search/fixture";
import { fileDiff } from "../src/server/diffs";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
let handle: typeof machine.engine.handle;
beforeAll(async () => {
    machine = await startMachine({ ...pagedHistory, older: 2, archived: 0 }, { project: initProject });
    handle = machine.engine.handle;
}, 60_000);
afterEach(() => {
    phone?.end();
    machine.engine.handle = handle;
});
afterAll(() => machine?.stop());

const key = "git:file";
const detail = (view = "one") => phone.views.get(view);
const open = (view = "one") => phone.tell("open", view, "file-diff", JSON.stringify({ id: machine.session, key }));
const switchTo = (scope: string) => phone.run("changes.scope", { id: machine.session, scope });
const has = (what: string, view = "one") => JSON.stringify(detail(view)?.hunks ?? []).includes(what);
const gap = (at: number, v = detail()) => phone.run(v.gap, { at, of: v.of });
const comment = (text: string, v = detail()) => phone.run(v.comment, { text, from: 0, to: 0, of: v.of });
const diff = (label: string, full: boolean) => {
    const text = (edited: boolean) => Array.from({ length: 100 }, (_, i) => `${label} ${i + 1}${edited && (i === 19 || i === 79) ? " changed" : ""}\n`).join("");
    return { ...fileDiff("redacted", text(false), text(true), full ? { context: Number.MAX_SAFE_INTEGER, maxLines: 20_000 } : {}), pathToken: key, lines: 100, change: "modified" };
};

async function start(deferred = false) {
    const calls: any[] = [];
    const gate = Promise.withResolvers<void>();
    const mode = { hold: true, fail: "", version: "" };
    machine.engine.handle = async (client, name, raw) => {
        if (name !== "session.gitChanges") return handle.call(machine.engine, client, name, raw);
        const p = raw as any;
        const label = p.scope + mode.version;
        const f = diff(label, p.full);
        let files: unknown[] = [f];
        if (p.pathToken || p.path) {
            calls.push(p);
            if (mode.hold && p.scope === "uncommitted") await gate.promise;
            if (mode.fail === "changed") files = [diff("another", true)];
            if (mode.fail === "empty") files = [];
            if (mode.fail === "deferred") files = [{ ...f, hunks: [], deferred: true }];
            if (mode.fail === "wrong") files = [{ ...f, pathToken: "git:other" }];
            if (mode.fail === "cut") files = [{ ...f, truncated: true, hunks: [{ ...f.hunks[0], lines: f.hunks[0].lines.slice(0, 2) }] }];
            if (mode.fail === "refused") throw new Error("Could not read this file");
        } else if (deferred) files = [{ ...f, hunks: [], deferred: true }];
        return { repo: true, scope: p.scope, sessionShown: false, bases: [], more: 0, files, head: { branch: "topic" } } as never;
    };
    phone = startPhone(machine);
    const id = machine.session;
    await until(() => phone.views.get("list")?.rows?.length);
    phone.tell("open", "session", "session", JSON.stringify({ id }));
    phone.tell("open", "toasts", "toasts", "{}");
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length && !phone.views.get("session").busy);
    phone.tell("open", "changes", "changes", JSON.stringify({ id }));
    await until(() => phone.views.get("changes")?.foot?.commit);
    open();
    await until(() => deferred ? calls.length : has("uncommitted 20"));
    return { calls, mode, release: gate.resolve };
}

test("a deferred file arriving after a scope change can't replace the new file", async () => {
    const server = await start(true);
    await switchTo("branch");
    await until(() => has("branch 20"));
    const count = () => [...phone.sockets.values()].flatMap((s) => s.answers).filter((m) => m === "session.gitChanges").length;
    const before = count();
    server.release();
    await until(() => count() > before);
    expect(has("uncommitted 20")).toBe(false);
    expect(has("branch 20")).toBe(true);
    expect(server.calls.map((p) => [p.scope, p.pathToken, p.path, p.full])).toEqual([["uncommitted", key, undefined, false], ["branch", key, undefined, false]]);
}, 15_000);

test("opening hidden lines can't mix matching hunk positions in different scopes", async () => {
    const server = await start();
    const previous = detail();
    const opened = gap(0);
    await until(() => server.calls.length);
    await switchTo("branch");
    await until(() => has("branch 20"));
    server.release();
    await opened;
    expect(has("uncommitted 1")).toBe(false);
    expect(detail().hunks[0].gap.n).toBe(16);
    await gap(0, previous);
    await comment("mustn't land in another file", previous);
    expect(detail().comments).toHaveLength(0);
    expect(server.calls).toHaveLength(1);
    await gap(0);
    expect(has("branch 1")).toBe(true);
    expect(server.calls[1]?.scope).toBe("branch");
}, 15_000);

test("a double tap reads once and opening another gap reuses the full file", async () => {
    const server = await start();
    const first = gap(0), second = gap(0);
    await until(() => server.calls.length);
    server.release();
    await Promise.all([first, second]);
    await gap(1);
    await gap(2);
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]).toMatchObject({ full: true, pathToken: key });
    expect(detail().hunks).toHaveLength(1);
    expect(has("uncommitted 100")).toBe(true);
    await comment("now at line one");
    expect(detail().comments[0]).toMatchObject({ row: 0, text: "now at line one" });
    server.mode.version = " updated";
    await phone.run("changes.refresh", {});
    await until(() => has("uncommitted updated 20"));
    expect(has("uncommitted 1")).toBe(false);
    expect(detail().hunks[0].gap.n).toBe(16);
}, 15_000);

test("the same line numbers after a refresh don't move comments to a different file version", async () => {
    const server = await start();
    server.release();
    const first = detail();
    expect(await comment("keep me")).toBe(true);
    expect(await comment("remove just me")).toBe(true);
    await gap(0);
    const v = detail();
    expect(v.revision).toBe(first.revision);
    expect(v.of).not.toBe(first.of);
    expect(v.comments.map((c: any) => c.row)).toEqual([16, 16]);
    expect(await comment("stale", first)).toBe(false);
    const id = machine.session;
    await phone.run("comment.remove", { id, comment: v.comments[1].id });
    expect(detail().comments.map((c: any) => c.text)).toEqual(["keep me"]);
    server.mode.version = "-new";
    await phone.run("changes.refresh", {});
    await until(() => has("uncommitted-new 20"));
    expect(detail().revision).not.toBe(first.revision);
    expect(detail().comments[0].row).toBeUndefined();
    const clear = detail().comments.map((c: any) => c.id);
    await comment("written after clear was tapped");
    await phone.run("comment.remove", { id, comment: clear });
    expect(detail().comments.map((c: any) => c.text)).toEqual(["written after clear was tapped"]);
}, 15_000);

test("a closed file can't send a gap to another copy or replace a reopened one", async () => {
    const server = await start();
    open("second");
    await until(() => has("uncommitted 20", "second"));
    const second = detail("second");
    const first = detail();
    expect(first.gap).not.toBe(second.gap);
    const pending = gap(0, first);
    await until(() => server.calls.length);
    phone.tell("close", "one");
    open("third");
    await until(() => has("uncommitted 20", "third"));
    server.release();
    await pending;
    expect(detail("third").hunks[0].gap.n).toBe(16);
    await gap(0, second);
    expect(has("uncommitted 1", "second")).toBe(true);
    expect(detail("third").hunks[0].gap.n).toBe(16);
    expect(server.calls).toHaveLength(2);
}, 15_000);

test("unavailable deferred lines explain why, then retry recovers on the same page", async () => {
    const server = await start(true);
    server.mode.fail = "refused";
    server.release();
    await until(() => detail()?.error);
    expect(detail().error).toContain("Could not read this file");
    for (const reason of ["empty", "wrong", "deferred", ""]) {
        server.mode.fail = reason;
        await phone.run(detail().retry, {});
        if (reason) {
            expect(detail().hunks).toBeUndefined();
            expect(detail().error).toContain(reason === "empty" ? "No longer changed" : "Couldn't load");
        }
    }
    expect(has("uncommitted 20")).toBe(true);
    expect(detail().error).toBeUndefined();
    expect(server.calls).toHaveLength(5);
}, 15_000);

test("an incomplete or mismatched file doesn't open a gap or poison the next read", async () => {
    const server = await start();
    server.release();
    for (const [fail, text] of [["cut", "Too long"], ["wrong", "Couldn't load"], ["changed", "The file changed"], ["refused", "Could not read"]] as const) {
        server.mode.fail = fail;
        await gap(0);
        expect(detail().hunks[0].gap.n).toBe(16);
        expect(phone.views.get("toasts").some((t: any) => t.text.includes(text))).toBe(true);
    }
    server.mode.fail = "";
    await gap(0);
    expect(has("uncommitted 1")).toBe(true);
}, 15_000);

test("base, turn, commit, worktree and whitespace travel only with their own comparison", async () => {
    const server = await start();
    server.release();
    const id = machine.session;
    const choose = async (action: string, params: object) => {
        const v = detail();
        await phone.run("changes." + action, { id, ...params });
        await until(() => detail()?.of > v.of && !phone.views.get("changes").busy);
        await gap(0);
        return server.calls.at(-1);
    };
    await switchTo("branch");
    await until(() => has("branch 20"));
    expect(await choose("base", { base: "git:base" })).toMatchObject({ scope: "branch", baseToken: "git:base", pathToken: key });
    const turn = await choose("turn", { turn: 4 });
    expect(turn).toMatchObject({ scope: "turn", turnId: 4 });
    expect(turn.baseToken).toBeUndefined();
    const commit = await choose("commit", { sha: "12345" });
    expect(commit).toMatchObject({ scope: "commit", commit: "12345" });
    expect(commit.turnId).toBeUndefined();
    const spaces = await choose("spaces", {});
    expect(spaces.ignoreWhitespace).not.toBe(commit.ignoreWhitespace);
    const away = await choose("worktree", { path: "/work/tree" });
    expect(away.worktree).toBe("/work/tree");
    expect(away.commit).toBeUndefined();
    expect(detail().comment).toBeUndefined();
}, 15_000);


test("one real git read supplies leading, middle and trailing context and the comment stays on its line", async () => {
    const id = machine.older[1]!;
    let reads = 0;
    machine.engine.handle = (client, name, raw) => {
        if (name === "session.gitChanges" && (raw as { full?: boolean }).full) reads++;
        return handle.call(machine.engine, client, name, raw);
    };
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.title === "Audit the homepage 1"));
    phone.tell("open", "session", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length && !phone.views.get("session").busy);
    phone.tell("open", "changes", "changes", JSON.stringify({ id }));
    const changes = () => phone.views.get("changes");
    await until(() => changes()?.foot?.commit);
    const file = changes().files.find((f: any) => f.name === "context.txt");
    phone.tell("open", "one", "file-diff", JSON.stringify({ id, key: file.key }));
    await until(() => detail()?.hunks?.length);
    expect(detail().hunks.map((h: any) => h.gap.n)).toEqual([4, 15]);
    expect(detail().last.n).toBe(6);
    await gap(0);
    expect(detail().hunks[0].lines[0]).toEqual([" ", 1, 1, "Context row 1"]);
    expect(await phone.run(detail().comment, { text: "Check here", from: 0, to: 0, of: detail().of })).toBe(true);
    await gap(detail().hunks[1].gap.at);
    await gap(detail().last.at);
    expect(reads).toBe(1);
    expect(detail().hunks).toHaveLength(1);
    expect(detail().hunks[0].lines.at(-1)).toEqual([" ", 39, 39, "Context row 39"]);
    expect(detail().comments[0]).toMatchObject({ text: "Check here", row: 0 });
    await phone.run("comment.remove", { id, comment: detail().comments[0].id });
    expect(detail().comments).toEqual([]);
    expect(changes().comments).toBeUndefined();
}, 15_000);

test("outside Git the phone waits for the session record and refreshes it after a failed read", async () => {
    const { join } = await import("node:path");
    const { mkdirSync } = await import("node:fs");
    const { FileHistory } = await import("../src/agent/checkpoints");
    const cwd = join(machine.dir, "notes");
    mkdirSync(cwd);
    const { state: { id } } = await machine.handle("session.create", { cwd });
    await machine.handle("session.send", { id, text: "Hello" });
    const current = () => phone.views.get("changes");
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    machine.engine.handle = async (client, method, params) => {
        if (method !== "session.changes") return handle.call(machine.engine, client, method, params);
        const n = ++reads;
        if (n === 1) await gate.promise;
        if (n === 2) throw new Error("Could not read session edits");
        return handle.call(machine.engine, client, method, params);
    };
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows?.length);
    phone.tell("open", "session", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length && !phone.views.get("session").busy);
    try {
        const path = join(cwd, "notes.md");
        const history = FileHistory.for(machine.engine.runtimes.get(id)!.session)!;
        history.begin();
        await history.before(path);
        await Bun.write(path, "One\n");
        phone.tell("open", "changes", "changes", JSON.stringify({ id }));
        await until(() => reads && current()?.git === false);
        expect(current().loading).toBe(true);
        expect(current().foot).toBeUndefined();
        gate.resolve();
        await until(() => current()?.add === 1);
        expect(current().files[0].name).toBe("notes.md");
        await phone.run("changes.refresh", {});
        await until(() => current()?.error);
        expect(current().error).toContain("Could not read session edits");
        expect(current().loading).toBeUndefined();
        expect(current().files).toEqual([]);
        await Bun.write(path, "One\nTwo\nThree\n");
        await phone.run("changes.refresh", {});
        await until(() => current()?.add === 3);
        phone.tell("open", "lines", "file-diff", JSON.stringify({ id, key: "notes.md" }));
        await until(() => has("Three", "lines"));
        phone.tell("close", "lines");
        expect(current().error).toBeUndefined();
        expect(reads).toBe(3);
        phone.tell("close", "changes");
        await Bun.write(path, "One\nTwo\nThree\nFour\n");
        await phone.run("changes.refresh", {});
        phone.tell("open", "changes", "changes", JSON.stringify({ id }));
        await until(() => current()?.add === 4);
        expect(reads).toBe(4);
    } finally { gate.resolve(); }
}, 20_000);
