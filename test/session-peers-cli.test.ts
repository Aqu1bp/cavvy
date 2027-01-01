// A message from another session to a Claude Code session (src/agent/peers.ts): it joins the running turn when the CLI
// takes it, shown there from whom; when the CLI's turn ends before it reads it, it's taken back and gets a turn of its own.

import { expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import { mode, switchKit, until } from "./helpers/switch-app";

const iso = isolate();
const kit = await switchKit(iso);
const { readSession, sendToSession } = await import("../src/tools/session-tools");

const peerBlocks = (turns: any[]) => turns.flatMap((t, i) => t.blocks.filter((b: any) => b.t === "peer").map((b: any) => ({ turn: i, text: b.text as string })));

for (const live of [true, false]) {
    test(`Claude Code (${mode(live)}): a message sent while it works is shown once, where the CLI read it`, async () => {
        await kit.withApp(
            "claude-code",
            live,
            async (h) => {
                const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                await a.ready;
                const b = h.rt;
                // The fake reads what's steered in while its turn runs (steer-live: a live process; steering: one per turn).
                await b.send("work on it");
                await until(() => b.busy);
                const r = await sendToSession(a.toolState.peers, { id: b.id, message: "Also check the migration." });
                expect(r.text).toContain("It's working");
                await until(() => b.idle && !b.busy && (peerBlocks(h.turns()).length > 0 || h.turns().some((t: any) => t.prompt?.from)), 20_000);
                // The CLI was sent it once, and it's shown once: where the CLI read it (in the turn it joined), or as a turn
                // of its own when that turn ended before it read it (taken back from the first, never shown in both).
                expect(h.prompts().filter((p) => p.includes("Also check the migration.")).length).toBe(1);
                const joined = peerBlocks(h.turns());
                const own = h.turns().flatMap((t: any, i: number) => (t.prompt?.from?.id === a.id ? [{ turn: i, text: t.prompt.text as string }] : []));
                expect([...joined, ...own].map((p) => p.text)).toEqual(["Also check the migration."]);
                if (joined.length) expect(joined[0]!.turn).toBe(0);
                console.log(`${mode(live)}: ${joined.length ? "joined the running turn" : "a turn of its own"}`);
            },
            { env: { FAKE_SCENARIO: live ? "steer-live" : "steering" } },
        );
    }, 40_000);
}

for (const live of [true, false])
    test(`Claude Code (${mode(live)}): what it has said and done so far is read while it works, once, and as counts after`, async () => {
        await kit.withApp(
            "claude-code",
            live,
            async (h) => {
                const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                await a.ready;
                const b = h.rt;
                const read = async () => (await readSession(a.toolState.peers, { id: b.id })).text;
                // "write-hang": it says something, writes a file, then runs a command until it's stopped.
                await b.send("work on it");
                await until(() => h.turns().at(-1)!.blocks.filter((x: any) => x.t === "tool").length === 2);
                // Not in the history yet: it was read as a prompt with nothing after it.
                expect(b.session.messages.filter((m) => m.role === "assistant")).toHaveLength(0);
                const said = "## User\nwork on it\n\n## Assistant\nWorking on it.\n\n[used Write, Bash]";
                expect(await read()).toEndWith(`${said}\n\n[This turn isn't over: it's still working.]`);
                b.interrupt();
                await until(() => b.idle && !b.busy);
                expect(await read()).toContain(said);
                expect(await read()).not.toContain("isn't over");
                expect(await read()).not.toContain("sleep 1000");
            },
            { env: { FAKE_SCENARIO: "write-hang" } },
        );
    }, 40_000);

// The fake says "Working on it." before its plan: a CLI whose plan is what it just wrote says it once.
for (const [what, plan, shown] of [
    ["is read whole while it waits", `1. ${"Check each table. ".repeat(400)}\n2. Ship it`, `Working on it.\n\n1. ${"Check each table. ".repeat(400).trimEnd()} \n2. Ship it\n\n[used ExitPlanMode]`],
    ["that is also its reply is read once", "Working on it.", "## User\nplan it\n\n## Assistant\nWorking on it.\n\n[used ExitPlanMode]"],
] as const)
    test(`Claude Code: a plan waiting for the user's yes ${what}`, async () => {
        await kit.withApp(
            "claude-code",
            true,
            async (h) => {
                const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                await a.ready;
                h.rt.setMode("plan");
                await h.rt.send("plan it");
                await until(() => h.rt.status === "waiting");
                expect((await readSession(a.toolState.peers, { id: h.rt.id })).text).toEndWith(`${shown}\n\n[This turn isn't over: it's waiting for the user to approve its plan.]`);
                h.rt.interrupt();
                await until(() => h.rt.idle && !h.rt.busy);
            },
            { env: { FAKE_SCENARIO: "plan", FAKE_PLAN: plan } },
        );
    }, 40_000);

for (const [scenario, asks] of [
    ["bash", "to allow Bash(npm test)"],
    ["ask", "to answer “Which color?”"],
] as const)
    test(`Claude Code: a session waiting for the user says what for: ${asks}`, async () => {
        await kit.withApp(
            "claude-code",
            true,
            async (h) => {
                const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                await a.ready;
                h.rt.setMode("default");
                await h.rt.send("go on");
                await until(() => h.rt.status === "waiting");
                expect((await readSession(a.toolState.peers, { id: h.rt.id })).text).toEndWith(`\n\n[This turn isn't over: it's waiting for the user ${asks}.]`);
                h.rt.interrupt();
                await until(() => h.rt.idle && !h.rt.busy);
            },
            { env: { FAKE_SCENARIO: scenario } },
        );
    }, 40_000);

test("Codex: an MCP server's sign-in link, asked of the user alone, isn't read by another session", async () => {
    await kit.withApp(
        "codex",
        true,
        async (h) => {
            const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
            await a.ready;
            await h.rt.send("go on");
            await until(() => h.rt.status === "waiting");
            expect(JSON.stringify(h.rt.asks)).toContain("probe.example/login");
            const { text } = await readSession(a.toolState.peers, { id: h.rt.id });
            expect(text).toEndWith("[This turn isn't over: it's waiting for the user to answer a question.]");
            expect(text).not.toContain("probe.example");
            h.rt.interrupt();
            await until(() => h.rt.idle && !h.rt.busy);
        },
        { env: { FAKE_CODEX_SCENARIO: "elicit", FAKE_ELICIT: "url" } },
    );
}, 40_000);

test("a call waiting for a yes is read without its title, which can hold a secret cut short", async () => {
    // Its prompt's first 60 characters, the title, end inside the token.
    const prompt = `Check that the deploy works with ghp${"_"}${"a1B2c3D4e5F6".repeat(3)}`;
    await kit.withApp(
        "claude-code",
        true,
        async (h) => {
            const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
            await a.ready;
            h.rt.setMode("default");
            process.env.FAKE_MCP_CALLS = JSON.stringify([{ server: "cavvy", tool: "start_session", args: { prompt } }]);
            await h.rt.send("call the tool");
            await until(() => h.rt.status === "waiting");
            const { text } = await readSession(a.toolState.peers, { id: h.rt.id });
            expect(text).toMatch(/waiting for the user to allow \w*[Ss]tart_?[Ss]ession\.\]$/);
            expect(text).not.toContain("ghp_");
            h.rt.interrupt();
            await until(() => h.rt.idle && !h.rt.busy);
        },
        { env: { FAKE_SCENARIO: "mcp" } },
    );
}, 40_000);

test("a long plan revised in its middle is read while it waits, though its start and end were answered before", async () => {
    await kit.withApp(
        "claude-code",
        true,
        async (h) => {
            const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
            await a.ready;
            h.rt.setMode("plan");
            await h.rt.send("plan it");
            await until(() => h.rt.status === "waiting");
            const index = h.turns().at(-1).pos.index;
            const { askedPlan } = await import("../src/agent/asked");
            h.rt.session.messages.splice(index + 1, 0, askedPlan({ provider: "claude-code", name: "Claude Code" }, plan("east"), { approved: false, feedback: "the other way" }));
            const { text } = await readSession(a.toolState.peers, { id: h.rt.id });
            expect(text).toContain("the other way");
            expect(text).toContain("Go west.");
            h.rt.interrupt();
            await until(() => h.rt.idle && !h.rt.busy);
        },
        { env: { FAKE_SCENARIO: "plan", FAKE_PLAN: plan("west") } },
    );
    function plan(way: string) {
        return `${"Start here. ".repeat(800)}Go ${way}. ${"Then finish. ".repeat(1100)}`;
    }
}, 40_000);

test("Codex: a plan it has written is read before its card is up, and once with the user's answer after", async () => {
    await kit.withApp(
        "codex",
        true,
        async (h) => {
            const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
            await a.ready;
            h.rt.setMode("plan");
            await h.rt.send("plan it");
            await until(() => h.turns().at(-1)?.blocks.some((b: any) => b.name === "ExitPlanMode" && b.status === "running"));
            expect(h.rt.status).not.toBe("waiting");
            const read = async () => (await readSession(a.toolState.peers, { id: h.rt.id })).text;
            expect(await read()).toContain("1. Write hello.txt\n\n[used ExitPlanMode]");
            await until(() => h.rt.status === "waiting");
            const plans = (text: string) => text.split("1. Write hello.txt").length - 1;
            expect(plans(await read())).toBe(1);
            // Approved, and carried out in the same turn: read once, with the answer.
            h.rt.respond(h.rt.snapshot().state.interactions[0]!.id, { kind: "plan", approved: true });
            await until(() => h.turns().at(-1)!.blocks.some((b: any) => b.t === "text" && b.text.includes("Built it.")));
            const after = await read();
            expect(after).toContain("1. Write hello.txt\n\nThe user approved this plan.");
            expect(plans(after)).toBe(1);
            expect(after).toEndWith("Built it.\n\n[This turn isn't over: it's still working.]");
            h.rt.interrupt();
            await until(() => h.rt.idle && !h.rt.busy);
        },
        { env: { FAKE_CODEX_SCENARIO: "plan", FAKE_PLAN_AFTER_MS: "2000" } },
    );
}, 40_000);

test("Codex: a message steered while it works, even refused, reaches it once and is shown once", async () => {
    await kit.withApp(
        "codex",
        true,
        async (h) => {
            const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
            await a.ready;
            const b = h.rt;
            // FAKE_STEER_FAIL: Codex refuses what's steered in (its turn ended); Cavvy sends it on in a turn of Codex's own.
            await b.send("work on it");
            await until(() => b.busy);
            await sendToSession(a.toolState.peers, { id: b.id, message: "Also check the migration." });
            const shown = () => [...peerBlocks(h.turns()), ...h.turns().flatMap((t: any) => (t.prompt?.from?.id === a.id ? [{ text: t.prompt.text }] : []))];
            await until(() => b.idle && !b.busy && shown().length > 0, 20_000);
            await Bun.sleep(300);
            expect(shown().map((p) => p.text)).toEqual(["Also check the migration."]);
            expect(h.prompts().filter((p) => p.includes("Also check the migration.")).length).toBe(1);
        },
        { env: { FAKE_STEER_FAIL: "1" } },
    );
}, 40_000);

for (const asAgent of [false, true]) {
    test(`Claude Code's ${asAgent ? "sub-agent is refused" : "main agent can"} send_to_session, though it sends no call id`, async () => {
        await kit.withApp(
            "claude-code",
            true,
            async (h) => {
                const b = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                await b.ready;
                await b.setModel("mock:mock-opus");
                await b.send("hello");
                await until(() => b.idle && !b.busy && b.session.messages.length > 0);
                process.env.FAKE_MCP_CALLS = JSON.stringify([{ server: "cavvy", tool: "send_to_session", args: { id: b.id, message: "Ping from Claude Code." } }]);
                if (asAgent) process.env.FAKE_MCP_AS_AGENT = "1";
                await h.send("call the tool");
                const result = h.lines().find((l: any) => l.mcpResult)?.mcpResult;
                const got = () => b.session.messages.some((m) => JSON.stringify(m).includes("Ping from Claude Code."));
                if (asAgent) {
                    expect(result?.isError).toBe(true);
                    expect(result?.text).toContain("sub-agent");
                    await Bun.sleep(500);
                    expect(got()).toBe(false);
                } else {
                    expect(result?.isError).toBeFalsy();
                    expect(result?.text).toContain("Sent to session");
                    await until(() => got());
                }
            },
            { env: { FAKE_SCENARIO: "mcp" } },
        );
    }, 40_000);
}

for (const live of [true, false])
    for (const steered of [false, true, "first"] as const)
        test(`Claude Code (${mode(live)}): a message its turn never read is taken back on Esc${steered === "first" ? ", joined to a turn the user steered" : steered ? ", with the user's steer after it" : ""}, and stays taken back after a reopen`, async () => {
            await kit.withApp(
                "claude-code",
                live,
                async (h) => {
                    const a = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
                    await a.ready;
                    const b = h.rt;
                    // "hang": the CLI's turn runs until it's stopped, and never reads what's steered in.
                    await b.send("work on it");
                    await until(() => b.busy);
                    if (steered === "first") {
                        await b.send("and the tests too", undefined, false, "steer");
                        // Its turn shows once the CLI's side takes it (at once when live).
                        await until(() => h.turns().length === 2, 2_000).catch(() => undefined);
                    }
                    await sendToSession(a.toolState.peers, { id: b.id, message: "Also check the migration." });
                    await until(() => peerBlocks(h.turns()).length === 1);
                    if (steered === true) await b.send("and the tests too", undefined, false, "steer");
                    await Bun.sleep(200);
                    // Twice, so what the user steered with doesn't go on after the stop (CliCapabilities.afterStop).
                    b.interrupt();
                    b.interrupt();
                    await until(() => b.idle && !b.busy);
                    await Bun.sleep(200);
                    // Shown as joined no longer; not in the history the model is given; waiting for the user's next message.
                    expect(peerBlocks(h.turns())).toEqual([]);
                    expect(b.session.messages.filter((m) => m.role === "user" && (m.meta?.peers?.length || JSON.stringify(m.content).includes("Also check the migration.")))).toHaveLength(0);
                    expect(b.toolState.wakes!.pending().map((w) => w.message)).toEqual(["Also check the migration."]);
                    const read = await import("../src/tools/session-tools").then((t) => t.readSession(a.toolState.peers, { id: b.id }));
                    expect(read.text).not.toContain("Also check the migration.");
                    // Reopened: not back in the turn it never reached.
                    const again = await h.reopen();
                    expect(peerBlocks(h.turns(again))).toEqual([]);
                },
                { env: { FAKE_SCENARIO: "hang" } },
            );
        }, 40_000);

test("Claude Code: start_session on a model there isn't is refused with the models there are, without asking the user", async () => {
    await kit.withApp(
        "claude-code",
        true,
        async (h) => {
            // Manual mode: a start that got as far as the user would wait for them, and this turn wouldn't end.
            h.rt.setMode("default");
            const { getProvider } = await import("../src/providers/registry");
            h.engine.listings = [{ provider: getProvider("claude-code")!, status: "ok", models: [{ provider: "claude-code", id: "opus", name: "Opus", effortLevels: ["low", "medium", "high", "xhigh", "max"] }] }] as never;
            process.env.FAKE_MCP_CALLS = JSON.stringify([{ server: "cavvy", tool: "start_session", args: { prompt: "Review the auth module.", model: "claude-code:fable-5.2", effort: "high" } }]);
            const open = h.engine.runtimes.size;
            await h.send("start a session on Fable 5.2");
            // Refused as Claude Code asks: the call is never made.
            expect(h.lines().some((l: any) => l.mcpResult)).toBe(false);
            const said = JSON.stringify(h.turns());
            expect(said).toContain("Claude Code has no model");
            expect(said).toContain("claude-code:opus (Opus; effort low, medium, high, xhigh, max)");
            expect(h.rt.status).not.toBe("waiting");
            expect(h.engine.runtimes.size).toBe(open);
        },
        { env: { FAKE_SCENARIO: "mcp" } },
    );
}, 40_000);

test("Claude Code: with a rule to always ask before start_session, a model there isn't is refused without asking", async () => {
    await kit.withApp(
        "claude-code",
        true,
        async (h) => {
            const { getProvider } = await import("../src/providers/registry");
            h.engine.listings = [{ provider: getProvider("claude-code")!, status: "ok", models: [{ provider: "claude-code", id: "opus", name: "Opus" }] }] as never;
            process.env.FAKE_MCP_CALLS = JSON.stringify([{ server: "cavvy", tool: "start_session", args: { prompt: "Review the auth module.", model: "claude-code:fable-5.2" } }]);
            // A prompt would hold the turn, and this wouldn't end.
            await h.send("start a session on Fable 5.2");
            const result = h.lines().find((l: any) => l.mcpResult)?.mcpResult;
            expect(result?.isError).toBe(true);
            expect(result?.text).toContain('Claude Code has no model "fable-5.2"');
        },
        { env: { FAKE_SCENARIO: "mcp" }, settings: { permissions: { allowBypass: true, ask: ["mcp__cavvy__start_session"] } } },
    );
}, 40_000);

test("Claude Code: two send_to_session calls said in one response both go, though it sends no call ids", async () => {
    await kit.withApp(
        "claude-code",
        true,
        async (h) => {
            const b = await h.engine.createSession(h.cwd, { mode: "bypassPermissions" });
            await b.ready;
            await b.setModel("mock:mock-opus");
            await b.send("hello");
            await until(() => b.idle && !b.busy && b.session.messages.length > 0);
            process.env.FAKE_MCP_BATCH = "1";
            process.env.FAKE_MCP_CALLS = JSON.stringify([
                { server: "cavvy", tool: "send_to_session", args: { id: b.id, message: "First." } },
                { server: "cavvy", tool: "send_to_session", args: { id: b.id, message: "Second." } },
            ]);
            await h.send("call both");
            const results = h.lines().flatMap((l: any) => (l.mcpResult ? [l.mcpResult] : []));
            expect(results).toHaveLength(2);
            for (const r of results) expect(r.text).toContain("Sent to session");
        },
        { env: { FAKE_SCENARIO: "mcp" } },
    );
}, 40_000);
