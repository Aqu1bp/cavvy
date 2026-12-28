import { afterAll, afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { isolate, tempDir } from "./helpers/isolate";
import { secretsSnapshot } from "./helpers/secrets";

const iso = isolate();
const restore = await secretsSnapshot();
const { Engine } = await import("../src/server/engine");
const { getKey, storedKey, removeKey, forgetCachedKeys } = await import("../src/auth/credentials");
const { writeProvidersFile, readVertexConfig, readAgentConfig } = await import("../src/providers/registry");
const { forgetClient } = await import("../src/providers/models");
const { runCommand } = await import("../src/commands");
const cwd = tempDir("key-project-");
const dummy = "demo-value-one-1234567";
const other = "demo-value-two-7654321";
const id = "audit-test";
const name = "Demo";
const custom = (baseUrl: string, requiresKey = true) => writeProvidersFile({ custom: [{ id, name, baseUrl, requiresKey }] });
const settings = join(iso.home, "settings.json");

function api() {
    let status = 200;
    const calls: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        calls.push(new URL(request.url).pathname);
        // Test redaction even when the provider quotes the submitted value.
        return new Response(status === 200 ? '{"data":[]}' : request.headers.get("authorization"), { status });
    } });
    return { url: server.url.origin, calls, answer: (code: number) => { status = code; }, stop: () => server.stop(true) };
}
function rpc() {
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send() {} };
    return {
        add: (key: string, provider?: string) => engine.handle(client, "providers.setKey", { provider, key }),
        remove: (provider: string) => engine.handle(client, "providers.removeKey", { provider }),
        stop: () => engine.stop(),
    };
}
function tui(...answers: (string | boolean)[]) {
    const notices: string[] = [];
    const updated: string[] = [];
    let cancel = false;
    const app = {
        cwd, customCommands: [], renderLive() {}, print: (lines: string[]) => notices.push(...lines), notice: (line: string) => notices.push(line),
        showDialog: () => answers.shift(), pushDialog(d: { cancel(): void }) { if (cancel) queueMicrotask(() => d.cancel()); }, popDialog() {},
        keyChanged: async (p: string) => updated.push(p), refreshListings: async () => [], reloadSettings() {},
    };
    return { notices, updated, cancel: () => { cancel = true; }, run: (s: string) => runCommand(app as never, s) };
}
async function cli(args: string[], key = "") {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts"), "auth", ...args], {
        cwd, stdin: new TextEncoder().encode(key + "\n"), stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH, HOME: cwd, CAVVY_HOME: iso.home, CAVVY_NO_KEYCHAIN: "1", CAVVY_PRICES_URL: "" },
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
    forgetCachedKeys();
    const output = stdout + stderr;
    expect(output.includes(dummy) || output.includes(other)).toBe(false);
    return { code, output };
}
afterEach(async () => {
    delete process.env.AUDIT_TEST_API_KEY;
    forgetCachedKeys();
    forgetClient(id);
    await removeKey(id);
    await removeKey("tavily");
    writeProvidersFile({});
});
afterAll(() => { restore(); iso.cleanup(); });

test("keyless providers never receive a pasted key or store one, from any client", async () => {
    const server = api(), r = rpc();
    try {
        custom(server.url, false);
        await expect(r.add(dummy, id)).rejects.toThrow(/no API key|doesn't use an API key/);
        const t = tui(dummy);
        await t.run("/login " + id);
        expect(t.notices.join()).toMatch(/needs no key|doesn't use an API key/);
        expect(t.updated).toBeEmpty();
        const c = await cli(["add", id], dummy);
        expect(c.code).toBe(1);
        expect(c.output).toMatch(/no API key|doesn't use an API key/);
        expect(server.calls).toBeEmpty();
        expect(await storedKey(id)).toBeUndefined();
    } finally { await server.stop(); await r.stop(); }
});

test("the terminal asks on an unknown format and skips an unverified or cancelled change", async () => {
    const server = api();
    try {
        custom(server.url);
        const first = tui(dummy, id);
        await first.run("/login");
        expect(first.updated).toEqual([id]);
        expect(first.notices.join()).not.toContain(dummy);
        server.answer(503);
        const deny = tui(other, false);
        await deny.run("/login " + id);
        expect(deny.updated).toBeEmpty();
        expect((await storedKey(id))?.value === dummy).toBe(true);
        const cancelled = tui(other);
        cancelled.cancel();
        await cancelled.run("/login " + id);
        expect(cancelled.updated).toBeEmpty();
        expect((await storedKey(id))?.value === dummy).toBe(true);
        const allow = tui(other, true);
        await allow.run("/login " + id);
        expect(allow.updated).toEqual([id]);
        expect((await storedKey(id))?.value === other).toBe(true);
        await allow.run("/logout " + id);
        expect(await storedKey(id)).toBeUndefined();
    } finally { await server.stop(); }
});

test("a refused key keeps the old one and API and command-line warnings stay masked", async () => {
    const server = api(), r = rpc();
    try {
        custom(server.url);
        await expect(r.add(dummy)).rejects.toMatchObject({ code: "ambiguous" });
        await expect(r.add("two values", id)).rejects.toThrow(/single key/);
        expect(server.calls).toBeEmpty();
        const added = await r.add(" " + dummy + " ", id.toUpperCase());
        expect(added.provider).toBe(id);
        expect(JSON.stringify(added)).not.toContain(dummy);
        server.answer(401);
        await expect(r.add(other, id)).rejects.toThrow(/rejected/);
        expect((await cli(["add", id], other)).code).toBe(1);
        expect((await storedKey(id))?.value === dummy).toBe(true);
        server.answer(503);
        const saved = await r.add(other, id);
        expect(saved.warning).toMatch(/verify/);
        expect(saved.warning).not.toContain(other);
        expect((await storedKey(id))?.value === other).toBe(true);
        const c = await cli(["add", id], dummy);
        expect(c.code).toBe(0);
        expect(c.output).toMatch(/verify/);
        expect((await storedKey(id))?.value === dummy).toBe(true);
        expect(server.calls).toEqual(Array(5).fill("/models"));
        process.env.AUDIT_TEST_API_KEY = "environment-value";
        forgetCachedKeys();
        expect((await r.add(other, id)).warning).toContain("$AUDIT_TEST_API_KEY");
        expect((await getKey(id))?.source).toBe("env");
        await expect(r.remove(id)).rejects.toThrow(/AUDIT_TEST_API_KEY/);
        expect((await storedKey(id))?.value === other).toBe(true);
        delete process.env.AUDIT_TEST_API_KEY;
        forgetCachedKeys();
        await r.remove(id);
        expect(await storedKey(id)).toBeUndefined();
    } finally { await server.stop(); await r.stop(); }
});

test("removing a Vertex setup from the command line resets its model choices just like /logout", async () => {
    writeProvidersFile({ vertex: { account: "me@example.com", location: "global", project: "demo-project" } });
    writeFileSync(settings, JSON.stringify({ model: "vertex:demo", smallModel: "audit-test:small", reviewModel: "vertex:review" }));
    const c = await cli(["remove", "vertex"]);
    expect(c.code).toBe(0);
    expect(readVertexConfig()).toBeUndefined();
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ smallModel: "audit-test:small" });
});


test("even a refusal quoting the value in its HTTP status line keeps it private", async () => {
    const quoted = "keyless-shape-quoted-on-refusal";
    // Bun.serve substitutes the standard reason for a 401. Send the provider's reason verbatim.
    const server = Bun.listen({
        hostname: "127.0.0.1", port: 0,
        socket: { data(socket) { socket.end(`HTTP/1.1 401 ${quoted}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } },
    });
    const r = rpc();
    try {
        custom(`http://127.0.0.1:${server.port}`);
        const error = await r.add(quoted, id).then(() => "", (e: Error) => e.message);
        expect(error).toContain("401");
        expect(error.includes(quoted)).toBe(false);
        const refused = await cli(["add", id], quoted);
        expect(refused.code).toBe(1);
        expect(refused.output.includes(quoted)).toBe(false);
        const term = tui(quoted);
        await term.run("/login " + id);
        expect(term.notices.join()).toContain("401");
        expect(term.notices.join().includes(quoted)).toBe(false);
        expect(await storedKey(id)).toBeUndefined();
    } finally { server.stop(true); await r.stop(); }
});

test("a check cannot save a key to a different endpoint under the same name", async () => {
    const { addProviderKey } = await import("../src/auth/provider-key");
    const first = api(), next = api();
    try {
        custom(first.url);
        await expect(addProviderKey(id, dummy, {
            checking: async (_p, check) => {
                const reply = await check();
                custom(next.url);
                return reply;
            },
        })).rejects.toThrow(/changed/);
        expect(await storedKey(id)).toBeUndefined();
        expect(first.calls).toEqual(["/models"]);
        expect(next.calls).toBeEmpty();
        const kept = await addProviderKey(id, other, {
            checking: async (_p, check) => {
                const reply = await check();
                writeProvidersFile({ custom: [{ id, name, baseUrl: next.url, requiresKey: true }], agents: { codex: {} } });
                return reply;
            },
        });
        expect(kept?.provider).toBe(id);
        expect((await storedKey(id))?.value === other).toBe(true);
    } finally { await first.stop(); await next.stop(); }
});

test("a search key can be identified without validating against a model endpoint", async () => {
    const r = rpc();
    try {
        const value = "tvly-synthetic-search-lookup-only";
        const saved = await r.add(value);
        expect(saved.provider).toBe("tavily");
        expect(saved.masked).not.toContain(value);
        expect((await storedKey("tavily"))?.value === value).toBe(true);
        expect((await cli(["remove", "TAVILY"])).code).toBe(0);
        expect(await storedKey("tavily")).toBeUndefined();
    } finally { await r.stop(); }
});

test("a CLI or gcloud login is separate from keys and named accounts stay protected", async () => {
    const r = rpc();
    try {
        writeProvidersFile({
            vertex: { account: "me@example.com", project: "demo-project", location: "global" },
            agents: { codex: { accounts: [{ id: "one", name: "One", folder: cwd, managed: false }] } },
        });
        for (const provider of ["vertex", "codex", "claude-code"]) {
            await expect(r.add(dummy, provider)).rejects.toMatchObject({ code: "invalid" });
            expect(await storedKey(provider)).toBeUndefined();
        }
        await expect(r.remove("vertex")).rejects.toMatchObject({ code: "invalid" });
        expect(readVertexConfig()?.project).toBe("demo-project");
        await expect(r.remove("codex")).rejects.toMatchObject({ code: "invalid" });
        expect((await cli(["remove", "codex"])).code).toBe(1);
        const term = tui();
        await term.run("/logout codex");
        expect(term.notices.join()).toContain("named accounts");
        expect(readAgentConfig("codex")?.accounts?.map((a) => a.id)).toEqual(["one"]);
    } finally { await r.stop(); }
});

test("an unknown provider stops all three entry points before accepting input", async () => {
    const r = rpc();
    try {
        const app = tui(dummy);
        await app.run("/login missing");
        expect(app.notices.join()).toContain('or "custom"');
        const c = await cli(["add", "missing"], dummy);
        expect(c.code).toBe(1);
        expect(c.output).toContain("Unknown provider");
        await expect(r.add(dummy, "missing")).rejects.toThrow(/Unknown provider/);
        expect(await storedKey("missing")).toBeUndefined();
    } finally { await r.stop(); }
});
