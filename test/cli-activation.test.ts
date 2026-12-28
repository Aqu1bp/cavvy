import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { cliStatusCommand } = await import("../src/backends");
const { Engine } = await import("../src/server/engine");
const { runCommand } = await import("../src/commands");
const { readAgentConfig, writeProvidersFile } = await import("../src/providers/registry");
const { forgetClient } = await import("../src/providers/models");
const { LOGIN_EXIT } = await import("../src/servers/remote");

const cwd = tempDir("cli-project-");
const bin = tempDir("cli-tools-");
const oldPath = process.env.PATH;
function tool(name: string, body: string) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
}
beforeEach(() => {
    process.env.PATH = `${bin}:${oldPath}`;
    writeProvidersFile({});
    for (const id of ["opencode", "claude-code", "claude-code@office"]) forgetClient(id);
});

afterAll(() => {
    process.env.PATH = oldPath;
    iso.cleanup();
});

async function cli(...args: string[]) {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts"), ...args], {
        cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { SHELL: "/bin/false", PATH: bin, HOME: cwd, CAVVY_HOME: iso.home, CAVVY_NO_KEYCHAIN: "1", CAVVY_PRICES_URL: "" },
    });
    const [code, out, err] = await Promise.all([p.exited, p.stdout.text(), p.stderr.text()]);
    return { code, text: out + err };
}

async function login(id: string, cancel = false) {
    const notices: string[] = [], changed: string[] = [];
    await runCommand({
        cwd, customCommands: [], accountPlans: new Map(), renderLive() {},
        notice: (line: string) => notices.push(line), print: (lines: string[]) => notices.push(...lines),
        pushDialog(d: { cancel(): void }) { if (cancel) queueMicrotask(() => d.cancel()); }, popDialog() {},
        keyChanged: async (p: string) => changed.push(p), refreshListings: async () => [],
    } as never, `/login ${id}`);
    return { changed, text: notices.join("\n") };
}

async function connect(provider: string) {
    const e = new Engine({ listModels: async () => [] });
    try {
        return await e.handle({ subs: new Set<string>(), send() {} }, "providers.connectCli", { provider });
    } finally {
        await e.stop();
    }
}

test("the terminal names each CLI's actual status check", () => {
    expect(cliStatusCommand("opencode")).toBe("opencode auth list");
    expect(cliStatusCommand("claude-code@office")).toBe("claude auth status");
    expect(cliStatusCommand("grok")).toBe("grok models");
    expect(cliStatusCommand("codex")).toBe("codex app-server · account/read");
});

test("a missing installation is distinct from a failed check and a signed-out account", async () => {
    const setup = { path: join(cwd, "missing") };
    writeProvidersFile({ agents: { "claude-code": setup } });
    const t = await login("claude-code");
    expect(t.changed).toEqual([]);
    expect(t.text).toContain("isn't installed");
    const c = await cli("auth", "add", "claude-code");
    expect(c.code).toBe(1);
    expect(c.text).toContain("not installed");
    expect((await cli("host", "login", "claude-code")).code).toBe(LOGIN_EXIT.notInstalled);
    await expect(connect("claude-code")).rejects.toMatchObject({ code: "not_installed" });
    expect(readAgentConfig("claude-code")).toMatchObject(setup);
});

test("a failed status check gives the CLI's error on every client without asking for sign-in", async () => {
    tool("opencode", "echo 'cannot read plan' >&2; exit 2");
    const t = await login("opencode");
    const c = await cli("auth", "add", "opencode");
    const h = await cli("host", "login", "opencode");
    expect(t.changed).toEqual([]);
    expect(c.code).toBe(1);
    expect(readAgentConfig("opencode")).toBeUndefined();
    await expect(connect("opencode")).rejects.toMatchObject({ code: "cli_failed", message: expect.stringContaining("cannot read plan") });
    expect(h.code).toBe(LOGIN_EXIT.problem);
    for (const { text } of [t, c, h]) {
        expect(text).toContain("cannot read plan");
        expect(text).not.toContain("not signed in");
    }
    expect(readAgentConfig("opencode")).toBeUndefined();
});

test("a working free CLI can be enabled, but host login still requires a sign-in", async () => {
    tool("opencode", "echo '0 credentials'");
    expect((await cli("host", "login", "opencode")).code).toBe(LOGIN_EXIT.notSignedIn);
    expect(readAgentConfig("opencode")).toBeUndefined();
    expect((await cli("auth", "add", "opencode")).code).toBe(0);
    expect(readAgentConfig("opencode")).toBeDefined();
    expect((await login("opencode")).changed).toEqual(["opencode"]);
    expect(await connect("opencode")).toMatchObject({ description: expect.stringContaining("free models") });
});

test("a real sign-out still directs the user to the CLI, and cancelling a good check writes nothing", async () => {
    for (const reply of ['{"loggedIn":false}', "Not logged in"]) {
        tool("claude", `echo '${reply}'; exit 1`);
        expect((await login("claude-code")).text).toContain("claude auth login");
        expect((await cli("auth", "add", "claude-code")).text).toContain("claude auth login");
        await expect(connect("claude-code")).rejects.toMatchObject({ code: "not_signed_in" });
    }
    tool("claude", `echo '{"loggedIn":true}'`);
    expect((await login("claude-code", true)).changed).toEqual([]);
    expect(readAgentConfig("claude-code")).toBeUndefined();
});

test("billing warnings and the existing setup survive enabling the CLI", async () => {
    tool("claude", `echo '{"loggedIn":true,"authMethod":"api_key"}'`);
    const config = { models: ["example"], args: ["--other"] };
    writeProvidersFile({ agents: { "claude-code": config } });
    const t = await login("claude-code");
    expect(t.changed).toEqual(["claude-code"]);
    const c = await cli("auth", "add", "claude-code");
    expect(c.code).toBe(0);
    for (const { text } of [t, c]) expect(text).toContain("billed to that key");
    expect(await connect("claude-code")).toMatchObject({ warning: expect.stringContaining("billed to that key") });
    expect(readAgentConfig("claude-code")).toMatchObject(config);
});

test("a delayed check cannot recreate a named instance that was removed", async () => {
    const id = "claude-code@office";
    const ready = join(cwd, "checking"), finish = join(cwd, "release");
    tool("claude", `echo checking >"${ready}"
i=0; while [ ! -f "${finish}" ] && [ "$i" -lt 300 ]; do /bin/sleep 0.02; i=$((i+1)); done
echo '{"loggedIn":true}'`);
    writeProvidersFile({ agents: { [id]: { name: "Office" } } });
    const check = connect(id);
    try {
        const end = Date.now() + 3000;
        while (!existsSync(ready) && Date.now() < end) await Bun.sleep(10);
        expect(existsSync(ready)).toBe(true);
        writeProvidersFile({});
    } finally {
        writeFileSync(finish, "");
    }
    const result = await check.then(() => "enabled", (e) => e.message);
    expect(readAgentConfig(id)).toBeUndefined();
    expect(result).toMatch(/no longer|removed/);
});
