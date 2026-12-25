// A session whose folder is gone (a worktree removed outside Cavvy, a project moved) opens to be read, and is opened again as any other once the folder is back.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { Message } from "../src/providers/types";
import type { EngineClient } from "../src/server/engine";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { Session } = await import("../src/agent/session");
const { isTrusted } = await import("../src/config/trust");
afterAll(iso.cleanup);

const prompt = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], meta: { kind: "prompt" } });
const GONE = "This session's folder is gone. Put ";
const missing = { code: "folder_missing", message: expect.stringContaining(GONE) };

async function setup() {
    const engine = new Engine({ listModels: async () => [] });
    const dir = join(realpathSync(tempDir("gone-")), "project");
    mkdirSync(dir);
    const made = Session.create(dir);
    made.push(prompt("what was said"));
    made.release();
    const events: any[] = [];
    const client: EngineClient = { subs: new Set(), send: (e) => void events.push(e) };
    engine.clients.add(client);
    const call = (method: string, params = {}) => engine.handle(client, method as never, { id: made.meta.id, ...params }) as Promise<any>;
    return { engine, dir, id: made.meta.id, call, events, client, away: () => renameSync(dir, `${dir}-away`), back: () => renameSync(`${dir}-away`, dir) };
}

test("it opens to be read, says why nothing can run, and refuses all that would", async () => {
    const s = await setup();
    try {
        // Open before in this server, whose workspace of the folder is still there.
        await s.call("session.open");
        s.client.subs.clear();
        await s.call("session.close");
        s.away();
        const shown = JSON.stringify(await s.call("session.open"));
        expect(shown).toContain("what was said");
        expect(shown).toContain(GONE);
        expect(await s.call("session.export")).toMatchObject({ markdown: expect.stringContaining("what was said") });
        for (const [method, p] of [
            ["session.send", { text: "hello", files: [{ name: "a.zip", mediaType: "application/zip", data: Buffer.from("PK\u0003\u0004").toString("base64") }] }],
            ["session.sideChat", { text: "hello" }], ["session.compact", {}], ["session.regenerateTitle", {}], ["session.mcp", {}],
            ["session.gitChanges", { scope: "uncommitted" }], ["session.setMode", { mode: "plan" }],
        ] as const) await expect(s.call(method, p)).rejects.toMatchObject(missing);
        await expect(s.engine.peerHost().open(s.id)).rejects.toMatchObject(missing);
        expect(() => s.engine.workspaceFor(s.dir)).toThrow("no longer exists");
        const rt = s.engine.runtimes.get(s.id)!;
        // Having nothing in it says nothing of what comes back there; and no attachment made the folder again.
        expect([rt.ws.trusted, isTrusted(join(s.dir, "x")), existsSync(s.dir)]).toEqual([false, false, false]);
    } finally {
        await s.engine.stop();
    }
});

test("the folder back, the first thing asked isn't done but has its window open it again as any other", async () => {
    const s = await setup();
    const reloads = () => s.events.filter((e) => e.type === "session.reload").length;
    try {
        // Read before, its settings read again while it was gone: as they are now that it's back.
        mkdirSync(join(s.dir, ".cavvy"));
        writeFileSync(join(s.dir, ".cavvy", "settings.json"), JSON.stringify({ permissions: { defaultMode: "plan" } }));
        await s.call("projects.trust", { path: s.dir, trust: true });
        s.engine.workspaceFor(s.dir);
        s.away();
        s.engine.reloadSettings();
        await s.call("session.open");
        const read = s.engine.runtimes.get(s.id)!;
        expect(read.mode).not.toBe("plan");
        // Where its agent works stays as it was saved.
        read.session.setWorkdir("/elsewhere");
        read.git.branchMoved();
        expect(read.session.workdir).toBe("/elsewhere");
        read.session.setWorkdir(undefined);
        s.back();
        // The window hasn't shown the mode the folder's settings give it: nothing is sent in it.
        await expect(s.call("session.send", { text: "hello" })).rejects.toMatchObject({ code: "busy", message: "This session's folder is back. Try again." });
        const again = await s.call("session.open");
        const rt = s.engine.runtimes.get(s.id)!;
        expect(rt).not.toBe(read);
        expect([rt.ws.absent, rt.ws.trusted, s.engine.workspaceFor(s.dir) === rt.ws, reloads(), again.state.mode]).toEqual([false, true, true, 1, "plan"]);
        expect(JSON.stringify(again)).not.toContain(GONE);
        expect(rt.session.messageCount).toBe(1);
    } finally {
        await s.engine.stop();
    }
});

test("opening it again does too, and tells the other windows", async () => {
    const s = await setup();
    try {
        s.away();
        await s.call("session.open");
        const events: any[] = [];
        const other: EngineClient = { subs: new Set(), send: (e) => void events.push(e) };
        s.engine.clients.add(other);
        await s.engine.handle(other, "session.open", { id: s.id });
        s.back();
        expect(JSON.stringify(await s.call("session.open"))).not.toContain(GONE);
        expect(events.filter((e) => e.type === "session.reload")).toHaveLength(1);
        expect(s.events.filter((e) => e.type === "session.reload")).toHaveLength(0);
    } finally {
        await s.engine.stop();
    }
});

test("closed again while the folder is gone, it opens later with the folder's settings as they are then", async () => {
    const s = await setup();
    try {
        mkdirSync(join(s.dir, ".cavvy"));
        writeFileSync(join(s.dir, ".cavvy", "settings.json"), JSON.stringify({ permissions: { defaultMode: "plan" } }));
        await s.call("projects.trust", { path: s.dir, trust: true });
        s.engine.workspaceFor(s.dir);
        s.away();
        s.engine.reloadSettings();
        await s.call("session.open");
        await s.call("session.close");
        s.back();
        expect((await s.call("session.open")).state.mode).toBe("plan");
    } finally {
        await s.engine.stop();
    }
});

test("what comes back with configuration that runs commands is asked about first; answered, it's opened again", async () => {
    const s = await setup();
    try {
        writeFileSync(join(s.dir, ".mcp.json"), JSON.stringify({ mcpServers: { x: { command: "true" } } }));
        s.away();
        await s.call("session.open");
        s.back();
        await expect(s.call("session.send", { text: "hello" })).rejects.toMatchObject({ code: "needs_trust", folder: s.dir, message: expect.stringMatching(/that can run commands\.$/) });
        await expect(s.call("session.open")).rejects.toMatchObject({ code: "needs_trust", folder: undefined });
        expect(s.engine.runtimes.get(s.id)!.ws.absent).toBe(true);
        await s.call("projects.trust", { path: s.dir, trust: true });
        expect(s.events.some((e) => e.type === "session.reload") || !s.engine.runtimes.has(s.id)).toBe(true);
        expect((await s.call("session.open")).state.trusted).toBe(true);
        expect(s.engine.runtimes.get(s.id)!.ws.absent).toBe(false);
    } finally {
        await s.engine.stop();
    }
});
