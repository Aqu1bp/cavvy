// A reply's images are the ones it showed: a model writes its next version over the same file, and an earlier reply
// reopened showed the later picture. In the real Engine, with one of Cavvy's own models and with an agent CLI.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { SessionSnapshot, TextBlock, Turn } from "../src/server/protocol";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { backendModel } = await import("../src/backends/types");
const { imageFiles } = await import("../src/transcript/markdown");
const { keepImageFile } = await import("../src/server/reply-images");
const { forkUiLog, promptKey, UiLog } = await import("../src/server/history");
const { Session } = await import("../src/agent/session");
const { toolImagesDir } = await import("../src/server/tool-images");

/** What the model answers, a step for each request. */
type Step = { text: string; run?: string; /** Cut off at the output limit, in pieces. */ cut?: boolean; /** Refused: too long for the model, so it's compacted and asked again. */ full?: boolean };
let steps: Step[] = [];
/** The last request was too long: the next one is for a summary. */
let refused = false;
const llm = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
        if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [{ id: "m", context_length: 200_000 }] });
        const body = (await req.json()) as { tools?: unknown[] };
        const summary = refused;
        refused = false;
        const s: Step = body.tools?.length && !summary ? steps.shift()! : { text: "Title" };
        refused = Boolean(s.full);
        if (s.full) return Response.json({ error: { message: "This model's maximum context length is exceeded", code: "context_length_exceeded" } }, { status: 400 });
        const delta = { content: s.text, ...(s.run ? { tool_calls: [{ index: 0, id: `c${crypto.randomUUID()}`, type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: s.run, description: "Draw it again" }) } }] } : {}) };
        const chunk = (c: object) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [c] })}\n\n`;
        return new Response(chunk({ index: 0, delta }) + chunk({ index: 0, delta: {}, finish_reason: s.cut ? "length" : s.run ? "tool_calls" : "stop" }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
});
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: `http://127.0.0.1:${llm.port}/v1`, requiresKey: false }], agents: { "claude-code": {} } }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:m", smallModel: "mock:m", permissions: { allow: ["Bash"] } }));
afterAll(() => {
    void llm.stop(true);
    iso.cleanup();
});

/** Images told apart by their bytes: a PNG's start, then `n`. */
const png = (n: number) => Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ", "base64"), Buffer.from(`version ${n}`)]);

async function until(pred: () => unknown, ms = 10_000) {
    for (const end = Date.now() + ms; !pred(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(`timed out: ${pred}`);
}

async function setup(kind: "native" | "cli") {
    const c = { subs: new Set<string>(), send() {} } as never;
    let engine = new Engine();
    engine.clients.add(c);
    const cwd = tempDir("reply-images-");
    const shot = join(cwd, "shot.png");
    const { id } = ((await engine.handle(c, "session.create", { cwd })) as SessionSnapshot).state;
    const rt = () => engine.runtimes.get(id)!;
    await rt().ready;
    if (kind === "cli")
        rt().agent!.setModel((rt().model = backendModel("claude-code", "x")), {
            agentBackend: true,
            setMode() {},
            listModels: async () => [],
            runTurn: async (t: import("../src/backends/types").BackendTurn) => {
                t.session.sessionId("cli-1");
                const { text } = steps.shift()!;
                t.sink.emit({ type: "text", text });
                return { reason: "done", text, actions: [] };
            },
        } as never);
    return {
        c, id, cwd, shot, rt,
        get engine() { return engine; },
        async ask(...s: Step[]) {
            steps = s;
            const n = rt().snapshot().turns.length;
            await engine.handle(c, "session.send", { id, text: `go ${n}` });
            await until(() => rt().idle && rt().snapshot().turns.length > n && !steps.length);
        },
        /** The server started again. */
        async reopen() {
            await engine.stop();
            engine = new Engine();
            engine.clients.add(c);
            return (await engine.handle(c, "session.open", { id })) as SessionSnapshot;
        },
        /** What each reply that names an image shows, as a window asks for it: its bytes, or why not. */
        async shown(turns: Turn[], session = id) {
            const out: string[] = [];
            for (const b of turns.flatMap((t) => t.blocks).filter((b): b is TextBlock => b.t === "text"))
                for (const path of imageFiles(b.text)) {
                    const kept = b.images?.[path];
                    const r = await engine.handle(c, "fs.image", { sessionId: session, path, ...(kept ? { kept } : {}) }).catch((e: any) => ({ error: e.code })) as { data?: string; error?: string };
                    out.push(r.error ?? /version \d+/.exec(Buffer.from(r.data!, "base64").toString("latin1"))![0]);
                }
            return out;
        },
    };
}

for (const kind of ["native", "cli"] as const)
    describe(kind === "native" ? "one of Cavvy's own models" : "an agent CLI", () => {
        test("each reply shows the image it showed then, reopened, forked, and with the file gone", async () => {
            const s = await setup(kind);
            try {
                // The same words each time: which reply it is isn't told by its text.
                for (const n of [1, 2, 3]) {
                    writeFileSync(s.shot, png(n));
                    await s.ask({ text: "Here it is:\n\n![Shot](shot.png)" });
                    await until(() => s.rt().snapshot().turns.at(-1)!.blocks.some((b) => b.t === "text" && b.images));
                }
                const all = ["version 1", "version 2", "version 3"];
                expect(await s.shown(s.rt().snapshot().turns)).toEqual(all);

                const again = await s.reopen();
                expect(await s.shown(again.turns)).toEqual(all);
                rmSync(s.shot);
                expect(await s.shown((await s.reopen()).turns)).toEqual(all);

                // Built from its logs, not from its turn store.
                await s.engine.handle(s.c, "session.close", { id: s.id });
                const turns = join(dirname(s.rt()?.session.path ?? again.state.id), "turns");
                if (existsSync(turns)) rmSync(turns, { recursive: true });
                const built = await s.reopen();
                expect(await s.shown(built.turns)).toEqual(all);

                const second = built.turns.filter((t) => t.prompt)[1]!;
                const fork = (await s.engine.handle(s.c, "session.fork", { id: s.id, index: second.prompt!.index, text: second.prompt!.text, turn: second.id })) as SessionSnapshot;
                // Its own: there without the original's, and none of what came after it.
                expect(readdirSync(toolImagesDir(s.engine.runtimes.get(fork.state.id)!.session.path, fork.state.id))).toHaveLength(2);
                rmSync(toolImagesDir(s.rt().session.path, s.id), { recursive: true });
                expect(await s.shown(fork.turns, fork.state.id)).toEqual(all.slice(0, 2));
                // And one whose copy is gone shows no other picture in its place.
                writeFileSync(s.shot, png(9));
                expect(await s.shown(built.turns)).toEqual(["not_found", "not_found", "not_found"]);
            } finally {
                await s.engine.stop();
            }
        }, 30_000);

        test("one that can't be read isn't kept, and a reply without images writes nothing", async () => {
            const s = await setup(kind);
            try {
                writeFileSync(join(s.cwd, "notes.png"), "not a picture");
                await s.ask({ text: "![Gone](gone.png) ![Notes](notes.png) ![Web](https://example.com/a.png)" });
                await s.ask({ text: "No pictures." });
                expect(await s.shown((await s.reopen()).turns)).toEqual(["not_found", "not_image"]);
                expect(existsSync(toolImagesDir(s.rt().session.path, s.id))).toBe(false);
            } finally {
                await s.engine.stop();
            }
        }, 30_000);
    });

test("within a turn too: what it showed before it drew it again", async () => {
    const s = await setup("native");
    try {
        writeFileSync(s.shot, png(1));
        writeFileSync(join(s.cwd, "next.png"), png(2));
        await s.ask({ text: "Here:\n\n![Shot](shot.png)", run: "sleep 0.3; cp next.png shot.png" }, { text: "Here:\n\n![Shot](shot.png)" });
        expect(await s.shown((await s.reopen()).turns)).toEqual(["version 1", "version 2"]);
        expect(readdirSync(toolImagesDir(s.rt().session.path, s.id)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
        await s.engine.stop();
    }
}, 30_000);

test("a turn sent again after a rewind has its own", async () => {
    const s = await setup("native");
    try {
        writeFileSync(s.shot, png(1));
        await s.ask({ text: "![Shot](shot.png)" });
        const t = s.rt().snapshot().turns.find((x) => x.prompt)!;
        const plan = (await s.engine.handle(s.c, "session.rewindPlan", { id: s.id, index: t.prompt!.index })) as { planId: string };
        await s.engine.handle(s.c, "session.rewind", { id: s.id, index: t.prompt!.index, planId: plan.planId, code: false, conversation: true });
        rmSync(s.shot);
        await s.ask({ text: "![Shot](shot.png)" });
        expect(await s.shown((await s.reopen()).turns)).toEqual(["not_found"]);
    } finally {
        await s.engine.stop();
    }
}, 30_000);

test("after its context was compacted midway through a turn", async () => {
    const s = await setup("native");
    try {
        writeFileSync(s.shot, png(1));
        await s.ask({ text: "Looking.", run: "seq 1 5000" }, { text: "", full: true }, { text: "![Shot](shot.png)" });
        expect(s.rt().snapshot().turns.flatMap((t) => t.blocks).some((b) => b.t === "compact")).toBe(true);
        await s.rt()?.picturesKept();
        writeFileSync(s.shot, png(2));
        expect(await s.shown((await s.reopen()).turns)).toEqual(["version 1"]);
    } finally {
        await s.engine.stop();
    }
}, 30_000);

test("an answer that went on past the output limit, its image in what came after", async () => {
    const s = await setup("native");
    try {
        writeFileSync(s.shot, png(1));
        await s.ask({ text: "It starts here, ", cut: true }, { text: "and ends here: ![Shot](shot.png)" });
        await s.rt()?.picturesKept();
        writeFileSync(s.shot, png(2));
        expect(await s.shown((await s.reopen()).turns)).toEqual(["version 1"]);
    } finally {
        await s.engine.stop();
    }
}, 30_000);

test("a prompt put in its place in a terminal doesn't get its images", async () => {
    const s = await setup("native");
    try {
        writeFileSync(s.shot, png(1));
        await s.ask({ text: "![Shot](shot.png)" });
        const path = s.rt().session.path;
        await s.engine.stop();
        // As the terminal does: no GUI log of it.
        const t = Session.load(path);
        t.rewind(0);
        t.push({ role: "user", content: [{ type: "text", text: "another" }], meta: { kind: "prompt" } });
        t.push({ role: "assistant", content: [{ type: "text", text: "![Shot](shot.png)" }], provider: "mock", model: "m", stopReason: "end_turn" });
        t.release();
        await s.rt()?.picturesKept();
        writeFileSync(s.shot, png(2));
        expect(await s.shown((await s.reopen()).turns)).toEqual(["version 2"]);
    } finally {
        await s.engine.stop();
    }
}, 30_000);

test("more than a few in one reply, and one named as an object's own member", async () => {
    const s = await setup("native");
    try {
        const names = ["constructor", "__proto__", ...Array.from({ length: 58 }, (_, i) => `p${i}.png`)];
        for (const [i, n] of names.entries()) writeFileSync(join(s.cwd, n), png(i));
        await s.ask({ text: names.map((n) => `![x](${n})`).join("\n") });
        await s.rt().picturesKept();
        for (const n of names) rmSync(join(s.cwd, n));
        expect(await s.shown((await s.reopen()).turns)).toEqual(names.map((_, i) => `version ${i}`));
    } finally {
        await s.engine.stop();
    }
}, 30_000);

for (const kind of ["native", "cli"] as const) test(`a fork made as the turn ends has its images (${kind})`, async () => {
    const s = await setup(kind);
    try {
        writeFileSync(s.shot, png(1));
        await s.ask({ text: "![Shot](shot.png)" });
        const t = s.rt().snapshot().turns.find((x) => x.prompt)!;
        const fork = (await s.engine.handle(s.c, "session.fork", { id: s.id, index: t.prompt!.index, text: t.prompt!.text, turn: t.id })) as SessionSnapshot;
        rmSync(s.shot);
        expect(await s.shown(fork.turns, fork.state.id)).toEqual(["version 1"]);
    } finally {
        await s.engine.stop();
    }
}, 30_000);

test("a reply given to the turn before while its image is read (a steer taken back) has it", async () => {
    const s = await setup("cli");
    try {
        writeFileSync(s.shot, png(1));
        await s.ask({ text: "one" });
        await s.ask({ text: "two" });
        const rt = s.rt() as any;
        const [a, b] = rt.view.turns.filter((t: Turn) => t.prompt);
        const block = { t: "text", id: "moved", text: "![Shot](shot.png)" };
        rt.op({ op: "block", turnId: b.id, block });
        rt.keepPictures(b.id, "moved");
        rt.op({ op: "block.remove", turnId: b.id, blockId: "moved" });
        rt.op({ op: "block", turnId: a.id, block });
        await rt.picturesKept();
        rmSync(s.shot);
        expect(await s.shown((await s.reopen()).turns)).toEqual(["version 1"]);
    } finally {
        await s.engine.stop();
    }
}, 30_000);

test("the log read again forgets a rewound reply's images as it did the first time", () => {
    const file = join(tempDir("reply-images-log-"), "s.jsonl");
    const log = new UiLog(file, "s");
    const images = { "shot.png": `${"a".repeat(24)}.png` };
    log.write({ t: "turn", seg: 0, index: 0, at: 1 });
    log.write({ t: "pictures", seg: 0, index: 1, reply: "r", images });
    log.write({ t: "turn", seg: 0, index: 0, at: 2 });
    log.write({ t: "turn", seg: 1, index: 0, at: 3 });
    log.write({ t: "pictures", seg: 1, index: 1, reply: "r", images });
    expect([...log.pictures.keys()]).toEqual(["1:1"]);
    log.lighten();
    expect([...log.full().pictures.keys()]).toEqual(["1:1"]);
});

test("a fork doesn't take the images of a reply another prompt took the place of", () => {
    const dir = tempDir("reply-images-fork-");
    const from = join(dir, "a.jsonl"), to = join(dir, "b.jsonl");
    const keys = ["a", "b"].map((c) => `${c.repeat(24)}.png`);
    mkdirSync(toolImagesDir(from, "a"), { recursive: true });
    for (const k of keys) writeFileSync(join(toolImagesDir(from, "a"), k), png(1));
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
    const log = new UiLog(from, "a");
    const step = (index: number, prompt: string, key: string) => log.write({ t: "step", seg: 0, index, prompt, block: { t: "text", id: `b${index}`, text: "![x](x.png)", images: { "x.png": key } }, after: null });
    step(0, promptKey(user("first")), keys[0]!);
    step(1, promptKey(user("discarded")), keys[1]!);
    forkUiLog({ file: from, id: "a" }, { file: to, id: "b" }, { source: log, segments: [{ messages: [user("first"), user("another")] }] });
    expect(readdirSync(toolImagesDir(to, "b"))).toEqual([keys[0]!]);
});

test("one read too late, its session let go of, makes no folder", async () => {
    const cwd = tempDir("reply-images-late-");
    const dir = join(cwd, "kept");
    writeFileSync(join(cwd, "shot.png"), png(1));
    expect(await keepImageFile(dir, "shot.png", cwd, () => false)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
});

test("the local images a reply names, as its page has them", () => {
    expect(imageFiles("a ![x](a.png) and ![y](</tmp/b c.webp>)\n\n| t |\n|---|\n| ![z](c.jpg) |\n\n- ![x](a.png)\n\n```\n![no](d.png)\n```\n![w](https://example.com/e.png)")).toEqual(["a.png", "/tmp/b c.webp", "c.jpg"]);
    expect(imageFiles("no images [link](a.png)")).toEqual([]);
});
