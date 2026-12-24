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
        expect(() => s.engine.workspaceFor(s.dir)).not.toThrow();
        const rt = s.engine.runtimes.get(s.id)!;
        // Having nothing in it says nothing of what comes back there; and no attachment made the folder again.
        expect([rt.ws.trusted, isTrusted(join(s.dir, "x")), existsSync(s.dir)]).toEqual([false, false, false]);
    } finally {
        await s.engine.stop();
    }
});

test("the folder back, the first thing asked opens it again as any other, and its window asks for it anew", async () => {
    const s = await setup();
    try {
        s.away();
        await s.call("session.open");
        const read = s.engine.runtimes.get(s.id)!;
        s.back();
        // Two at once: opened again once.
        await Promise.all([s.call("session.gitChanges", { scope: "uncommitted" }).catch((e) => expect(e.code).not.toBe("folder_missing")), s.call("session.setMode", { mode: "plan" })]);
        const rt = s.engine.runtimes.get(s.id)!;
        expect(rt).not.toBe(read);
        expect([rt.ws.absent, rt.ws.trusted, s.engine.workspaceFor(s.dir) === rt.ws]).toEqual([false, true, true]);
        expect(s.events.filter((e) => e.type === "session.reload")).toEqual([{ type: "session.reload", sessionId: s.id }]);
        const again = await s.call("session.open");
        expect(again.state.mode).toBe("plan");
        expect(JSON.stringify(again)).not.toContain(GONE);
    } finally {
        await s.engine.stop();
    }
});

test("what comes back with configuration that runs commands is asked about first, for its folder", async () => {
    const s = await setup();
    try {
        writeFileSync(join(s.dir, ".mcp.json"), JSON.stringify({ mcpServers: { x: { command: "true" } } }));
        s.away();
        await s.call("session.open");
        s.back();
        for (const [method, p] of [["session.send", { text: "hello" }], ["session.open", {}]] as const) await expect(s.call(method, p)).rejects.toMatchObject({ code: "needs_trust", folder: s.dir });
        expect(s.engine.runtimes.get(s.id)!.ws.absent).toBe(true);
        await s.call("projects.trust", { path: s.dir, trust: true });
        expect((await s.call("session.open")).state.trusted).toBe(true);
    } finally {
        await s.engine.stop();
    }
});
