import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initProject } from "../scripts/native-search/project";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function home() {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]),
        "phone.project.Mac": m.cwd,
    } });
    const open = (key: string, view: string, params = {}) => {
        p.tell("open", key, view, JSON.stringify(params));
        return () => p.views.get(key);
    };
    const v = open("home", "home");
    const reads: { cwd: string; path?: string }[] = [];
    const call = m.engine.handle;
    const follow = { before: async (_cwd: string, _path?: string): Promise<unknown> => undefined };
    m.engine.handle = async (c, method, params) => {
        if (method === "git.changes") {
            const q = params as { cwd: string; path?: string };
            reads.push(q);
            const answer = await follow.before(q.cwd, q.path);
            if (answer) return answer as never;
        }
        return call.call(m.engine, c, method, params);
    };
    const start = async () => {
        await p.run("start.on", { on: "Mac" });
        await until(() => v()?.cwd === m.cwd && !v().asking);
        expect(reads).toHaveLength(0);
        return open("changes", "folder-changes");
    };
    const stop = async () => { p.end(); await m.stop(); };
    return { m, p, start, reads, open, follow, stop };
}

const row = (v: any) => v?.files.find((r: any) => r.name === "context.txt");
const lines = (v: any) => JSON.stringify(v?.hunks ?? []);

test("Home reads a file only when opened and refreshes it once, after the folder", async () => {
    const { m, p, start, reads, open, stop } = await home();
    try {
        const changes = await start();
        const before = await until(() => row(changes()));
        expect(reads).toEqual([{ cwd: m.cwd }]);
        const file = open("one", "folder-diff", { key: before.key });
        await until(() => lines(file()).includes("First edit"));
        expect(reads.map((x) => x.path)).toEqual([undefined, "context.txt"]);
        writeFileSync(join(m.cwd, "context.txt"), "Replacement\n");
        await p.run("changes.refresh", {});
        await until(() => lines(file()).includes("Replacement"));
        expect(lines(file())).not.toContain("First edit");
        expect(row(changes()).key).toBe(before.key);
        expect(reads.map((x) => x.path)).toEqual([undefined, "context.txt", undefined, "context.txt"]);
        p.tell("close", "one");
        await p.run("changes.refresh", {});
        await until(() => reads.length >= 5);
        expect(reads[4]?.path).toBeUndefined();
        p.tell("close", "changes");
        await p.run("changes.refresh", {});
        const v = open("again", "folder-changes");
        await until(() => row(v()));
        expect(reads).toHaveLength(6);
    } finally { await stop(); }
}, 20_000);

test("a delayed file reply and an old row cannot open in a second project", async () => {
    const { m, p, start, reads, open, follow, stop } = await home();
    const gate = Promise.withResolvers<void>();
    try {
        const other = join(m.dir, "other");
        mkdirSync(other);
        initProject(other);
        writeFileSync(join(other, "context.txt"), "From the second folder\n");
        const changes = await start();
        const before = await until(() => row(changes()));
        const project = changes().project;
        follow.before = async (cwd, path) => {
            if (cwd === m.cwd && path) await gate.promise;
        };
        const old = open("first", "folder-diff", { key: before.key });
        await until(() => reads[1]?.path);
        await p.run("project", { path: other });
        await until(() => reads.some((x) => x.cwd === other));
        gate.resolve();
        await until(() => row(changes())?.add === 1);
        expect(row(changes()).key).not.toBe(before.key);
        await until(() => old()?.gone);
        expect(lines(old())).toBe("[]");
        const stale = open("late", "folder-diff", { key: before.key });
        await until(() => stale()?.gone);
        expect(reads.filter((r) => r.cwd === other && r.path)).toHaveLength(0);
        const current = open("other", "folder-diff", { key: row(changes()).key });
        await until(() => lines(current()).includes("From the second folder"));
        expect(lines(old())).toBe("[]");
        expect(reads.filter((r) => r.cwd === other && r.path)).toHaveLength(1);
        const doc = open("late-open", "file", { path: "context.txt", project });
        await until(() => doc()?.error);
        expect(p.requests).not.toContain("fs.document");
        expect(doc().error).toContain("folder");
        await p.run("project", { path: m.cwd });
        await until(() => doc()?.editable);
    } finally { gate.resolve(); await stop(); }
}, 20_000);

test("a failed refresh or a path missing from the list never borrows the last lines", async () => {
    const { p, start, reads, open, follow, stop } = await home();
    try {
        const changes = await start();
        const before = await until(() => row(changes()));
        const file = open("one", "folder-diff", { key: before.key });
        await until(() => lines(file()).includes("First edit"));
        follow.before = async (_, path) => { if (path) throw new Error("Cannot read this change"); };
        await p.run("changes.refresh", {});
        await until(() => file()?.error);
        expect(file().error).toContain("Cannot read this change");
        expect(lines(file())).toBe("[]");
        follow.before = async () => { throw new Error("Cannot list this folder"); };
        await p.run("changes.refresh", {});
        await until(() => changes().error);
        expect(changes().error).toContain("Cannot list this folder");
        expect(changes().files).toEqual([]);
        const left = open("gone", "folder-diff", { key: "missing-file" });
        await until(() => left()?.gone);
        follow.before = async () => undefined;
        await p.run("changes.refresh", {});
        await until(() => lines(file()).includes("First edit"));
        expect(file().error).toBeUndefined();
        expect(changes().error).toBeUndefined();
        expect(reads.filter((r) => r.path).map((r) => r.path)).toEqual(["context.txt", "context.txt", "context.txt"]);
    } finally { await stop(); }
}, 20_000);

test("masked Home paths stay distinct and never become a path to read", async () => {
    const { start, reads, open, follow, stop } = await home();
    try {
        const entry = { path: "hidden", status: "modified", change: "modified", added: 1, removed: 2, hunks: [] };
        follow.before = async () => ({
            repo: true, added: 2, removed: 4, more: 3, moreAtLeast: true, head: { branch: "main" },
            files: ["one", "two"].map((pathToken) => ({ ...entry, pathToken })),
        });
        const changes = await start();
        await until(() => changes()?.files?.length);
        const [a, b] = changes().files;
        expect(a.opens).toBeUndefined();
        expect(a.key).not.toBe(b.key);
        expect(changes().more).toBe(3);
        const diff = open("one", "folder-diff", { key: a.key });
        await until(() => diff()?.note);
        expect(diff().note).toContain("hidden");
        expect(reads).toHaveLength(1);
    } finally { await stop(); }
}, 20_000);

test("Home stays with the same machine through a disconnect and reads again when it returns", async () => {
    const { m, p, start, reads, open, stop } = await home();
    try {
        const changes = await start();
        const first = await until(() => row(changes()));
        const detail = open("lines", "folder-diff", { key: first.key });
        await until(() => lines(detail()).includes("First edit"));
        p.tell("shown", false);
        p.away = true;
        p.drop();
        await until(() => p.views.get("list")?.machines?.[0]?.up === false);
        await p.run("changes.refresh", {});
        expect(row(changes())?.key).toBe(first.key);
        expect(lines(detail())).toContain("First edit");
        expect(reads).toHaveLength(2);
        writeFileSync(join(m.cwd, "context.txt"), "Written while away\n");
        p.away = false;
        p.tell("shown", true);
        await until(() => lines(detail()).includes("Written while away"));
        expect(reads.map((x) => x.path)).toEqual([undefined, "context.txt", undefined, "context.txt"]);
    } finally { await stop(); }
}, 20_000);

test("two machines with the same project path get separate rows and file links", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([
            { key: "Mac", name: "Mac", id: m.id, platform: "darwin" },
            { key: "Other", name: "Other", id: "second", platform: "linux" },
        ]),
        "phone.project.Mac": m.cwd, "phone.project.Other": m.cwd,
    } });
    try {
        await until(() => p.lists.length >= 2);
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", { on: "Mac" });
        p.tell("open", "changes", "folder-changes", "{}");
        const changes = () => p.views.get("changes");
        const a = await until(() => row(changes()));
        const at = changes().project;
        p.tell("open", "tree", "files", "{}");
        p.tell("open", "find", "project-search", "{}");
        await until(() => p.views.get("tree")?.rows.some((x: any) => x.path === "context.txt"));
        await p.run(p.views.get("find").action, { rev: 1, query: "First edit" });
        await until(() => p.views.get("find")?.matches);
        expect(p.views.get("tree").project).toBe(at);
        expect(p.views.get("find").project).toBe(at);
        await p.run("start.on", { on: "Other" });
        await until(() => row(changes()) && changes().project !== at);
        expect(row(changes()).key).not.toBe(a.key);
        p.tell("open", "lines", "folder-diff", JSON.stringify({ key: a.key }));
        p.tell("open", "doc", "file", JSON.stringify({ path: "context.txt", project: at }));
        await until(() => p.views.get("doc")?.error);
        expect(p.views.get("lines").gone).toBe(true);
        expect(p.requests).not.toContain("fs.document");
        await until(() => p.views.get("find")?.matches && p.views.get("find")?.project === changes().project);
        expect(p.views.get("tree").project).toBe(changes().project);
    } finally { p.end(); await m.stop(); }
}, 20_000);
