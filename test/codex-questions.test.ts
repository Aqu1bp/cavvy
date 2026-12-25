import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fakeLog } from "./helpers/fake-env";
import { isolate } from "./helpers/isolate";
import { mode, switchKit, until, type SwitchApp } from "./helpers/switch-app";

const kit = await switchKit(isolate());
const { askedText } = await import("../src/agent/asked");
const { uiLogFile } = await import("../src/server/history");
const { listSessions } = await import("../src/agent/session-list");
/** What the session has of what Codex asked (src/agent/asked.ts), and its question answered with Blue. */
const asked = (h: SwitchApp) => h.rt.session.messages.flatMap((m) => askedText(m) ?? []);
const BLUE = "Codex asked the user: Which color?\nOptions: Red; Blue\nThe user answered: Blue";

for (const live of [true, false]) {
    test(`Codex (${mode(live)}): an async answer joins the work once, without another chat turn, even after reload`, async () => {
        await kit.withApp("codex", live, async (h) => {
            const rt = h.rt;
            await rt.send("Choose a color");
            await until(() => rt.asks.length > 0);
            const q = rt.asks[0]!;
            expect(q).toMatchObject({ kind: "question", nonblocking: true, question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] });
            expect(rt.status).toBe("running");
            await until(() => rt.snapshot().state.activity?.label === "Working");
            rt.respond(q.id, { kind: "question", answers: ["Blue"] });
            await until(() => h.ended(0));
            const steers = h.received().filter((m) => m.method === "turn/steer");
            expect(steers).toHaveLength(1);
            const { pid, home } = h.lastProc();
            const file = join(home!, "sessions", `${steers[0].params.threadId}.jsonl`);
            expect(fakeLog(file).filter((m) => m.type === "fake-sent" && m.pid === pid && m.text === 'Answer to "Which color?": Blue')).toHaveLength(1);
            const check = () => {
                expect(h.turns()).toHaveLength(1);
                const blocks = h.turns()[0]!.blocks;
                expect(blocks.filter((b) => b.t === "notice" && b.answered)).toMatchObject([{ answered: { question: "Which color?", answer: "Blue" } }]);
                expect(blocks.filter((b) => b.t === "text").map((b) => b.text).join(" ")).not.toContain("- Red");
            };
            check();
            // Another model picking the session up knows what was asked, and the answer: beside the reply, not as its words.
            expect(asked(h)).toEqual([BLUE]);
            expect(h.lastAnswer()).not.toContain("the user answered");
            await h.reopen();
            check();
            // Opened again from the messages alone (no log of what was shown): not the reply's words either.
            const log = uiLogFile(rt.session.path, rt.id);
            await h.reopen(() => rmSync(log));
            expect(h.turns()).toHaveLength(1);
            expect(JSON.stringify(h.turns())).not.toMatch(/the user answered/i);
            await h.handle("session.setModel", { id: h.rt.id, ref: "claude-code:default", persist: false });
            await h.send("go on");
            expect(h.prompts("claude-code").at(-1)).toContain(BLUE);
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIO: "async-question", FAKE_STEER_WAKES: "1" } });
    }, 20000);
}

for (const live of [true, false]) {
    test(`Codex (${mode(live)}): a turn that says nothing after the answer has ended, not stopped`, async () => {
        await kit.withApp("codex", live, async (h) => {
            await h.rt.send("Choose a color");
            await until(() => h.rt.asks.length > 0);
            h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
            await until(() => h.ended(0));
            const { id, session } = h.rt;
            expect(asked(h)).toEqual([BLUE]);
            await h.reopen();
            expect(listSessions(session.meta.cwd).filter((s) => s.id === id).map((s) => s.stopped)).toEqual([undefined]);
            expect(h.turns()[0]!.status).toBe("done");
            expect(JSON.stringify(h.turns())).not.toContain("Codex used");
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIO: "async-question", FAKE_CODEX_SILENT: "1", FAKE_SLOW_MS: "800" } });
    }, 20000);
}

test("a message that joins the turn before the answer doesn't leave a turn that says nothing after it as stopped", async () => {
    await kit.withApp("codex", true, async (h) => {
        await h.rt.send("Choose a color");
        await until(() => h.rt.asks.length > 0);
        await h.rt.send("Be quick", undefined, false, "steer");
        await until(() => h.received().some((m) => m.method === "turn/steer"));
        h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
        await until(() => h.received().filter((m) => m.method === "turn/steer").length === 2 && !h.rt.busy);
        const { id, session } = h.rt;
        expect(asked(h)).toEqual([BLUE]);
        await h.reopen();
        expect(listSessions(session.meta.cwd).filter((s) => s.id === id).map((s) => s.stopped)).toEqual([undefined]);
        expect(h.turns().at(-1)!.status).toBe("done");
    }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIO: "async-question", FAKE_CODEX_SILENT: "1", FAKE_SLOW_MS: "1500" } });
}, 20000);

for (const skip of [true, false]) {
    test(`the work ends before the question is ${skip ? "skipped" : "answered"}`, async () => {
        await kit.withApp("codex", true, async (h) => {
            await h.rt.send("Pick a color");
            await until(() => h.rt.waitingKind === "question");
            h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: skip ? undefined : ["Green"] });
            await until(() => h.ended(0));
            expect(h.prompts().slice(1)).toEqual(skip ? [] : ['Answer to "Which color?": Green']);
            expect(h.notices().includes("You answered: Green")).toBe(!skip);
            // Skipped, it left the chat: it doesn't come back as the reply's words, but the next model is told.
            expect(h.lastAnswer()).not.toContain("Which color?");
            expect(asked(h)).toEqual([BLUE.replace("The user answered: Blue", skip ? "The user didn't answer." : "The user answered: Green")]);
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIOS: "async-finished,cmd" } });
    }, 20000);
}

test("stopping withdraws an outstanding async question without answering", async () => {
    await kit.withApp("codex", true, async (h) => {
        await h.rt.send("Pick a color");
        await until(() => h.rt.asks.length > 0);
        h.rt.interrupt();
        await until(() => h.ended(0));
        expect(h.rt.asks).toHaveLength(0);
        expect(h.turns()[0]!.status).toBe("aborted");
        expect(h.received().some((m) => m.method === "turn/steer")).toBe(false);
        expect(h.turns()[0]!.blocks.some((b) => b.t === "notice" && b.answered)).toBe(false);
    }, { env: { FAKE_CODEX_SCENARIO: "async-question" } });
}, 20000);

test("of two open questions, the answer says which one it's for", async () => {
    await kit.withApp("codex", true, async (h) => {
        await h.rt.send("Ask me both");
        await until(() => h.rt.asks.length === 2 && h.rt.waitingKind === "question");
        h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: undefined });
        h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
        await until(() => h.ended(0));
        expect(h.prompts().slice(1)).toEqual(['Answer to "Update the docs?": Blue']);
    }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIOS: "async-finished,cmd", FAKE_ASYNC_TITLES: '["Publish it?","Update the docs?"]' } });
}, 20000);

test("a question Codex waits for comes before one it doesn't", async () => {
    await kit.withApp("codex", true, async (h) => {
        await h.rt.send("Ask me");
        await until(() => h.rt.asks.length === 2);
        const shown = h.rt.snapshot().state.interactions;
        expect(shown.map((i: any) => i.question)).toEqual(["Which size?", "Which color?"]);
        expect(h.rt.status).toBe("waiting");
        h.rt.respond(shown[0]!.id, { kind: "question", answers: ["Big"] });
        await until(() => h.lines().some((l) => l.userInput));
        expect(h.rt.status).toBe("running");
        h.rt.interrupt();
        await until(() => h.ended(0));
    }, { env: { FAKE_CODEX_SCENARIO: "async-question", FAKE_ASYNC_BLOCKING: "1" } });
}, 20000);

for (const live of [true, false]) {
    test(`Codex (${mode(live)}): a goal goes on by itself, so what it asks is text and nothing waits for it`, async () => {
        await kit.withApp("codex", live, async (h) => {
            await h.rt.send("/goal Paint the shed");
            const said = () => h.turns().flatMap((t) => t.blocks.flatMap((b) => (b.t === "text" ? [b.text] : []))).join("\n");
            await until(() => said().split("Which color?").length > 2 && h.rt.idle);
            expect(h.rt.asks).toHaveLength(0);
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIO: "async-finished", FAKE_ASYNC_AFTER_MS: "150", FAKE_GOAL_TURNS: "2" } });
    }, 20000);
}

for (const live of [true, false]) {
    for (const [event, env] of [
        ["Stop", { FAKE_CODEX_SCENARIO: "async-question", FAKE_STEER_WAKES: "1" }],
        ["StopFailure", { FAKE_CODEX_SCENARIOS: "async-finished,usage-limit" }],
    ] as const) {
        test(`Codex (${mode(live)}): a ${event} hook is given Codex's words, not the user's answer; the history has both`, async () => {
            const heard = join(kit.bin, `${event}-${live}.json`);
            await kit.withApp("codex", live, async (h) => {
                await h.rt.send("Choose a color");
                await until(() => h.rt.waitingKind === "question" || h.rt.asks.length > 0);
                h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
                await until(() => h.ended(0) && existsSync(heard) && readFileSync(heard, "utf8").endsWith("}"));
                const said = JSON.parse(readFileSync(heard, "utf8")).last_assistant_message;
                expect(said).toStartWith("Running it.");
                expect(said).not.toContain("the user answered");
                expect(asked(h)).toEqual([BLUE]);
            }, { env: { FAKE_PHASES: "1", ...env }, settings: { hooks: { [event]: [{ command: `cat > '${heard}'` }] } } });
        }, 20000);
    }
}

for (const live of [true, false]) {
    test(`Codex (${mode(live)}): when it dies before it says anything to a new message, a StopFailure hook isn't given its words from before that`, async () => {
        const heard = join(kit.bin, `died-${live}.json`);
        await kit.withApp("codex", live, async (h) => {
            await h.rt.send("Choose a color");
            await until(() => h.rt.asks.length > 0);
            h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
            const steers = () => h.received().filter((m) => m.method === "turn/steer").length;
            await until(() => steers() === 1);
            await h.rt.send("And hurry", undefined, false, "steer");
            await until(() => steers() === 2 && h.rt.session.messages.at(-1)!.role === "user");
            expect(asked(h)).toEqual([BLUE]);
            process.kill(h.lastProc().pid, "SIGKILL");
            await until(() => h.ended(0) && existsSync(heard) && readFileSync(heard, "utf8").endsWith("}"));
            expect(JSON.parse(readFileSync(heard, "utf8")).last_assistant_message).toBe("");
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIO: "async-question" }, settings: { hooks: { StopFailure: [{ command: `cat > '${heard}'` }] } } });
    }, 20000);
}

test("a goal's first turn over before its start is answered: still text, nothing waits", async () => {
    await kit.withApp("codex", true, async (h) => {
        await h.rt.send("/goal Paint the shed");
        await until(() => h.ended(0) || h.rt.asks.length > 0);
        expect(h.rt.asks).toHaveLength(0);
    }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIO: "async-finished", FAKE_WHOLE_TURN_AT: "1", FAKE_GOAL_TURNS: "1" } });
}, 20000);

for (const live of [true, false]) {
    test(`Codex (${mode(live)}): a late answer runs no skill the question names`, async () => {
        await kit.withApp("codex", live, async (h) => {
            await h.rt.send("Ask me");
            await until(() => h.rt.waitingKind === "question");
            h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["No"] });
            await until(() => h.ended(0));
            const input = h.received().filter((m) => m.method === "turn/start" && m.params.threadId !== "thr-oneoff").at(-1).params.input;
            expect(input.map((i: any) => i.type)).toEqual(["text"]);
            expect(input[0].text).toEndWith('Answer to "Should I use `$review`?": No');
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIOS: "async-finished,cmd", FAKE_ASYNC_TITLES: '["Should I use $review?"]', FAKE_CODEX_SKILL: "review" } });
    }, 20000);
}

test("an answer and a message after it that the turn never took go on in the order they were said", async () => {
    await kit.withApp("codex", true, async (h) => {
        await h.rt.send("Ask me");
        await until(() => h.rt.asks.length > 0);
        h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
        await h.rt.send("Actually, red", undefined, false, "steer");
        await until(() => h.ended(0) && h.rt.idle, 15000);
        const next = h.prompts()[1]!;
        expect(next.indexOf("Blue")).toBeGreaterThan(-1);
        expect(next.indexOf("Actually, red")).toBeGreaterThan(next.indexOf("Blue"));
    }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIOS: "async-question,cmd", FAKE_STEER_FAIL: "1", FAKE_SLOW_MS: "1200" } });
}, 20000);
