// A session whose folder is gone (a worktree removed outside Cavvy, a project moved) opens to be read, and goes on once the folder is back.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, renameSync, writeFileSync } from "fs";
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

async function setup() {
    const engine = new Engine({ listModels: async () => [] });
    const dir = join(realpathSync(tempDir("gone-")), "project");
    mkdirSync(dir);
    const made = Session.create(dir);
    made.push(prompt("what was said"));
    made.release();
    renameSync(dir, `${dir}-away`);
    const client: EngineClient = { subs: new Set(), send: () => {} };
    const call = (method: string, params = {}) => engine.handle(client, method as never, { id: made.meta.id, ...params }) as Promise<any>;
    return { engine, dir, id: made.meta.id, call, back: () => renameSync(`${dir}-away`, dir) };
}

test("it opens to be read, says why nothing can run, and refuses a message; the folder back, it's set up as if opened then", async () => {
    const s = await setup();
    try {
        const shown = JSON.stringify(await s.call("session.open"));
        expect(shown).toContain("what was said");
        expect(shown).toContain(GONE);
        const rt = s.engine.runtimes.get(s.id)!;
        await expect(s.call("session.send", { text: "hello" })).rejects.toMatchObject({ code: "folder_missing", message: expect.stringContaining(GONE) });
        await expect(s.call("session.gitChanges", { scope: "uncommitted" })).rejects.toMatchObject({ code: "folder_missing" });
        // Having nothing in it says nothing of what comes back there.
        expect([rt.ws.absent, rt.ws.trusted, isTrusted(s.dir)]).toEqual([true, false, false]);
        s.back();
        expect(rt.folderGone()).toBeUndefined();
        expect([rt.ws.absent, rt.ws.trusted]).toEqual([false, true]);
        expect(s.engine.workspaceFor(s.dir)).toBe(rt.ws);
    } finally {
        await s.engine.stop();
    }
});

test("what comes back with configuration that runs commands is asked about first", async () => {
    const s = await setup();
    try {
        writeFileSync(join(`${s.dir}-away`, ".mcp.json"), JSON.stringify({ mcpServers: { x: { command: "true" } } }));
        await s.call("session.open");
        s.back();
        await expect(s.call("session.send", { text: "hello" })).rejects.toMatchObject({ code: "needs_trust" });
        await expect(s.call("session.open")).rejects.toMatchObject({ code: "needs_trust" });
        const { ws } = s.engine.runtimes.get(s.id)!;
        expect([ws.absent, ws.trusted, ws.mcp.servers.size]).toEqual([true, false, 0]);
    } finally {
        await s.engine.stop();
    }
});
