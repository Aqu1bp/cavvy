import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "../src/server/rpc-error";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function home() {
    const m = await startMachine(undefined, { project(cwd) {
        mkdirSync(join(cwd, "dir", "inside"), { recursive: true });
        writeFileSync(join(cwd, "dir", "inside", "a.txt"), "nested\n");
        writeFileSync(join(cwd, "A.md"), "# A\r\nhello\r\n");
    } });
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]),
        "phone.project.Mac": m.cwd,
    } });
    const open = (key: string, view: string, params = {}) => {
        p.tell("open", key, view, JSON.stringify(params));
        return () => p.views.get(key);
    };
    const ready = async () => {
        const v = open("home", "home");
        await p.run("start.on", { on: "Mac" });
        await until(() => v()?.cwd === m.cwd && !v().asking);
    };
    const stop = async () => { p.end(); await m.stop(); };
    return { m, p, open, ready, stop };
}

test("Files never relabels old rows as the new project, even while loading or after a failed read", async () => {
    const { m, p, open, ready, stop } = await home();
    const gate = Promise.withResolvers<void>();
    try {
        await ready();
        const other = join(m.dir, "second");
        mkdirSync(other);
        writeFileSync(join(other, "B.txt"), "other");
        let pending = false;
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            if (method === "fs.children" && (params as { cwd: string }).cwd === other) {
                pending = true;
                await gate.promise;
                throw new RpcError("Connection lost", "disconnected");
            }
            return handle.call(m.engine, c, method, params);
        };
        const tree = open("tree", "files");
        const paths = () => tree()?.rows.map((r: any) => r.path);
        await until(() => paths()?.includes("A.md"));
        await p.run("project", { path: other });
        await until(() => tree().cwd === other && pending);
        expect(paths()).not.toContain("A.md");
        gate.resolve();
        await until(() => tree().rows[0]?.note === "Connection lost");
        expect(paths()).not.toContain("A.md");
    } finally { gate.resolve(); await stop(); }
}, 20_000);

test("Files refreshes reopened folders and ignores a superseded filter or a tap from a closed list", async () => {
    const { m, p, open, ready, stop } = await home();
    const gate = Promise.withResolvers<void>();
    try {
        await ready();
        const filters: string[] = [];
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            if (method === "fs.mentions") {
                const { query, limit } = params as { query: string; limit: number };
                filters.push(query);
                if (query === "old") { await gate.promise; return ["stale"] as never; }
                if (query === "full") return Array.from({ length: limit }, (_, i) => `hit-${i}`) as never;
                return ["dir/inside/"] as never;
            }
            return handle.call(m.engine, c, method, params);
        };
        const tree = open("tree", "files");
        const row = (path: string) => tree()?.rows.find((r: any) => r.path === path);
        await until(() => row("dir/"));
        const call = (name: string, data: object) => p.run(`files.${name}:${tree().key}`, data);
        const filter = (text: string) => call("filter", { text });
        for (const q of ["o", "ol", "old"]) await filter(q);
        await until(() => filters.length);
        await filter("full");
        await until(() => row("hit-199"));
        expect(tree().capped).toBe(true);
        gate.resolve();
        await filter(" inside ");
        expect(tree().capped).toBeUndefined();
        await until(() => row("dir/inside/"));
        expect(row("stale")).toBeUndefined();
        expect(filters).toEqual(["old", "full", "inside"]);
        await call("reveal", { dir: "dir/inside/" });
        expect(await until(() => row("dir/inside/a.txt"))).toMatchObject({ name: "a.txt", d: 2 });
        await call("toggle", { dir: "dir/" });
        expect(row("dir/inside/a.txt")).toBeUndefined();
        writeFileSync(join(m.cwd, "dir/inside/b.txt"), "new");
        await call("toggle", { dir: "dir/" });
        await until(() => row("dir/inside/b.txt"));
        p.tell("close", "tree");
        const next = open("next", "files");
        await until(() => next()?.rows.some((r: any) => r.path === "dir/"));
        await expect(filter("after-close")).rejects.toThrow("no action");
        expect(next().filter).toBe("");
    } finally { gate.resolve(); await stop(); }
}, 20_000);

test("saving once preserves the last edit, refreshes once and keeps CRLF on disk", async () => {
    const { m, p, open, ready, stop } = await home();
    const gate = Promise.withResolvers<void>();
    try {
        await ready();
        let saves = 0;
        const reads: (string | undefined)[] = [];
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            if (method === "fs.document") reads.push((params as { have?: string }).have);
            if (method === "fs.save") { saves++; await gate.promise; }
            return handle.call(m.engine, c, method, params);
        };
        const file = open("one", "file", { path: "A.md", line: 2 });
        await until(() => file()?.editable);
        const call = (name: string, data = {}) => p.run(`file.${name}:${file().key}`, data);
        expect(file().text).toBe("# A\r\nhello\r\n");
        await call("refresh");
        await until(() => reads.length === 2);
        expect(reads[1]).toBeTruthy();
        await call("edit");
        expect(file().editing.original).toBe("# A\nhello\n");
        await call("typed", { text: "my edit\n" });
        await call("edit");
        expect(file().editing.unsaved).toBe(true);
        const saving = call("save", { text: "my edit\nnow\n" });
        await until(() => saves === 1);
        await call("typed", { text: "late" });
        await call("discard");
        await call("save", { text: "duplicate" });
        expect(file().editing).toMatchObject({ saving: true, unsaved: true });
        gate.resolve();
        expect(await saving).toBe(true);
        await until(() => file().editable && file().text === "my edit\r\nnow\r\n");
        expect(readFileSync(join(m.cwd, "A.md"), "utf8")).toBe("my edit\r\nnow\r\n");
        expect(reads).toHaveLength(3);
        expect(reads[2]).toBeUndefined();
        expect(saves).toBe(1);
        expect(file().editing).toBeUndefined();
        await call("raw", { on: false });
        expect(file().blocks).toBeDefined();
    } finally { gate.resolve(); await stop(); }
}, 20_000);

test("a failed save keeps the draft for the original file, including after navigating away", async () => {
    const { m, p, open, ready, stop } = await home();
    try {
        await ready();
        const file = open("one", "file", { path: "A.md" });
        await until(() => file()?.editable);
        await p.run(`file.edit:${file().key}`, {});
        writeFileSync(join(m.cwd, "A.md"), "somebody else\n");
        expect(await p.run(`file.save:${file().key}`, { text: "unsent\n" })).toBe(false);
        expect(file().editing.error).toBeTruthy();
        p.tell("close", "one");
        const back = open("two", "file", { path: "A.md" });
        await until(() => back()?.editing);
        await expect(p.run(`file.discard:${file().key}`, {})).rejects.toThrow("no action");
        expect(back().editing).toMatchObject({ original: "unsent\n", unsaved: true });
        expect(readFileSync(join(m.cwd, "A.md"), "utf8")).toBe("somebody else\n");
        await p.run(`file.discard:${back().key}`, {});
        await until(() => back()?.blocks);
        const shot = open("picture", "file", { path: "shot.png" });
        await until(() => shot()?.kind === "image");
        await p.run(`file.edit:${shot().key}`, {});
        expect(shot().editable).toBeUndefined();
        expect(shot().editing).toBeUndefined();
    } finally { await stop(); }
}, 20_000);

for (const fail of [false, true]) test(`a file opened while the session is loading shows ${fail ? "the error" : "the document"}`, async () => {
    const { m, p, open, stop } = await home();
    const ready = Promise.withResolvers<void>();
    let pending = false;
    try {
        const handle = m.engine.handle, reads: unknown[] = [];
        m.engine.handle = async (c, method, params) => {
            if (method === "session.open") {
                pending = true;
                await ready.promise;
                if (fail) throw new RpcError("Connection refused", "disconnected");
            }
            if (method === "fs.document") reads.push(params);
            return handle.call(m.engine, c, method, params);
        };
        await until(() => p.views.get("list")?.rows?.length);
        const id = m.session;
        open("session", "session", { id });
        const activating = p.run("activate", { id });
        await until(() => pending);
        const file = open("book", "file", { id, path: join(m.cwd, "A.md"), line: 1 });
        const tree = open("tree", "files", { id });
        expect(file().loading).toBe(true);
        expect(reads).toHaveLength(0);
        ready.resolve();
        await activating;
        if (fail) {
            await until(() => file().error);
            expect(file().error).toContain("Connection refused");
            expect(tree().rows[0]?.note).toContain("Connection refused");
            expect(reads).toHaveLength(0);
        } else {
            await until(() => file().editable && tree().rows.some((r: any) => r.path === "A.md"));
            expect(file().text).toContain("hello");
            expect(reads).toEqual([{ cwd: m.cwd, sessionId: id, path: "A.md" }]);
        }
    } finally { ready.resolve(); await stop(); }
}, 20_000);

test("moving Home cannot send a draft to a different project with the same file name", async () => {
    const { m, p, open, ready, stop } = await home();
    try {
        await ready();
        const other = join(m.dir, "second");
        mkdirSync(other);
        writeFileSync(join(other, "A.md"), "# Second\n");
        const file = open("one", "file", { path: "A.md" });
        await until(() => file()?.editable);
        await p.run("file.edit:one", {});
        await p.run("file.typed:one", { text: "first edit" });
        const typed = file();
        await p.run("file.typed:one", { text: "first edit, longer" });
        expect(file()).toBe(typed);
        await p.run("project", { path: other });
        await until(() => file().error);
        const second = open("two", "file", { path: "A.md", line: 1 });
        await until(() => second()?.editable);
        await p.run("file.edit:two", {});
        await p.run("file.save:one", { text: "late save" });
        expect(second().editing.original).toBe("# Second\n");
        expect(readFileSync(join(other, "A.md"), "utf8")).toBe("# Second\n");
        expect(p.requests).not.toContain("fs.save");
        await p.run("project", { path: m.cwd });
        await until(() => file()?.editing);
        expect(file().editing.original).toBe("first edit, longer");
    } finally { await stop(); }
}, 20_000);

test("a read-only link stays read-only and never supplies a revision to the project", async () => {
    const { m, p, open, ready, stop } = await home();
    try {
        await ready();
        const outside = join(m.dir, "notes.txt");
        const handle = m.engine.handle, requests: string[] = [], have: unknown[] = [];
        m.engine.handle = async (c, method, params) => {
            if (method === "fs.read" || method === "fs.document" || method === "fs.save") {
                requests.push(method);
                have.push((params as { have?: string }).have);
                if (method === "fs.document") throw new RpcError("Outside project", "outside");
                return { path: outside, kind: "text", text: "read only", version: "not-an-edit", rev: "outside-version" } as never;
            }
            return handle.call(m.engine, c, method, params);
        };
        const absolute = open("external", "file", { path: outside });
        await until(() => absolute()?.text === "read only");
        const linked = open("link", "file", { path: "link.txt" });
        await until(() => linked()?.text === "read only");
        for (const view of [absolute, linked]) {
            expect(view().editable).toBeUndefined();
            await p.run(`file.edit:${view().key}`, {});
            await p.run(`file.save:${view().key}`, { text: "do not send" });
            expect(view().editing).toBeUndefined();
        }
        await p.run("file.refresh:link", {});
        await until(() => requests.length === 5);
        expect(requests).toEqual(["fs.read", "fs.document", "fs.read", "fs.document", "fs.read"]);
        expect(have.every((r) => r === undefined)).toBe(true);
    } finally { await stop(); }
}, 20_000);

test("a late read cannot revert a refresh, and a disconnect keeps the current document", async () => {
    const { m, p, open, ready, stop } = await home();
    const gate = Promise.withResolvers<void>();
    try {
        await ready();
        const handle = m.engine.handle;
        let asked = 0;
        m.engine.handle = async (c, method, params) => {
            if (method === "fs.document") {
                const n = ++asked;
                if (n === 1) await gate.promise;
                if (n === 3) throw new RpcError("Lost", "disconnected");
                if (n === 4) throw new RpcError("Removed", "missing");
                return { kind: "text", path: "info.txt", text: n === 1 ? "stale" : "fresh" } as never;
            }
            return handle.call(m.engine, c, method, params);
        };
        const doc = open("doc", "file", { path: "info.txt" });
        await until(() => asked === 1);
        await p.run("file.refresh:doc", {});
        await until(() => doc()?.text === "fresh");
        const result = doc();
        const answers = () => [...p.sockets.values()].flatMap((s) => s.answers).filter((m) => m === "fs.document").length;
        gate.resolve();
        await until(() => answers() >= 2);
        expect(doc()).toBe(result);
        await p.run("file.refresh:doc", {});
        await until(() => answers() >= 3);
        expect(doc()).toBe(result);
        await p.run("file.refresh:doc", {});
        await until(() => doc().error === "Removed");
        expect(doc().text).toBeUndefined();
    } finally { gate.resolve(); await stop(); }
}, 20_000);

test("paging a wide folder keeps all entries and doesn't ask the server again", async () => {
    const { m, p, open, ready, stop } = await home();
    try {
        await ready();
        const handle = m.engine.handle;
        let reads = 0;
        m.engine.handle = async (c, method, params) => {
            if (method === "fs.children") {
                reads++;
                return Array.from({ length: 401 }, (_, i) => `row-${i}`) as never;
            }
            return handle.call(m.engine, c, method, params);
        };
        const tree = open("tree", "files");
        await until(() => tree()?.rows?.length > 1);
        expect(tree().rows).toHaveLength(201);
        expect(tree().rows.at(-1).note).toBe("more");
        await p.run("files.more:tree", { dir: "" });
        expect(tree().rows).toHaveLength(401);
        expect(tree().rows.at(-1).note).toBe("more");
        await p.run("files.more:tree", { dir: "" });
        expect(tree().rows.at(-1).path).toBe("row-400");
        expect(reads).toBe(1);
    } finally { await stop(); }
}, 20_000);
