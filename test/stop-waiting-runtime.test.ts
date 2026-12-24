// What the messages waiting do when a turn is stopped, through the real Engine and Runtime: as the session's CLI does
// in its own app (CliCapabilities.afterStop). The CLIs here are a stub: each turn runs until it's let go or stopped.

import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { startMockLlm } = await import("../scripts/mock-llm");
const { createDemoProject } = await import("../scripts/demo-project");
import type { ServerEvent, SessionSnapshot } from "../src/server/protocol";
import { backendModel, type BackendTurn } from "../src/backends/types";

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

/** A session on `provider`, its first turn ("go") running. Every turn runs until `finish()`, or until `stopMs` after it's stopped. */
async function working(provider: string, o: { settings?: Record<string, unknown>; stopMs?: number } = {}) {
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
    let finish: (() => void) | undefined;
    rt.agent!.setModel(backendModel(provider, "x"), {
        agentBackend: true as const,
        setMode() {},
        listModels: async () => [],
        stream: async () => {
            throw new Error("not used");
        },
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async (t: BackendTurn) => {
            turns.push({ prompt: t.prompt, images: t.images?.length ?? 0 });
            await new Promise<void>((r) => {
                finish = r;
                t.signal.addEventListener("abort", () => setTimeout(r, o.stopMs ?? 0), { once: true });
            });
            return { reason: t.signal.aborted ? ("aborted" as const) : ("done" as const), text: "ok", actions: [] };
        },
    } as never);
    const send = (text: string, more: Record<string, unknown> = {}) => engine.handle(c, "session.send", { id, text, ...more } as never);
    const stop = () => engine.handle(c, "session.interrupt", { id });
    await send("go");
    await until(() => turns.length === 1);
    return {
        engine, rt, turns, send, stop,
        finish: () => finish!(),
        /** The prompts shown, in order. */
        shown: () => rt.snapshot().turns.map((t) => t.prompt?.text),
        queued: () => rt.snapshot().state.queued,
        /** What came back to the message box. */
        box: () => events.flatMap((e) => (e.type === "draft" ? [e as { text: string; images?: unknown[] }] : [])),
    };
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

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
        (s.rt as any).queued[0].held = true;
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
