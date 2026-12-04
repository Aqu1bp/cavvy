// Read and unread kept by the machine a session is on (src/server/engine.ts noteSeen): a window showing a session
// sees what it has to see, for every window, and a turn that ends while it's shown is seen too.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { startMockLlm } = await import("../scripts/mock-llm");
const { createDemoProject } = await import("../scripts/demo-project");
import type { ServerEvent, SessionSnapshot, SessionSummary } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));

afterAll(() => {
    mock.stop();
    iso.cleanup();
});

const unread = (s: SessionSummary | undefined) => s !== undefined && s.status !== "running" && s.seenAt !== undefined && s.updatedAt > s.seenAt + 1500;
const stored = () => (JSON.parse(readFileSync(join(iso.home, "gui.json"), "utf-8")) as { seen?: Record<string, number> }).seen ?? {};

test("a window showing a session sees it for every window; a turn that ends out of sight is unread, one that ends in sight isn't", async () => {
    const engine = new Engine({ unloadAfterMs: 60_000 });
    const mine: ServerEvent[] = [];
    const other: ServerEvent[] = [];
    const a = { subs: new Set<string>(), send: (e: ServerEvent) => void mine.push(e) };
    const b = { subs: new Set<string>(), send: (e: ServerEvent) => void other.push(e) };
    engine.clients.add(a);
    engine.clients.add(b);
    const id = ((await engine.handle(a, "session.create", { cwd: createDemoProject(tempDir("cavvy-seen-proj-"), { git: false }) })) as SessionSnapshot).state.id;
    const rt = engine.runtimes.get(id)!;
    const turn = async (text: string) => {
        await engine.handle(a, "session.send", { id, text });
        for (let i = 0; i < 200 && !(rt.idle && rt.session.messages.length >= 2); i++) await Bun.sleep(25);
        // Its file's time can come a moment after the turn ends.
        await Bun.sleep(1600);
        expect(rt.idle).toBe(true);
    };
    const row = () => ((engine as unknown as { summaryOf(r: unknown): SessionSummary }).summaryOf(rt));
    const heardByOther = () => other.filter((e): e is Extract<ServerEvent, { type: "sessions.upsert" }> => e.type === "sessions.upsert" && e.session.id === id).at(-1)?.session;

    // Out of sight: its first turn ends unread (seen as of its start), for every window.
    await turn("first prompt");
    expect(row().seenAt).toBeLessThan(row().updatedAt);
    expect(unread(row())).toBe(true);
    expect(unread(heardByOther())).toBe(true);
    // Shown in window a: seen, and window b hears so.
    await engine.handle(a, "session.shown", { id });
    expect(row().seenAt).toBeGreaterThanOrEqual(row().updatedAt);
    expect(unread(heardByOther())).toBe(false);
    expect(heardByOther()?.seenAt).toBe(row().seenAt);
    expect(stored()[id]).toBe(row().seenAt!);
    // A turn that ends while it's shown is seen (past the slack a row's time has: SessionSummary.seenAt).
    await Bun.sleep(1600);
    await turn("second prompt");
    expect(unread(row())).toBe(false);
    expect(unread(heardByOther())).toBe(false);
    // Hidden (no session on screen): the next turn's end is unread, for both windows.
    await engine.handle(a, "session.shown", {});
    await turn("third prompt");
    expect(unread(row())).toBe(true);
    // Shown by a window before it's open (as a window goes to a session): seen once it opens, for every window.
    await engine.stop();
    const again = new Engine({ unloadAfterMs: 60_000 });
    const heard: ServerEvent[] = [];
    const c = { subs: new Set<string>(), send: () => {} };
    const d = { subs: new Set<string>(), send: (e: ServerEvent) => void heard.push(e) };
    again.clients.add(c);
    again.clients.add(d);
    expect(again.runtimes.has(id)).toBe(false);
    await again.handle(c, "session.shown", { id });
    await again.handle(c, "session.open", { id });
    const told = heard.filter((e): e is Extract<ServerEvent, { type: "sessions.upsert" }> => e.type === "sessions.upsert" && e.session.id === id).at(-1)?.session;
    expect(told?.seenAt).toBeGreaterThanOrEqual(told!.updatedAt);
    // Shown where it can't be read (under Settings, its transcript not in yet): not seen.
    const before = stored()[id];
    await again.handle(c, "session.shown", { id, reading: [] });
    await Bun.sleep(1600);
    await again.handle(c, "session.send", { id, text: "fourth prompt" });
    const rt2 = again.runtimes.get(id)!;
    for (let i = 0; i < 200 && !(rt2.idle && rt2.session.messages.length >= 8); i++) await Bun.sleep(25);
    await Bun.sleep(1600);
    expect(stored()[id]).toBe(before!);
    await again.handle(c, "session.shown", { id, reading: [id] });
    expect(stored()[id]).toBeGreaterThan(before!);
    // Deleted, then brought back: read as it was.
    const seen = stored()[id];
    await again.handle(c, "session.delete", { id });
    await again.handle(c, "session.restore", { id });
    expect(stored()[id]).toBe(seen!);
    await again.stop();
}, 60_000);

test("both panes of a split are seen, the one in focus and the other", async () => {
    const engine = new Engine({ unloadAfterMs: 60_000 });
    const c = { subs: new Set<string>(), send: () => {} };
    engine.clients.add(c);
    const make = async () => ((await engine.handle(c, "session.create", { cwd: createDemoProject(tempDir("cavvy-seen-split-"), { git: false }) })) as SessionSnapshot).state.id;
    const [left, right] = [await make(), await make()];
    for (const id of [left, right]) {
        const rt = engine.runtimes.get(id)!;
        await engine.handle(c, "session.send", { id, text: "a prompt" });
        for (let i = 0; i < 200 && !(rt.idle && rt.session.messages.length >= 2); i++) await Bun.sleep(25);
    }
    await Bun.sleep(1600);
    const row = (id: string) => (engine as unknown as { summaryOf(r: unknown): SessionSummary }).summaryOf(engine.runtimes.get(id)!);
    expect([unread(row(left)), unread(row(right))]).toEqual([true, true]);
    await engine.handle(c, "session.shown", { id: left, reading: [left, right] });
    expect([unread(row(left)), unread(row(right))]).toEqual([false, false]);
    await engine.stop();
}, 60_000);
