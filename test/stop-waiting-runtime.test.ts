// What the messages waiting do when a turn is stopped, through the real Engine and Runtime: as the session's CLI does
// in its own app (CliCapabilities.afterStop). The CLIs here are a stub: each turn runs until it's let go or stopped.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { queueFile } = await import("../src/agent/queue-store");
const { Engine } = await import("../src/server/engine");
const { startMockLlm } = await import("../scripts/mock-llm");
const { createDemoProject } = await import("../scripts/demo-project");
import type { ServerEvent, SessionSnapshot } from "../src/server/protocol";
import { backendModel, type BackendTurn, type SteerMessage } from "../src/backends/types";

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
afterAll(() => {
    mock.stop();
    iso.cleanup();
});

async function until(pred: () => boolean, ms = 5_000) {
    const end = Date.now() + ms;
    while (!pred()) {
        if (Date.now() > end) throw new Error("timed out");
        await Bun.sleep(5);
    }
}

/**
 * A session on `provider`, its first turn ("go") running. Every turn runs until `finish()`, or until `stopMs` after it's
 * stopped (`unanswered`: the CLI never said it stopped). What's steered in is taken at once, and handed back at a stop.
 */
async function working(provider: string, o: { settings?: Record<string, unknown>; stopMs?: number; unanswered?: boolean; compacting?: () => Promise<void> } = {}) {
    writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku", followUpBehavior: "queue", ...o.settings }));
    const engine = new Engine();
    const events: ServerEvent[] = [];
    const c = { subs: new Set<string>(), send: (e: ServerEvent) => void events.push(e) } as never;
    engine.clients.add(c);
    const cwd = createDemoProject(tempDir("stop-waiting-proj-"), { git: false });
    const id = ((await engine.handle(c, "session.create", { cwd })) as SessionSnapshot).state.id;
    const rt = engine.runtimes.get(id)!;
    await rt.ready;
    const turns: { prompt: string; images: number }[] = [];
    const steered: string[] = [];
    let finish: (() => void) | undefined;
    rt.agent!.setModel(backendModel(provider, "x"), {
        agentBackend: true as const,
        setMode() {},
        listModels: async () => [],
        stream: async () => {
            throw new Error("not used");
        },
        compact: async () => {
            await o.compacting?.();
            return { reason: "done" as const, text: "", actions: [] };
        },
        runTurn: async (t: BackendTurn) => {
            turns.push({ prompt: t.prompt, images: t.images?.length ?? 0 });
            t.session.sessionId("cli-session");
            const taken: SteerMessage[] = [];
            const onTheirWay: SteerMessage[] = [];
            const off = t.sink.onQueued?.(async () => {
                for (const m of await t.sink.drainQueued(() => ({ reason: "done", text: "", actions: [] }), () => !t.signal.aborted)) {
                    // With an image or a file it's on its way till the CLI has it, which it never says here.
                    (m.settle ? onTheirWay : taken).push(m);
                    steered.push(m.text);
                }
            });
            await new Promise<void>((r) => {
                finish = r;
                t.signal.addEventListener("abort", () => setTimeout(r, o.stopMs ?? 0), { once: true });
            });
            off?.();
            for (const m of onTheirWay) await m.settle!(false);
            if (!t.signal.aborted) return { reason: "done" as const, text: "ok", actions: [] };
            if (taken.length) t.sink.undelivered?.(taken);
            return { reason: "aborted" as const, text: "ok", actions: [], ...(o.unanswered ? { unanswered: true } : {}) };
        },
    } as never);
    const send = (text: string, more: Record<string, unknown> = {}) => engine.handle(c, "session.send", { id, text, ...more } as never);
    const stop = () => engine.handle(c, "session.interrupt", { id });
    await send("go");
    await until(() => turns.length === 1);
    return {
        engine, rt, turns, steered, send, stop,
        finish: () => finish!(),
        /** The prompts shown, in order. */
        shown: () => rt.snapshot().turns.map((t) => t.prompt?.text),
        queued: () => rt.snapshot().state.queued,
        /** What came back to the message box. */
        box: () => events.flatMap((e) => (e.type === "draft" ? [e as { text: string; images?: unknown[] }] : [])),
    };
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("queue delete failures warn once in the conversation until persistence recovers", async () => {
    const s = await working("codex");
    const file = queueFile(s.rt.session.path, s.rt.id);
    const warnings = () => s.rt.snapshot().turns.flatMap((t) => t.blocks).filter((b) => b.t === "notice" && b.level === "warn" && b.text.includes("Couldn’t save queue changes"));
    try {
        await s.send("one");
        renameSync(file, file + ".old");
        mkdirSync(file);
        s.rt.sending.dequeue(s.rt.snapshot().state.queueIds[0]!);
        expect(s.queued()).toEqual([]);
        expect(warnings()).toHaveLength(1);
        await s.send("two");
        expect(s.queued()).toEqual(["two"]);
        expect(warnings()).toHaveLength(1);
        rmdirSync(file);
        s.rt.sending.dequeue(s.rt.snapshot().state.queueIds[0]!);
        mkdirSync(file);
        await s.send("three");
        expect(warnings()).toHaveLength(2);
    } finally {
        await s.engine.stop();
    }
});

test("Claude Code: they go at once, together, as one message, with what's attached", async () => {
    const s = await working("claude-code");
    try {
        await s.send("one");
        await s.send("two", { images: [{ mediaType: "image/png", data: png }] });
        await s.stop();
        await until(() => s.turns.length === 2);
        expect(s.shown()).toEqual(["go", "one\n\ntwo"]);
        expect(s.turns[1]!.prompt).toContain("one\n\ntwo");
        expect(s.turns[1]!.images).toBe(1);
        expect(s.queued()).toEqual([]);
        expect(s.box()).toEqual([]);
        // Esc again stops that one, as any turn.
        await s.stop();
        await until(() => !s.rt.busy);
        expect(s.rt.snapshot().turns.map((t) => t.status)).toEqual(["aborted", "aborted"]);
        expect(s.box()).toEqual([]);
    } finally {
        await s.engine.stop();
    }
});

test("Claude Code: a command waiting keeps its place, and one held since a restart keeps waiting", async () => {
    const s = await working("claude-code");
    try {
        await s.send("held");
        (s.rt as any).queue.items[0].held = true;
        await s.send("one");
        await s.send("two");
        await s.send("!echo hi");
        await s.send("three");
        await s.stop();
        await until(() => s.turns.length === 2);
        expect(s.shown()).toEqual(["go", "one\n\ntwo"]);
        expect(s.queued()).toEqual(["held", "!echo hi", "three"]);
        s.finish();
        await until(() => s.turns.length === 3);
        expect(s.shown()).toEqual(["go", "one\n\ntwo", "!echo hi", "three"]);
        s.finish();
        await until(() => !s.rt.busy);
        expect(s.queued()).toEqual(["held"]);
        expect(s.box()).toEqual([]);
    } finally {
        await s.engine.stop();
    }
});

test("Claude Code: they go through the user's UserPromptSubmit hooks, which can still stop them", async () => {
    const s = await working("claude-code", { settings: { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "grep -q secret-word && { echo no >&2; exit 2; }; exit 0" }] }] } } });
    try {
        await s.send("one");
        await s.send("the secret-word");
        await s.stop();
        await until(() => !s.rt.busy && s.shown().length === 2);
        await Bun.sleep(50);
        expect(s.turns).toHaveLength(1);
    } finally {
        await s.engine.stop();
    }
});

test("Grok: it goes on with the next, one after the other", async () => {
    const s = await working("grok");
    try {
        await s.send("one");
        await s.send("two");
        await s.stop();
        await until(() => s.turns.length === 2);
        expect(s.shown()).toEqual(["go", "one"]);
        expect(s.queued()).toEqual(["two"]);
        s.finish();
        await until(() => s.turns.length === 3);
        expect(s.shown()).toEqual(["go", "one", "two"]);
        expect(s.box()).toEqual([]);
    } finally {
        await s.engine.stop();
    }
});

for (const provider of ["codex", "opencode", "antigravity"])
    test(`${provider}: they go back to the message box`, async () => {
        const s = await working(provider);
        try {
            await s.send("one");
            await s.send("two");
            await s.stop();
            await until(() => !s.rt.busy);
            await Bun.sleep(50);
            expect(s.turns).toHaveLength(1);
            expect(s.box().map((d) => d.text)).toEqual(["one\n\ntwo"]);
            expect(s.queued()).toEqual([]);
        } finally {
            await s.engine.stop();
        }
    });

for (const provider of ["claude-code", "grok"]) {
    test(`${provider}: Esc again before the turn has stopped: nothing goes, they're back in the message box`, async () => {
        const s = await working(provider, { stopMs: 100 });
        try {
            await s.send("one");
            await s.send("two");
            await s.stop();
            await s.stop();
            await until(() => !s.rt.busy);
            await Bun.sleep(50);
            expect(s.turns).toHaveLength(1);
            expect(s.box().map((d) => d.text)).toEqual(["one\n\ntwo"]);
        } finally {
            await s.engine.stop();
        }
    });

    test(`${provider}: a stop that isn't the user's (a plan taken to a worktree, a side chat closed) sends nothing`, async () => {
        for (const how of ["handoff", "closing"] as const) {
            const s = await working(provider);
            try {
                await s.send("one");
                if (how === "handoff") (s.rt as any).abort.abort();
                else s.rt.interrupt({ queueBack: true });
                await until(() => !s.rt.busy);
                await Bun.sleep(50);
                expect(s.turns).toHaveLength(1);
                expect(s.box().map((d) => d.text)).toEqual(["one"]);
            } finally {
                await s.engine.stop();
            }
        }
    });
}

test("Claude Code: stopped while a shell command of the user's runs, they go too", async () => {
    const s = await working("claude-code");
    try {
        await s.send("!sleep 5");
        await s.send("one");
        s.finish();
        await until(() => s.shown().includes("!sleep 5"));
        await s.stop();
        await until(() => s.turns.length === 2);
        expect(s.shown()).toEqual(["go", "!sleep 5", "one"]);
        expect(s.box()).toEqual([]);
    } finally {
        await s.engine.stop();
    }
});

test("Claude Code: one steered in goes on in the order they were sent, before and after ones that waited", async () => {
    const s = await working("claude-code");
    try {
        await s.send("one");
        await s.send("two", { mode: "steer" });
        await until(() => s.steered.length === 1);
        await s.send("three");
        expect(s.queued()).toEqual(["one", "three"]);
        await s.stop();
        await until(() => s.turns.length === 2);
        expect(s.shown()).toEqual(["go", "one\n\ntwo\n\nthree"]);
        expect(s.box()).toEqual([]);
    } finally {
        await s.engine.stop();
    }
});

test("Claude Code: what was said under one steered in shows once, while the turn stops too", async () => {
    const s = await working("claude-code", { stopMs: 100 });
    try {
        await s.send("two", { mode: "steer" });
        await until(() => s.steered.length === 1);
        const rt = s.rt as any;
        rt.op({ op: "block", turnId: rt.turnId, block: { t: "text", id: "said", text: "after two" } });
        const times = () => s.rt.snapshot().turns.flatMap((t) => t.blocks).filter((b) => b.id === "said").length;
        const seen: number[] = [];
        await s.stop();
        while (s.turns.length < 2) {
            seen.push(times());
            await Bun.sleep(1);
        }
        expect(new Set([...seen, times()])).toEqual(new Set([1]));
        expect(s.rt.snapshot().turns[0]!.blocks.some((b) => b.id === "said")).toBe(true);
    } finally {
        await s.engine.stop();
    }
});

for (const provider of ["claude-code", "grok"])
    test(`${provider}: one sent to steer that the turn hadn't taken waits its turn like the rest`, async () => {
        const s = await working(provider);
        try {
            await s.send("!echo hi");
            await s.send("one");
            // Sent to steer, but not taken (as while it's on its way in).
            (s.rt as any).queue.add({ text: "two", mode: "steer" });
            await s.stop();
            await until(() => s.turns.length === 2);
            expect(s.shown()).toEqual(["go", "!echo hi", "one"]);
            await Bun.sleep(20);
            expect(s.steered).toEqual([]);
            expect(s.queued()).toEqual(["two"]);
            s.finish();
            await until(() => s.turns.length === 3);
            expect(s.shown()).toEqual(["go", "!echo hi", "one", "two"]);
        } finally {
            await s.engine.stop();
        }
    });

for (const provider of ["claude-code", "grok"])
    test(`${provider}: it didn't answer the stop: nothing goes to it, they're back in the message box`, async () => {
        const s = await working(provider, { unanswered: true });
        try {
            await s.send("one");
            await s.send("two");
            await s.stop();
            await until(() => !s.rt.busy);
            await Bun.sleep(50);
            expect(s.turns).toHaveLength(1);
            expect(s.box().map((d) => d.text)).toEqual(["one\n\ntwo"]);
            expect(s.queued()).toEqual([]);
            // The next one it's sent starts over.
            await s.send("three");
            await until(() => s.turns.length === 2);
        } finally {
            await s.engine.stop();
        }
    });

for (const how of ["stopped", "finished"] as const)
    test(`a command that starts no turn doesn't hold up what's behind it (the turn ${how})`, async () => {
        const s = await working("claude-code");
        try {
            await s.send("/schedules");
            await s.send("/loop");
            await s.send("one");
            if (how === "stopped") await s.stop();
            else s.finish();
            await until(() => s.turns.length === 2);
            // What the commands said has no prompt of its own.
            expect(s.shown().filter(Boolean)).toEqual(["go", "one"]);
            expect(s.queued()).toEqual([]);
        } finally {
            await s.engine.stop();
        }
    });

test("Claude Code: a message that starts with a path isn't a command: it goes with the rest", async () => {
    const s = await working("claude-code");
    try {
        await s.send("one");
        await s.send("/tmp/x.ts fails to build");
        await s.stop();
        await until(() => s.turns.length === 2);
        expect(s.shown()).toEqual(["go", "one\n\n/tmp/x.ts fails to build"]);
    } finally {
        await s.engine.stop();
    }
});

for (const image of [false, true]) test(`Claude Code: one steered in${image ? " with an image, on its way," : ""} goes on as a prompt: its hooks see what's sent, the file it mentions too`, async () => {
    const s = await working("claude-code", { settings: { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "grep -q secret-word && { echo no >&2; exit 2; }; exit 0" }] }] } } });
    try {
        writeFileSync(join((s.rt as any).ws.cwd, "notes.txt"), "the secret-word");
        await s.send("summarize @notes.txt", { mode: "steer", ...(image ? { images: [{ mediaType: "image/png", data: png }] } : {}) });
        await until(() => s.steered.length === 1);
        await s.stop();
        await until(() => !s.rt.busy && s.shown().length === 2 && s.rt.snapshot().turns.at(-1)!.status !== "running");
        await Bun.sleep(50);
        expect(s.turns).toHaveLength(1);
    } finally {
        await s.engine.stop();
    }
});

test("Grok: one steered in that it hadn't taken goes on in its place, one after the other", async () => {
    const s = await working("grok");
    try {
        await s.send("one");
        await s.send("two", { mode: "steer" });
        await until(() => s.steered.length === 1);
        await s.send("three");
        await s.stop();
        await until(() => s.turns.length === 2);
        expect(s.shown()).toEqual(["go", "one"]);
        expect(s.queued()).toEqual(["two", "three"]);
        for (const n of [3, 4]) {
            s.finish();
            await until(() => s.turns.length === n);
        }
        expect(s.shown()).toEqual(["go", "one", "two", "three"]);
        expect(s.box()).toEqual([]);
    } finally {
        await s.engine.stop();
    }
});

for (const provider of ["claude-code", "grok"]) {
    test(`${provider}: Esc twice with one steered in between two that waited: all back in the message box, in order`, async () => {
        const s = await working(provider, { stopMs: 50 });
        try {
            await s.send("one");
            await s.send("two", { mode: "steer" });
            await until(() => s.steered.length === 1);
            await s.send("three");
            await s.stop();
            await s.stop();
            await until(() => !s.rt.busy);
            await Bun.sleep(50);
            expect(s.shown()).toEqual(["go"]);
            expect(s.box().map((d) => d.text)).toEqual(["one\n\ntwo\n\nthree"]);
        } finally {
            await s.engine.stop();
        }
    });

    test(`${provider}: a turn it didn't stop in time doesn't count for a later shell command that's stopped`, async () => {
        const s = await working(provider, { unanswered: true });
        try {
            await s.stop();
            await until(() => !s.rt.busy);
            await s.send("!sleep 5");
            await until(() => s.rt.busy);
            await s.send("one");
            await s.stop();
            await until(() => s.turns.length === 2);
            expect(s.box()).toEqual([]);
        } finally {
            await s.engine.stop();
        }
    });
}

for (const first of [[], ["!echo hi"]]) test(`what waits behind ${first.length ? "a shell command and " : ""}a /compact goes one at a time: nothing overtakes a command that takes a while`, async () => {
    const s = await working("claude-code");
    try {
        const rt = s.rt as any;
        let trusted = false;
        rt.trustCommand = async () => {
            await Bun.sleep(80);
            trusted = true;
        };
        s.finish();
        await until(() => !s.rt.busy);
        await s.send("again");
        await until(() => s.turns.length === 2);
        for (const t of first) await s.send(t);
        await s.send("/compact");
        await s.send("/trust");
        await s.send("one");
        s.finish();
        await until(() => s.turns.length === 3);
        expect(trusted).toBe(true);
        expect(s.shown().filter(Boolean)).toEqual(["go", "again", ...first, "one"]);
    } finally {
        await s.engine.stop();
    }
});

test("the model goes away while it compacts (its key removed): the session isn't left busy", async () => {
    let compacted!: () => void;
    const s = await working("claude-code", { compacting: () => new Promise<void>((r) => (compacted = r)) });
    try {
        s.finish();
        await until(() => !s.rt.busy);
        await s.send("again");
        await until(() => s.turns.length === 2);
        s.finish();
        await until(() => !s.rt.busy);
        await s.send("/compact");
        await until(() => Boolean(compacted));
        // Nothing can take them any more: they go back to the message box.
        await s.send("one");
        await s.send("two");
        const agent = s.rt.agent;
        (s.rt as any).agent = undefined;
        compacted();
        await until(() => !s.rt.busy && s.box().length > 0);
        expect(s.box().map((d) => d.text)).toEqual(["one\n\ntwo"]);
        expect(s.rt.sending.nextQueued()).toBeUndefined();
        (s.rt as any).agent = agent;
    } finally {
        await s.engine.stop();
    }
});
