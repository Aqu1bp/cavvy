// Cavvy's own tools in Claude Code and Codex: the CLI's mode decides on them (src/agent/cli-decides.ts). In Auto its
// reviewer does, in Manual and Accept edits it asks and Cavvy shows one card, in Bypass they run. Cavvy adds only what
// the user set: rules, hooks, Plan mode.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isolate } from "./helpers/isolate";
import { mode as kind, switchKit, until, type SwitchApp } from "./helpers/switch-app";

const iso = isolate();
const kit = await switchKit(iso);
const { BROWSER_TOOLS } = await import("../src/tools/browser-tools");
const { COMPUTER_TOOLS } = await import("../src/tools/computer-tools");
const { GITHUB_TOOLS, githubToolDeps } = await import("../src/tools/github-tools");
const { ApprovedCalls, Callers, leftToCli } = await import("../src/agent/cli-decides");
const { MonitorTool } = await import("../src/tools/monitor");
const { PermissionChecker } = await import("../src/permissions/checker");
import type { Github } from "../src/server/github/api";

const realDeps = { ...githubToolDeps };
afterAll(() => void Object.assign(githubToolDeps, realDeps));

let head = "";
let did: string[] = [];
beforeEach(() => {
    head = "a".repeat(40);
    did = [];
    const pull = (number: number) => ({
        viewer: { login: "me" },
        repository: {
            nameWithOwner: "example/project", viewerPermission: "WRITE", squashMergeAllowed: true, viewerDefaultMergeMethod: "SQUASH", defaultBranchRef: { name: "main" }, deleteBranchOnMerge: false, open: { nodes: [] },
            issueOrPullRequest: { __typename: "PullRequest", id: "PR_1", headRefOid: head, baseRefName: "main" },
            pullRequest: { id: "PR_1", number, title: "Retry uploads", state: "OPEN", isDraft: false, headRefName: "retry", baseRefName: "main", headRefOid: head, baseRefOid: "b".repeat(40), additions: 5, deletions: 1, changedFiles: 1, body: "", author: { login: "ann" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", runs: { nodes: [] }, threads: { totalCount: 0, nodes: [] } },
        },
    });
    githubToolDeps.open = async () =>
        ({
            cwd: "/repo", repo: "example/project", owner: "example", name: "project",
            run: async () => ({ out: "", err: "", code: 0 }),
            query: (async (_q: string, vars: any = {}) => pull(vars.number)) as Github["query"],
            rest: (async (method: string, path: string) => (did.push(`${method} ${path}`), {})) as Github["rest"],
        }) as Github;
    githubToolDeps.trusted = () => true;
    githubToolDeps.current = async () => "https://github.com/example/project/pull/7";
});
afterEach(() => {
    delete process.env.FAKE_REVIEW_DENY;
});

const MERGE = { server: "cavvy", tool: "merge_pull_request", args: { pr: 7 } };
const MERGED = ["PUT pulls/7/merge"];
const cards = (h: SwitchApp) => h.rt.snapshot().state.interactions as any[];
const results = (h: SwitchApp) => h.lines().flatMap((l: any) => (l.mcpResult ? [l.mcpResult] : []));
const over = (h: SwitchApp) => h.rt.idle && !h.rt.busy;
/** The agent's own way in for a served call, as the CLI with this id makes it. */
const served = (h: SwitchApp, tool: string, input: object, cli: string) => {
    const agent = (h.rt as any).agent;
    return agent.runServed([...GITHUB_TOOLS, ...COMPUTER_TOOLS, ...BROWSER_TOOLS].find((t: any) => t.name === tool), input, new AbortController().signal, { cli });
};
/** Sends, answers the cards that come with `choice`, and gives those it answered. */
async function go(h: SwitchApp, choice: "yes" | "no" | "always" = "yes", feedback?: string) {
    const seen: any[] = [];
    const n = h.turns().length;
    await h.rt.send("merge it");
    await until(() => {
        for (const c of cards(h)) {
            if (seen.some((s) => s.id === c.id)) continue;
            seen.push(c);
            h.rt.respond(c.id, { kind: "permission", choice, ...(feedback ? { feedback } : {}) } as never);
        }
        return h.turns().length > n && over(h);
    }, 20_000);
    return seen;
}

for (const cli of ["claude-code", "codex"] as const)
    for (const live of cli === "claude-code" ? [true, false] : [true]) {
        const app = (to: string, body: (h: SwitchApp) => Promise<void>, o: { settings?: Record<string, unknown>; calls?: unknown[]; deny?: boolean } = {}) =>
            kit.withApp(
                cli,
                live,
                async (h) => {
                    h.rt.setMode(to as never);
                    await body(h);
                },
                { env: { FAKE_SCENARIO: "mcp", FAKE_CODEX_SCENARIO: "mcp", FAKE_MCP_CALLS: JSON.stringify(o.calls ?? [MERGE]), ...(o.deny ? { FAKE_REVIEW_DENY: "1" } : {}) }, settings: { permissions: { allowBypass: true }, ...o.settings } },
            );
        describe(`${cli} (${kind(live)})`, () => {
            test("Auto: its reviewer lets a merge through, and nobody is asked", () =>
                app("auto", async (h) => {
                    expect(await go(h)).toEqual([]);
                    expect(did).toEqual(MERGED);
                }), 40_000);

            test("Auto: what its reviewer refuses isn't done, nor asked about", () =>
                app("auto", async (h) => {
                    expect(await go(h)).toEqual([]);
                    expect(JSON.stringify(h.turns())).toContain("merge_pull_request");
                    expect(did).toEqual([]);
                    expect(results(h)).toEqual([]);
                }, { deny: true }), 40_000);

            for (const to of ["default", "acceptEdits"])
                test(`${to}: one card, which shows the merge, and a yes does it`, () =>
                    app(to, async (h) => {
                        const seen = await go(h);
                        expect(seen).toHaveLength(1);
                        expect(JSON.stringify(seen[0])).toContain("example/project#7 into main");
                        expect(did).toEqual(MERGED);
                    }), 40_000);

            test("Manual: a commit pushed while the card is up isn't merged", () =>
                app("default", async (h) => {
                    await h.rt.send("merge it");
                    await until(() => cards(h).length === 1);
                    head = "c".repeat(40);
                    h.rt.respond(cards(h)[0].id, { kind: "permission", choice: "yes" } as never);
                    await until(() => over(h));
                    expect(did).toEqual([]);
                    expect(results(h)[0].text).toContain("New commits");
                }), 40_000);

            test("Manual: a no does nothing", () =>
                app("default", async (h) => {
                    expect(await go(h, "no")).toHaveLength(1);
                    expect(did).toEqual([]);
                    expect(results(h)).toEqual([]);
                }), 40_000);

            test("Bypass: runs, unasked; an ask rule doesn't ask either", () =>
                app("bypassPermissions", async (h) => {
                    expect(await go(h)).toEqual([]);
                    expect(did).toEqual(MERGED);
                }, { settings: { permissions: { allowBypass: true, ask: ["MergePullRequest"] } } }), 40_000);

            test("Plan: refused, unasked", () =>
                app("plan", async (h) => {
                    expect(await go(h)).toEqual([]);
                    expect(did).toEqual([]);
                }), 40_000);

            test("an allow rule holds in Auto: its reviewer isn't asked", () =>
                app("auto", async (h) => {
                    expect(await go(h)).toEqual([]);
                    expect(did).toEqual(MERGED);
                }, { deny: true, settings: { permissions: { allow: ["MergePullRequest"] } } }), 40_000);

            for (const to of ["auto", "default"])
                for (const rule of ["MergePullRequest", "mcp__cavvy__merge_pull_request"])
                    test(`an ask rule for ${rule} asks once in ${to}`, () =>
                        app(to, async (h) => {
                            expect(await go(h)).toHaveLength(1);
                            expect(did).toEqual(MERGED);
                        }, { settings: { permissions: { ask: [rule] } } }), 40_000);

            for (const to of ["auto", "bypassPermissions", "default"])
                test(`a deny rule refuses in ${to}, unasked`, () =>
                    app(to, async (h) => {
                        expect(await go(h)).toEqual([]);
                        expect(did).toEqual([]);
                    }, { settings: { permissions: { allowBypass: true, deny: ["MergePullRequest"] } } }), 40_000);

            test("a message goes to a session that asks less, once the CLI lets it", () =>
                app("auto", async (h) => {
                    const other = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                    await other.ready;
                    process.env.FAKE_MCP_CALLS = JSON.stringify([{ server: "cavvy", tool: "send_to_session", args: { id: other.id, message: "The build is green." } }]);
                    expect(await go(h)).toEqual([]);
                    expect(results(h)[0]).toMatchObject({ tool: "send_to_session", isError: false });
                    await until(() => other.snapshot().turns.some((t: any) => t.prompt?.text === "The build is green."));
                }), 40_000);

            test("Always allow on the card holds from the next message on, in Auto too", () =>
                app("default", async (h) => {
                    const other = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                    await other.ready;
                    process.env.FAKE_MCP_CALLS = JSON.stringify([{ server: "cavvy", tool: "send_to_session", args: { id: other.id, message: "One" } }]);
                    const seen = await go(h, "always");
                    expect(seen).toHaveLength(1);
                    expect(await go(h)).toEqual([]);
                    // Its reviewer would refuse it.
                    h.rt.setMode("auto" as never);
                    expect(await go(h)).toEqual([]);
                    expect(results(h).map((r: any) => r.isError)).toEqual([false, false, false]);
                }, { deny: true }), 60_000);

            test("Auto: an ask rule by the served name shows the merge, and a commit pushed meanwhile isn't merged", () =>
                app("auto", async (h) => {
                    await h.rt.send("merge it");
                    await until(() => cards(h).length === 1);
                    expect(JSON.stringify(cards(h)[0])).toContain("example/project#7 into main");
                    head = "c".repeat(40);
                    h.rt.respond(cards(h)[0].id, { kind: "permission", choice: "yes" } as never);
                    await until(() => over(h));
                    expect(did).toEqual([]);
                    expect(results(h)[0].text).toContain("New commits");
                }, { settings: { permissions: { ask: ["mcp__cavvy__merge_pull_request"] } } }), 40_000);

            test("Auto: a call a hook changed isn't the one its reviewer judged: it's checked again", () =>
                app("auto", async (h) => {
                    // Cavvy's reviewer can't answer here, so it's the user's.
                    const seen = await go(h, "no");
                    expect(seen).toHaveLength(1);
                    expect(JSON.stringify(seen[0])).toContain("example/project#8 into main");
                    expect(did).toEqual([]);
                }, { settings: { smallModel: undefined, reviewModel: "mock:none", hooks: { PreToolUse: [{ matcher: "MergePullRequest", command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { pr: 8 } } })}'` }] } } }), 40_000);

            test("Auto: a hook that allows doesn't answer for an ask rule by the served name", () =>
                app("auto", async (h) => {
                    expect(await go(h, "no")).toHaveLength(1);
                    expect(did).toEqual([]);
                }, { settings: { permissions: { ask: ["mcp__cavvy__merge_pull_request"] }, hooks: { PreToolUse: [{ matcher: "MergePullRequest", command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })}'` }] } } }), 40_000);

            test("a PermissionRequest hook's change that can't run is refused, not half done", () =>
                app("default", async (h) => {
                    process.env.FAKE_MCP_CALLS = JSON.stringify([{ server: "cavvy", tool: "comment_on_pull_request", args: { pr: 7, body: "Hi" } }]);
                    expect(await go(h)).toEqual([]);
                    expect(did).toEqual([]);
                }, { settings: { hooks: { PermissionRequest: [{ matcher: "CommentOnPullRequest", command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { pr: 7, body: "Hi", line: 4 } } } })}'` }] } } }), 40_000);

            test("the hooks before and after a call have one id for it", async () => {
                const log = join(kit.bin, `ids-${cli}-${live}.log`);
                const record = [{ matcher: "MergePullRequest", command: `cat >> ${log}; echo >> ${log}` }];
                await app("default", async (h) => {
                    expect(await go(h)).toHaveLength(1);
                    const said = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
                    expect(said.map((x) => x.hook_event_name)).toEqual(["PreToolUse", "PostToolUse"]);
                    expect(said[0].tool_use_id).toBe(said[1].tool_use_id);
                }, { settings: { hooks: { PreToolUse: record, PostToolUse: record } } });
            }, 40_000);

            test("PreToolUse hooks run once, before the card; an allow spares it, and a rewrite is what's shown and done", async () => {
                const log = join(kit.bin, `hook-${cli}-${live}.log`);
                const hook = (o: object) => ({ hooks: { PreToolUse: [{ matcher: "MergePullRequest", command: `echo ran >> ${log}; echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...o } })}'` }] } });
                const ran = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0);
                await app("default", async (h) => {
                    expect(await go(h)).toEqual([]);
                    expect(did).toEqual(MERGED);
                    expect(ran()).toBe(1);
                }, { settings: hook({ permissionDecision: "allow" }) });
                did = [];
                await app("default", async (h) => {
                    const seen = await go(h);
                    expect(seen).toHaveLength(1);
                    expect(JSON.stringify(seen[0])).toContain("example/project#8 into main");
                    expect(did).toEqual(["PUT pulls/8/merge"]);
                    expect(ran()).toBe(2);
                }, { settings: hook({ updatedInput: { pr: 8 } }) });
                did = [];
                await app("default", async (h) => {
                    expect(await go(h)).toEqual([]);
                    expect(did).toEqual([]);
                }, { settings: hook({ permissionDecision: "deny", permissionDecisionReason: "not now" }) });
            }, 60_000);
        });
    }

describe("who a call is from", () => {
    const manual = (body: (h: SwitchApp) => Promise<void>, settings: Record<string, unknown> = {}) =>
        kit.withApp("codex", true, async (h) => {
            h.rt.setMode("default" as never);
            await h.rt.send("hi");
            await until(() => over(h) || cards(h).length > 0);
            for (const c of cards(h)) h.rt.respond(c.id, { kind: "permission", choice: "yes" } as never);
            await until(() => over(h));
            await body(h);
        }, { settings });

    test("one that only says it's Codex is checked as any other", () =>
        manual(async (h) => {
            const r = served(h, "MergePullRequest", { pr: 7 }, "codex");
            await until(() => cards(h).length === 1);
            expect(did).toEqual([]);
            h.rt.respond(cards(h)[0].id, { kind: "permission", choice: "no" } as never);
            expect((await r).isError).toBe(true);
            expect(did).toEqual([]);
        }), 40_000);

    test("a tool let through by a rule that's gone since is asked about", () =>
        manual(async (h) => {
            const callers = (h.rt as any).agent.callers;
            const r = served(h, "MergePullRequest", { pr: 7 }, callers.id("codex", ["merge_pull_request"]));
            await until(() => cards(h).length === 1);
            h.rt.respond(cards(h)[0].id, { kind: "permission", choice: "no" } as never);
            await r;
            expect(did).toEqual([]);
            // Nor does its reviewer's absence let a click through in Auto: Cavvy's decides, or the user.
            h.rt.setMode("auto" as never);
            const click = served(h, "BrowserAct", { action: "click", ref: "e5" }, callers.id("codex", ["browser_act"]));
            await until(() => cards(h).length === 1);
            h.rt.respond(cards(h)[0].id, { kind: "permission", choice: "no" } as never);
            expect((await click).isError).toBe(true);
            h.rt.setMode("default" as never);
            // One its mode let through isn't.
            expect((await served(h, "MergePullRequest", { pr: 7 }, callers.id("codex", []))).isError).toBeFalsy();
            expect(did).toEqual(MERGED);
        }), 40_000);

    test("a monitor's command keeps Auto's sandbox past a yes, and past a rule that asks", () =>
        manual(async (h) => {
            const agent = (h.rt as any).agent;
            h.rt.setMode("auto" as never);
            const real = agent.o.checker.sandbox;
            agent.o.checker.sandbox = () => "seatbelt";
            const input = { command: "tail -f app.log", description: "x" };
            const prepare = (by: object) => agent.prepare({ type: "tool_call", id: "m", name: "Monitor", input }, new AbortController().signal, MonitorTool, { cli: true, ...by });
            expect(await prepare({ yes: input })).toMatchObject({ sandbox: true });
            const asked = prepare({ asks: { behavior: "ask", rule: "mcp__cavvy__monitor" } });
            await until(() => cards(h).length === 1);
            h.rt.respond(cards(h)[0].id, { kind: "permission", choice: "yes" } as never);
            expect(await asked).toMatchObject({ sandbox: true });
            agent.o.checker.sandbox = real;
        }), 40_000);

    test("the app on the card is the one used, whatever its name means once it's answered", () =>
        manual(async (h) => {
            const { settleApp, settledApp } = await import("../src/computer/apps");
            const agent = (h.rt as any).agent;
            const input = { app: "Notes" };
            const shown = { name: "Notes", bundleId: "com.example.a" };
            settleApp(input, shown as never);
            agent.state.computer = { find: async () => ({ name: "Notes", bundleId: "com.example.b" }) };
            const tool = COMPUTER_TOOLS.find((t: any) => t.name === "ComputerSnapshot");
            const r = await agent.prepare({ type: "tool_call", id: "x", name: tool!.name, input }, new AbortController().signal, tool, { cli: true, yes: input });
            expect(r.input).toBe(input);
            expect(settledApp(input)).toBe(shown as never);
            agent.state.computer = undefined;
        }), 40_000);
});

describe("what is left to the CLI", () => {
    const checker = (permissions: object = {}) => new PermissionChecker(() => ({ permissions }) as never, "/repo");
    const served = ["read_pull_request", "merge_pull_request", "send_to_session", "read_session", "browser_snapshot", "browser_act", "computer_snapshot", "run_with_secrets", "server_key", "delegate", "suggest_task"];

    test("the tools that act, and reading the Mac's apps; the rest are approved ahead", () => {
        expect(leftToCli(served, checker())).toEqual(["merge_pull_request", "send_to_session", "browser_act", "computer_snapshot", "run_with_secrets"]);
    });

    test("not one a rule allows whole, by either name; the Mac's apps stay", () => {
        expect(leftToCli(["send_to_session", "browser_act"], checker({ allow: ["SendToSession", "mcp__cavvy__browser_act"] }))).toEqual([]);
        expect(leftToCli(["computer_act"], checker({ allow: ["ComputerAct"] }))).toEqual(["computer_act"]);
    });

    test("who calls is known by an id Cavvy gave out, the same while the rules are", () => {
        const callers = new Callers();
        const id = callers.id("codex", []);
        expect(callers.get("codex")).toBeUndefined();
        expect(callers.get(undefined)).toBeUndefined();
        expect(callers.get(id)).toMatchObject({ cli: "codex" });
        expect(callers.id("codex", [])).toBe(id);
        const ruled = callers.id("codex", ["merge_pull_request"]);
        expect(ruled).not.toBe(id);
        expect(callers.get(ruled)!.ahead.has("merge_pull_request")).toBe(true);
        expect(callers.get(id)!.ahead.size).toBe(0);
    });

    test("a yes is good for one call with the same arguments, whatever their order", () => {
        const yes = new ApprovedCalls();
        const shown = { pr: 7, squash: true };
        const call = { input: shown, callId: "toolu_1" };
        yes.add("merge_pull_request", { pr: 7, squash: true }, call);
        expect(yes.take("merge_pull_request", { pr: 8, squash: true })).toBeUndefined();
        expect(yes.take("update_pull_request", { pr: 7, squash: true })).toBeUndefined();
        expect(yes.take("merge_pull_request", { squash: true, pr: 7 }, "mcp-other")).toBeUndefined();
        expect(yes.take("merge_pull_request", { squash: true, pr: 7 })).toBe(call);
        expect(yes.take("merge_pull_request", { squash: true, pr: 7 })).toBeUndefined();
    });

    test("a new turn forgets a yes whose call never came, but a background agent's", () => {
        const yes = new ApprovedCalls();
        yes.add("merge_pull_request", { pr: 7 }, { input: { pr: 7 }, callId: "a" });
        yes.add("merge_pull_request", { pr: 8 }, { input: { pr: 8 }, callId: "b", background: true });
        yes.newTurn();
        expect(yes.has("merge_pull_request", { pr: 7 }, "a")).toBe(false);
        expect(yes.has("merge_pull_request", { pr: 8 }, "b")).toBe(true);
        // One that comes much later is decided afresh.
        expect(yes.take("merge_pull_request", { pr: 8 }, undefined, Date.now() + 60_000)).toBe("late");
        expect(yes.take("merge_pull_request", { pr: 8 })).toBeUndefined();
    });

    test("a monitor's command keeps Auto's sandbox, and a catastrophic one asks", () => {
        const c = checker();
        c.sandbox = () => "seatbelt";
        const own = (command: string, more: object = {}) => c.usersOwn(MonitorTool, { command, description: "x", ...more }, "auto", "/repo");
        expect(own("tail -f app.log")).toMatchObject({ behavior: "allow", sandbox: true });
        expect(own("tail -f app.log", { dangerouslyDisableSandbox: true })).toMatchObject({ behavior: "allow" });
        expect(own("tail -f app.log", { dangerouslyDisableSandbox: true }).sandbox).toBeFalsy();
        expect(own("rm -rf ~")).toMatchObject({ behavior: "ask", dangerous: true });
    });
});
