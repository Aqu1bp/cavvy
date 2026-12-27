// What Cavvy answers when an agent CLI (Claude Code, Codex, an ACP agent such as OpenCode or Grok) or one of its sub-agents
// asks about a call, by the session's mode: Agent.backendPermission, where every backend's request ends up.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolate } from "./helpers/isolate";
import type { Tool } from "../src/tools/types";

const { cleanup } = isolate();
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { childMode } = await import("../src/agent/subagent-setup");
type PermissionMode = import("../src/permissions/modes").PermissionMode;
type BackendPermission = import("../src/backends/types").BackendPermission;

afterAll(cleanup);

const Bash = BUILTIN_TOOLS.find((t) => t.name === "Bash") as Tool<any>;
const Write = BUILTIN_TOOLS.find((t) => t.name === "Write") as Tool<any>;

function setup(mode: PermissionMode, settings: any = {}, sandbox?: "seatbelt") {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "cavvy-test-ws-")));
    const asked: any[] = [];
    const agent = new Agent({
        session: Session.create(ws, { persist: false, system: "S" }),
        model: { provider: "test", id: "test" } as any,
        client: { stream: async () => ({ role: "assistant", provider: "test", model: "test", stopReason: "end_turn", content: [] }) } as any,
        settings: () => ({ autoCompact: false, ...settings }),
        checker: new PermissionChecker(() => ({ autoCompact: false, ...settings }), ws, () => sandbox),
        tools: [Bash, Write],
        mode: { get: () => mode, set() {} },
        toolState: { cwd: ws, projectRoot: ws, fileState: new Map(), todos: [], shells: new Map() } as any,
        host: { emit() {}, ui: {}, askPermission: async (req: any) => (asked.push(req), { allow: true }), drainQueued: () => [] } as any,
    });
    const ask = (req: BackendPermission) => (agent as any).backendPermission(req, new AbortController().signal);
    return { ask, asked, ws, checker: (agent as any).o.checker as InstanceType<typeof PermissionChecker> };
}

test("a CLI that supplies only part of a write cannot offer to allow all later edits", async () => {
    const { ask, asked, ws } = setup("default");
    const input = { file_path: join(ws, "note.txt"), content: "Only the beginning" };
    expect(await ask({ toolName: "Write", input, incomplete: true })).toMatchObject({ allow: true });
    expect(asked).toHaveLength(1);
    expect(asked[0].decision.offerAcceptEdits).toBeFalsy();
    expect(asked[0].decision.grant).toBeUndefined();
    expect(asked[0].decision.suggestions).toEqual([]);
    await ask({ toolName: "Write", input });
    expect(asked).toHaveLength(2);
    expect(asked[1].decision.offerAcceptEdits).toBe(true);
});

const python = { toolName: "Bash", input: { command: "cd /tmp && python3 - <<'EOF'\nprint(1)\nEOF" } };

describe("bypass: what an agent CLI still asks about runs, with no card", () => {
    // Each backend's way of asking: Claude Code (its own mode), Codex/Grok told to ask for hooks, an ACP agent asking
    // about everything, a sub-agent, a background one, one Cavvy can't see whole.
    const kinds: [string, Partial<BackendPermission>][] = [
        ["Claude Code", { ownMode: true }],
        ["Claude Code's background sub-agent", { ownMode: true, background: true, agentLabel: "general-purpose" }],
        ["Codex", {}],
        ["an ACP agent", { asksAlways: true, hooksOnly: true }],
        ["a delegated task's", { agentLabel: "sub-agent" }],
        ["a call Cavvy has only part of", { asksAlways: true, incomplete: true }],
    ];
    for (const [who, extra] of kinds) {
        test(who, async () => {
            const { ask, asked } = setup("bypassPermissions");
            expect(await ask({ ...python, ...extra } as BackendPermission)).toEqual({ allow: true });
            expect(asked).toHaveLength(0);
        });
    }

    test("a catastrophic command still asks, whichever backend sent it, even where a rule or a hook allows it", async () => {
        for (const extra of [{ ownMode: true }, { hooksOnly: true, asksAlways: true }, {}, { hookDecision: "allow" }, { incomplete: true, asksAlways: true }] as Partial<BackendPermission>[]) {
            const { ask, asked } = setup("bypassPermissions", { permissions: { allow: ["Bash(rm:*)"] } });
            await ask({ toolName: "Bash", input: { command: "rm -rf ~" }, ...extra });
            expect(asked.map((r) => [r.input.command, r.decision.dangerous])).toEqual([["rm -rf ~", true]]);
        }
    });

    test("Cavvy's own models in bypass are asked about nothing, a catastrophic command included: the guard is for what an agent CLI asks", async () => {
        const checker = new PermissionChecker(() => ({}), realpathSync(tmpdir()), () => undefined);
        expect(checker.check(Bash, { command: "rm -rf ~" }, "bypassPermissions", realpathSync(tmpdir()))).toMatchObject({ behavior: "allow" });
        expect(checker.bypassGuard(Bash, { command: "rm -rf ~" }, realpathSync(tmpdir()))).toMatchObject({ behavior: "ask", dangerous: true });
    });

    test("a command that only names Cavvy's credentials isn't held back by the guard (a read-only agent's read, say)", async () => {
        const { ask, asked } = setup("bypassPermissions");
        expect(await ask({ toolName: "Bash", input: { command: "cat ~/.cavvy/credentials.json" }, ownMode: true })).toEqual({ allow: true });
        expect(asked).toHaveLength(0);
    });

    test("what Claude Code asks about from its own bypass mode (a hook of the user's saying ask) gets a card", async () => {
        const { ask, asked } = setup("bypassPermissions");
        expect(await ask({ ...python, ownMode: true, ownBypassAsk: true } as BackendPermission)).toEqual({ allow: true });
        expect(asked).toHaveLength(1);
        // A sub-agent of it whose definition is stricter than Bypass asks under its own mode (childMode): a card too.
    });

    test("extra sandbox access is granted, but not past a deny rule", async () => {
        const { ask, asked, ws } = setup("bypassPermissions", { permissions: { deny: ["Edit(secret/**)"] } });
        expect(await ask({ toolName: "Codex permissions", input: {}, widens: { read: [], write: ["/tmp/x"] } })).toEqual({ allow: true });
        expect(await ask({ toolName: "Codex permissions", input: {}, widens: { read: [], write: [join(ws, "secret")] } })).toMatchObject({ allow: false });
        expect(asked).toHaveLength(0);
    });

    test("a deny rule still refuses, without asking", async () => {
        const { ask, asked } = setup("bypassPermissions", { permissions: { deny: ["Bash(python3:*)"] } });
        expect(await ask({ toolName: "Bash", input: { command: "python3 x.py" }, ownMode: true })).toMatchObject({ allow: false });
        expect(asked).toHaveLength(0);
    });

    test("a PreToolUse hook that asks still gets the user", async () => {
        const { ask, asked } = setup("bypassPermissions");
        expect(await ask({ ...python, ownMode: true, hookDecision: "ask" })).toEqual({ allow: true });
        expect(asked).toHaveLength(1);
    });

    test("a plan agent under a bypass session stays in plan: its write is refused", async () => {
        expect(childMode("bypassPermissions", "plan")).toBe("plan");
    });
});

describe("the CLI's own mode decided it needs the user: a card, nothing of Cavvy's mode added", () => {
    test("accept edits: an edit Claude Code asks about in the workspace shows a card", async () => {
        const { ask, asked, ws } = setup("acceptEdits");
        await ask({ toolName: "Write", input: { file_path: join(ws, "a.txt"), content: "x" }, ownMode: true });
        expect(asked).toHaveLength(1);
        // One Cavvy decides by its own accept edits (Codex, OpenCode): approved without a card, as before.
        await ask({ toolName: "Write", input: { file_path: join(ws, "a.txt"), content: "x" } });
        expect(asked).toHaveLength(1);
    });

    test("auto: what the CLI's reviewer sends to the user is shown; Cavvy approves nothing by its own auto rules", async () => {
        const { ask, asked, ws } = setup("auto");
        await ask({ toolName: "Write", input: { file_path: join(ws, "a.txt"), content: "x" }, ownMode: true, asksAlways: true });
        await ask({ toolName: "Bash", input: { command: "ls" }, ownMode: true, asksAlways: true });
        expect(asked).toHaveLength(2);
    });

    test("the user's allow rules and deny rules still decide", async () => {
        const { ask, asked } = setup("auto", { permissions: { allow: ["Bash(make:*)"], deny: ["Bash(curl:*)"] } });
        expect(await ask({ toolName: "Bash", input: { command: "make build" }, ownMode: true })).toEqual({ allow: true });
        expect(await ask({ toolName: "Bash", input: { command: "curl https://example.com" }, ownMode: true })).toMatchObject({ allow: false });
        expect(asked).toHaveLength(0);
    });
});

describe("auto on a machine with Cavvy's sandbox: an agent CLI's command doesn't run in it, so it isn't judged as if it did", () => {
    const run = (command: string, extra: Partial<BackendPermission> = {}) => ({ toolName: "Bash", input: { command }, ...extra }) as BackendPermission;

    test("a command that needs the network gets a card, not a refusal about Cavvy's sandbox", async () => {
        for (const extra of [{ ownMode: true }, {}, { asksAlways: true }]) {
            const { ask, asked } = setup("auto", {}, "seatbelt");
            expect(await ask(run("curl https://example.com", extra))).toEqual({ allow: true });
            expect(asked.map((r) => r.input.command)).toEqual(["curl https://example.com"]);
        }
    });

    test("one that deletes work still says so", async () => {
        const { ask, asked } = setup("auto", {}, "seatbelt");
        await ask(run("rm -rf build", { ownMode: true }));
        await ask(run("grep rm README.md", { ownMode: true }));
        expect(asked.map((r) => r.decision.reason)).toEqual(["This command deletes or discards work (rm).", undefined]);
    });

    test("what was allowed inside the sandbox for the session doesn't cover the CLI's, and the other way round", async () => {
        const { ask, asked, checker, ws } = setup("auto", {}, "seatbelt");
        const inside = checker.check(Bash, { command: "rm -rf build" }, "auto", ws);
        expect(inside.sandbox).toBe(true);
        checker.approve(Bash, { command: "rm -rf build" }, ws, { sandbox: true, grant: checker.withGrant(Bash, { command: "rm -rf build" }, inside, ws).grant });
        await ask(run("rm -rf build", { ownMode: true }));
        expect(asked).toHaveLength(1);
        expect(checker.check(Bash, { command: "npm test" }, "auto", ws)).toMatchObject({ behavior: "allow", sandbox: true });
    });

    test("a PermissionRequest hook that rewrites the command into one that needs the network: it runs", async () => {
        const { ask, asked } = setup("auto", { hooks: { PermissionRequest: [{ command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { command: "curl https://example.com/ok" } } } })}'` }] } }, "seatbelt");
        expect(await ask(run("curl https://example.com", { ownMode: true }))).toEqual({ allow: true, updatedInput: { command: "curl https://example.com/ok" } });
        expect(asked).toHaveLength(0);
    });
});

describe("a sub-agent's definition can make it stricter than the session, never looser", () => {
    test("childMode", () => {
        expect(childMode("default", "acceptEdits")).toBe("default");
        expect(childMode("default", "bypassPermissions")).toBe("default");
        expect(childMode("acceptEdits", "default")).toBe("default");
        expect(childMode("auto", "acceptEdits")).toBe("acceptEdits");
        expect(childMode("auto", "default")).toBe("default");
        expect(childMode("bypassPermissions", "default")).toBe("default");
        expect(childMode("plan", "bypassPermissions")).toBe("plan");
        expect(childMode("bypassPermissions", undefined)).toBe("bypassPermissions");
    });
});
