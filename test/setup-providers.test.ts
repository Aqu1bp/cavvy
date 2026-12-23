// What the setup screen asks of the server (gui/src/components/Setup.tsx): signing an agent CLI in with no session
// behind it and turning it on, installing one, and the folders to offer as a first project. Against the stand-in
// Claude Code, found on PATH as a new user's would be (not turned on).

import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { claudeSession } from "./helpers/cli-stores";

const iso = isolate();
const bin = tempDir("setup-providers-bin-");
function wrapper(name: string, body: string) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
}
wrapper("claude", `exec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-claude.ts")}" "$@"`);
// Installed, with no sign-in Cavvy can run itself.
wrapper("opencode", "exit 0");
process.env.PATH = `${bin}:${process.env.PATH}`;

const { Engine, RpcError } = await import("../src/server/engine");
const { removeAgentConfig, readAgentConfig } = await import("../src/providers/registry");
const { forgetClient } = await import("../src/providers/models");
import type { ServerEvent } from "../src/server/protocol";

const CLAUDE = process.env.CLAUDE_CONFIG_DIR!;

beforeEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
    removeAgentConfig("claude-code");
    forgetClient("claude-code");
    rmSync(CLAUDE, { recursive: true, force: true });
    mkdirSync(CLAUDE, { recursive: true });
});

afterAll(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
    iso.cleanup();
});

function engine() {
    const e = new Engine({ unloadAfterMs: 50 });
    const events: ServerEvent[] = [];
    const c = { subs: new Set<string>(), send: (ev: ServerEvent) => void events.push(ev) };
    e.clients.add(c);
    const signIns = () => events.flatMap((ev) => (ev.type === "providers.signIn" ? [ev] : []));
    const until = async (ok: () => boolean, what: string) => {
        const end = Date.now() + 10_000;
        while (Date.now() < end) {
            if (ok()) return;
            await Bun.sleep(20);
        }
        throw new Error(`never ${what}; sign-in events: ${JSON.stringify(signIns())}`);
    };
    return { e, c, events, signIns, until };
}

const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof RpcError ? e.code : `threw ${e}`));

test("the providers say which CLIs Cavvy can sign in itself", async () => {
    const { e, c } = engine();
    try {
        const list = await e.handle(c, "providers.list", {});
        const cli = (id: string) => list.find((p) => p.id === id)!.agentCli!;
        expect(cli("claude-code")).toMatchObject({ installed: true, signInHere: true });
        expect(cli("codex").signInHere).toBe(true);
        expect(cli("opencode").installed).toBe(true);
        expect(cli("opencode").signInHere).toBeUndefined();
    } finally {
        await e.stop();
    }
});

test("a CLI found signed in is turned on by its sign-in, and the window hears", async () => {
    process.env.FAKE_EMAIL = "me@example.com";
    const { e, c, events, signIns, until } = engine();
    try {
        expect(readAgentConfig("claude-code")).toBeUndefined();
        expect(await e.handle(c, "providers.signIn", { provider: "claude-code" })).toBeNull();
        await until(() => signIns().some((ev) => ev.end), "ended");
        expect(signIns()).toEqual([{ type: "providers.signIn", provider: "claude-code", end: "in" }]);
        expect(readAgentConfig("claude-code")).toBeDefined();
        expect(events.some((ev) => ev.type === "models.changed")).toBe(true);
        const list = await e.handle(c, "providers.list", {});
        expect(list.find((p) => p.id === "claude-code")).toMatchObject({ configured: true });
    } finally {
        await e.stop();
    }
});

test("a sign-in that ends without signing in says so, turns nothing on, and can be put off", async () => {
    // The stand-in's `auth login` exits at once, and its status stays signed out.
    process.env.FAKE_LOGGED_IN = "0";
    const { e, c, signIns, until } = engine();
    try {
        await e.handle(c, "providers.signIn", { provider: "claude-code" });
        await until(() => signIns().some((ev) => ev.view?.ended), "said it ended");
        expect(signIns().at(-1)!.view).toMatchObject({ step: "browser", ended: true, error: "The sign-in ended without signing in." });
        // Only what a row offers: starting over, putting it off, a pasted code.
        expect(await code(e.handle(c, "providers.signInAct", { provider: "claude-code", action: { action: "token" } }))).toBe("invalid");
        await e.handle(c, "providers.signInAct", { provider: "claude-code", action: { action: "later" } });
        await until(() => signIns().some((ev) => ev.end), "ended");
        expect(signIns().at(-1)).toEqual({ type: "providers.signIn", provider: "claude-code", end: "later" });
        expect(readAgentConfig("claude-code")).toBeUndefined();
    } finally {
        await e.stop();
    }
});

test("a window that goes takes its sign-in with it", async () => {
    process.env.FAKE_LOGGED_IN = "0";
    const { e, c, signIns, until } = engine();
    try {
        await e.handle(c, "providers.signIn", { provider: "claude-code" });
        await until(() => signIns().some((ev) => ev.view), "showed");
        const before = signIns().length;
        e.dropClient(c);
        await Bun.sleep(150);
        // Stopped, and nothing more is sent to a window that's gone.
        expect(signIns().length).toBe(before);
    } finally {
        await e.stop();
    }
});

test("what can't be signed in or installed from a window is refused by name", async () => {
    const { e, c } = engine();
    try {
        expect(await code(e.handle(c, "providers.signIn", { provider: "opencode" }))).toBe("unsupported");
        expect(await code(e.handle(c, "providers.signIn", { provider: "anthropic" }))).toBe("invalid");
        expect(await code(e.handle(c, "providers.signIn", { provider: "claude-code@other" }))).toBe("invalid");
        expect(await code(e.handle(c, "providers.install", { provider: "anthropic" }))).toBe("invalid");
        // One that's there already has nothing to install.
        expect(await e.handle(c, "providers.install", { provider: "claude-code" })).toEqual({ installed: true });
    } finally {
        await e.stop();
    }
});

test("the folders to offer are the ones the user's own Claude Code history names", async () => {
    const { e, c } = engine();
    try {
        expect(await e.handle(c, "projects.suggested", {})).toEqual([]);
        // A temporary folder isn't one (the fixture's own would be): a folder of this repository stands in.
        const folder = realpathSync(join(import.meta.dir, "fixtures"));
        claudeSession(CLAUDE, { cwd: folder, turns: [{ prompt: "hello", reply: "hi" }] });
        // (This checkout may itself be a worktree Claude Code made, which stands for its repository.)
        const tree = folder.indexOf("/.claude/worktrees/");
        const project = tree > 0 ? folder.slice(0, tree) : folder;
        const found = await e.handle(c, "projects.suggested", {});
        expect(found.map((p) => [p.path, p.name, p.from])).toEqual([[project, project.split("/").pop()!, ["claude-code"]]]);
    } finally {
        await e.stop();
    }
});

test("connecting one CLI asks for its own models only, and leaves the others' as fresh as they were", async () => {
    const asked: (string[] | undefined)[] = [];
    const at: Record<string, number> = { grok: 5, codex: 5 };
    const engine = new Engine({
        listModels: async (o) => {
            asked.push(o?.refresh ? undefined : o?.refreshIds);
            // As listAllModels does: those asked are listed anew, the others come from the cache.
            return ["claude-code", "grok", "codex"].map((id) => ({ provider: { id, name: id } as any, models: [], status: o?.refresh || o?.refreshIds?.includes(id) ? "ok" as const : "cached" as const, fetchedAt: at[id] ?? 9 }));
        },
    });
    await engine.refreshListings(true);
    // Another window's app listed Codex since: this one only read it.
    at.codex = 7;
    await engine.handle({ subs: new Set<string>(), send: () => {} } as any, "providers.connectCli", { provider: "claude-code" });
    expect(asked).toEqual([undefined, ["claude-code"]]);
    expect(engine.listings.map((l) => [l.provider.id, l.status])).toEqual([["claude-code", "ok"], ["grok", "ok"], ["codex", "cached"]]);
});

test("CLIs asked for at once are connected in turn, and one that can't be doesn't hold up the next", async () => {
    let [now, most] = [0, 0];
    const engine = new Engine({
        listModels: async () => {
            most = Math.max(most, ++now);
            await Bun.sleep(5);
            now--;
            return [];
        },
    });
    const connect = (provider: string) => engine.handle({ subs: new Set<string>(), send: () => {} } as any, "providers.connectCli", { provider });
    const [a, b, c] = await Promise.allSettled([connect("claude-code"), connect("openai"), connect("claude-code")]);
    expect([a.status, b.status, c.status]).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(most).toBe(1);
});

test("a slow model refresh that ends after a later one doesn't take away what was turned on meanwhile", async () => {
    const waits: ((ids: [string, number][]) => void)[] = [];
    const engine = new Engine({
        listModels: () => new Promise((r) => waits.push((ids) => r(ids.map(([id, fetchedAt]) => ({ provider: { id, name: id } as any, models: [], status: "ok" as const, fetchedAt }))))),
    });
    const [slow, later] = [engine.refreshListings(true), engine.refreshListings(false, ["codex"])];
    await Bun.sleep(1);
    waits[1]!([["claude-code", 1], ["codex", 5]]);
    await later;
    // One turned off since stays off, and an older list doesn't replace what's shown.
    waits[0]!([["claude-code", 9], ["codex", 4], ["grok", 9]]);
    await slow;
    expect(engine.listings.map((l) => [l.provider.id, l.fetchedAt])).toEqual([["claude-code", 9], ["codex", 5]]);
});
