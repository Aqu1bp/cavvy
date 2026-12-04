// Text handed back to a session's composer (a steer the turn didn't take, queued messages an interrupt kept from going)
// is kept for a client that asked for it (feature "session.drafts.kept") until one takes it: a phone that closes
// sessions to save memory gets it the next time it opens the session. A client that doesn't ask is sent what it was before.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { startMockLlm } = await import("../scripts/mock-llm");
const { createDemoProject } = await import("../scripts/demo-project");
import type { HelloResult, ServerEvent, SessionSnapshot } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));

afterAll(() => {
    mock.stop();
    iso.cleanup();
});

type Draft = Extract<ServerEvent, { type: "draft" }>;
type Engine = InstanceType<typeof Engine>;
/** What Engine.draft is handed: only its id is read. */
const rtOf = (id: string) => ({ id }) as unknown as Parameters<Engine["draft"]>[0];

function client(engine: Engine) {
    const events: ServerEvent[] = [];
    const c = { subs: new Set<string>(), send: (e: ServerEvent) => void events.push(e) };
    engine.clients.add(c);
    const drafts = (id: string) => events.filter((e): e is Draft => e.type === "draft" && e.sessionId === id);
    return { c, events, drafts, call: (method: string, params: Record<string, unknown> = {}) => engine.handle(c, method, params) };
}

/** One that asked for drafts to be kept. */
async function keeper(engine: Engine) {
    const k = client(engine);
    await k.call("hello", { client: "phone", features: ["session.drafts.kept"] });
    return k;
}

const until = async (ok: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!ok()) {
        if (Date.now() > end) throw new Error("timed out");
        await Bun.sleep(10);
    }
};

async function withSession(fn: (engine: Engine, id: string) => Promise<void>) {
    const engine = new Engine({ unloadAfterMs: 50 });
    try {
        const maker = client(engine);
        const snap = (await maker.call("session.create", { cwd: createDemoProject(tempDir("cavvy-kept-drafts-"), { git: false }) })) as SessionSnapshot;
        const id = snap.state.id;
        // Something said in it, so it's on disk to open again.
        await maker.call("session.send", { id, text: "hello" });
        const rt = engine.runtimes.get(id)!;
        await until(() => !rt.snapshot().state.busy && rt.session.messageCount > 0);
        // No window has it open: as on a phone that closed it. Let go of once idle (unloadAfterMs).
        await maker.call("session.close", { id });
        engine.clients.delete(maker.c);
        await until(() => !engine.runtimes.has(id));
        await fn(engine, id);
    } finally {
        await engine.stop();
    }
}


describe("drafts handed back are kept", () => {
    test("hello says the server has it, and takes a client's ask", async () => {
        const engine = new Engine();
        try {
            const k = client(engine);
            const hello = (await k.call("hello", { features: ["session.drafts.kept", "no.such.feature"] })) as HelloResult;
            expect(hello.features).toContain("session.drafts.kept");
            expect([...k.c.features!]).toEqual(["session.drafts.kept"]);
        } finally {
            await engine.stop();
        }
    });

    test("one for a session no client holds is sent when a client that keeps drafts opens it, until one takes it", async () => {
        await withSession(async (engine, id) => {
            engine.draft(rtOf(id), "and also this", undefined, true);
            const phone = await keeper(engine);
            await phone.call("session.open", { id });
            const [sent, ...more] = phone.drafts(id);
            expect(more).toEqual([]);
            expect(sent).toMatchObject({ text: "and also this", after: true });
            expect(sent!.draftId).toBeString();
            // Closed again before it took it (the phone let it go to save memory): it's sent again on the next open.
            await phone.call("session.close", { id });
            await phone.call("session.open", { id });
            expect(phone.drafts(id).map((d) => d.draftId)).toEqual([sent!.draftId, sent!.draftId]);
            // Taken: not sent again, to this client or another; taking it twice is nothing.
            await phone.call("session.draftTaken", { id, draftId: sent!.draftId });
            expect(await phone.call("session.draftTaken", { id, draftId: sent!.draftId })).toBeNull();
            await phone.call("session.close", { id });
            await phone.call("session.open", { id });
            const other = await keeper(engine);
            await other.call("session.open", { id });
            expect(phone.drafts(id)).toHaveLength(2);
            expect(other.drafts(id)).toEqual([]);
        });
    });

    test("each hand-back is its own: taking one leaves the other", async () => {
        await withSession(async (engine, id) => {
            const rt = rtOf(id);
            engine.draft(rt, "first");
            engine.draft(rt, "", [{ type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" }]);
            // Nothing in it at all: nothing kept.
            engine.draft(rt, "  ");
            const phone = await keeper(engine);
            await phone.call("session.open", { id });
            const [first, image] = phone.drafts(id);
            expect(phone.drafts(id)).toHaveLength(2);
            expect(first!.text).toBe("first");
            expect(image!.images).toEqual([{ mediaType: "image/png", data: "iVBORw0KGgo=" }]);
            await phone.call("session.draftTaken", { id, draftId: first!.draftId });
            const again = await keeper(engine);
            await again.call("session.open", { id });
            expect(again.drafts(id).map((d) => d.draftId)).toEqual([image!.draftId]);
        });
    });

    test("queued messages an interrupt hands back while no client has the session open survive its closing", async () => {
        await withSession(async (engine, id) => {
            const phone = await keeper(engine);
            await phone.call("session.open", { id });
            await phone.call("session.send", { id, text: "demo" });
            const rt = engine.runtimes.get(id)!;
            await until(() => rt.snapshot().state.interactions.length > 0);
            await phone.call("session.send", { id, text: "and also this" });
            await until(() => rt.snapshot().state.queued.length === 1);
            await phone.call("session.close", { id });
            await phone.call("session.interrupt", { id });
            // Let go of once idle (unloadAfterMs): opened again, read from its file.
            await until(() => !engine.runtimes.has(id));
            expect(phone.drafts(id)).toEqual([]);
            await phone.call("session.open", { id });
            expect(phone.drafts(id).map((d) => d.text)).toEqual(["and also this"]);
        });
    }, 20_000);

    test("one handed back to a client that keeps drafts with the session open carries the id it takes it by", async () => {
        await withSession(async (engine, id) => {
            const phone = await keeper(engine);
            await phone.call("session.open", { id });
            engine.draft(rtOf(id), "steer");
            const [live] = phone.drafts(id);
            expect(live!.draftId).toBeString();
            // Reopened before it took it (a reconnect): the same one, which it already has.
            await phone.call("session.open", { id });
            expect(phone.drafts(id).map((d) => d.draftId)).toEqual([live!.draftId, live!.draftId]);
        });
    });

    test("a client that didn't ask is sent what it was before, and holding it, nothing is kept", async () => {
        await withSession(async (engine, id) => {
            const desktop = client(engine);
            const hello = (await desktop.call("hello", { client: "desktop" })) as HelloResult;
            expect(hello.features).toContain("session.drafts.kept");
            await desktop.call("session.open", { id });
            const phone = await keeper(engine);
            await phone.call("session.open", { id });
            engine.draft(rtOf(id), "steer", undefined, true);
            expect(desktop.drafts(id)).toEqual([{ type: "draft", sessionId: id, text: "steer", after: true }]);
            // The desktop has it in its box: the phone is sent it as any window is, with nothing to take.
            expect(phone.drafts(id)).toEqual([{ type: "draft", sessionId: id, text: "steer", after: true }]);
            await phone.call("session.close", { id });
            await phone.call("session.open", { id });
            expect(phone.drafts(id)).toHaveLength(1);
            // The desktop opening a session with one kept isn't sent it again, nor later.
            await desktop.call("session.close", { id });
            await phone.call("session.close", { id });
            // Handed back with no window on it (the runtime as it was: only its id is used).
            engine.draft(rtOf(id), "kept");
            await desktop.call("session.open", { id });
            expect(desktop.drafts(id).map((d) => d.text)).toEqual(["steer"]);
            // Still kept for the phone.
            await desktop.call("session.close", { id });
            await phone.call("session.open", { id });
            expect(phone.drafts(id).map((d) => d.text)).toContain("kept");
        });
    });

    test("a draft over the limit by itself is sent, not kept, and pushes out none kept before it", async () => {
        await withSession(async (engine, id) => {
            engine.draft(rtOf(id), "small");
            const phone = await keeper(engine);
            await phone.call("session.open", { id });
            engine.draft(rtOf(id), "x".repeat(64 * 1024 * 1024 + 1));
            const live = phone.drafts(id).at(-1)!;
            expect(live.text.length).toBe(64 * 1024 * 1024 + 1);
            expect(live.draftId).toBeUndefined();
            expect((engine as unknown as { keptDrafts: { text: string }[] }).keptDrafts.map((d) => d.text)).toEqual(["small"]);
        });
    });

    test("a session deleted takes its kept drafts with it", async () => {
        await withSession(async (engine, id) => {
            engine.draft(rtOf(id), "gone with it");
            const phone = await keeper(engine);
            await phone.call("session.delete", { id });
            await expect(phone.call("session.open", { id })).rejects.toThrow();
            expect(phone.drafts(id)).toEqual([]);
            expect((engine as unknown as { keptDrafts: unknown[] }).keptDrafts).toEqual([]);
        });
    });
});
