// An explicit !command belongs to the session. The next prompt includes what ran and its result.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const mock = startMockLlm({ delayMs: 0 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));
const { Engine } = await import("../src/server/engine");
const { registerSecret, unregisterSecret } = await import("../src/util/redact");
const sample = "shell-test-sample-0987654321";

afterAll(() => {
    mock.stop();
    iso.cleanup();
});

test("a session runs the actual !command, while the transcript and next request hide a registered value", async () => {
    const engine = new Engine({ listModels: async () => [] });
    const cwd = realpathSync(tempDir("user-cmd-"));
    const sub = join(cwd, "new folder");
    mkdirSync(sub);
    registerSecret(sample, "sample");
    try {
        const rt = await engine.createSession(cwd, {});
        await rt.ready;
        const before = mock.requests.length;
        const command = `cd 'new folder' && printf %s '${sample}' > saved && cat saved && false`;
        await rt.send("!" + command);
        const idle = async () => {
            const until = Date.now() + 10_000;
            while (rt.busy && Date.now() < until) await Bun.sleep(10);
            expect(rt.busy).toBe(false);
        };
        await idle();
        expect(readFileSync(join(sub, "saved"), "utf8")).toBe(sample);
        expect(rt.toolState.cwd).toBe(sub);
        const turn = rt.snapshot().turns.at(-1)!;
        expect(turn.blocks[0]).toMatchObject({ t: "shell", running: false, output: "[REDACTED sample]", exitCode: 1 });
        await rt.send("What did the command print?");
        await idle();
        const body = mock.requests.slice(before).find((r) => r.kind === "turn")!.body;
        expect(body.match(/<bash-input>/g)).toHaveLength(1);
        expect(body).toContain("<bash-stdout>[REDACTED sample]</bash-stdout>");
        expect(body).toContain("<bash-exit-code>1</bash-exit-code>");
        expect(body).not.toContain(sample);
        expect(JSON.stringify(turn)).not.toContain(sample);
        expect(turn.prompt?.text).toBe("!" + command.replace(sample, "[REDACTED sample]"));
    } finally {
        unregisterSecret(sample);
        await engine.stop();
    }
}, 20_000);

const { userShell } = await import("../src/tools/user-shell");
const { SESSION_VAR } = await import("../src/util/session-processes");

function runner() {
    const cwd = realpathSync(tempDir("own-command-"));
    const changes: string[] = [], notes: string[] = [], stream: string[] = [];
    const agent = {
        async cwdChanged(from: string) { changes.push(from); },
        addReminder(text: string) { notes.push(text); },
    };
    const abort = new AbortController();
    const state = { cwd };
    const run = (cmd: string) => userShell(cmd).run({
        state, sessionId: "shell-session", agent: () => agent, signal: abort.signal,
        env: { SHELL_FIXTURE: "kept", [SESSION_VAR]: "other", BAD_ENV_EXAMPLE: sample },
        onOutput: (s) => stream.push(s),
    });
    return { cwd, state, changes, notes, stream, abort, run };
}

test("the shell inherits filtered settings, records a cd once and uses the new folder in the next command", async () => {
    const r = runner();
    registerSecret(sample, "sample");
    try {
        const sub = join(r.cwd, "sub");
        mkdirSync(sub);
        expect(await r.run('cd sub && printf "%s:%s:%s\\n" "$SHELL_FIXTURE" "$CAVVY_SESSION" "$BAD_ENV_EXAMPLE"')).toMatchObject({ exitCode: 0, output: "kept:shell-session:" });
        expect(r.state.cwd).toBe(sub);
        expect(r.stream.join("")).toContain("kept:shell-session:");
        expect((await r.run("pwd -P")).output).toBe(sub);
        expect((await r.run("true")).output).toBe("");
        expect(r.changes).toEqual([r.cwd]);
        expect(r.notes).toHaveLength(3);
        expect(r.notes[2]).toEndWith("<bash-input>true</bash-input>\n<bash-stdout></bash-stdout>");
        expect(r.notes.join("")).not.toContain("<bash-exit-code>");
    } finally { unregisterSecret(sample); }
});

test("live lines and the reminder redact across chunks, before limiting the model's copy", async () => {
    const r = runner();
    registerSecret(sample, "sample");
    try {
        const cmd = `printf '${sample.slice(0, 13)}'; printf '${sample.slice(13)}\\n'`;
        expect((await r.run(cmd)).output).toBe("[REDACTED sample]");
        expect(r.stream.join("")).toBe("[REDACTED sample]\n");
        expect(r.notes[0]).toContain("<bash-stdout>[REDACTED sample]</bash-stdout>");
        const text = "p".repeat(19_998) + sample + "trailing";
        writeFileSync(join(r.cwd, "long"), text);
        const result = await r.run("cat long");
        expect(result.output).toEndWith("[REDACTED sample]trailing");
        expect(r.notes[1]).toEndWith("<bash-stdout>" + result.output.slice(0, 20_000) + "</bash-stdout>");
        expect(r.notes.join("")).not.toContain(sample);
    } finally { unregisterSecret(sample); }
});

test("interrupting an explicit command preserves its partial result for the next prompt", async () => {
    const r = runner();
    const done = r.run("printf 'ready\\n'; sleep 30");
    try {
        const end = Date.now() + 5_000;
        while (!r.stream.length && Date.now() < end) await Bun.sleep(10);
        expect(r.stream.join("")).toContain("ready");
    } finally {
        r.abort.abort();
    }
    expect(await done).toMatchObject({ aborted: true, timedOut: false, output: "ready" });
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain("<bash-stdout>ready</bash-stdout>");
}, 10_000);
