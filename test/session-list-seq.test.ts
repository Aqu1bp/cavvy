// The lists a window keeps and the changes to them are numbered (src/server/engine.ts listSeq): a window that hears a
// change while a list is on its way can tell whether the list has it (gui/src/lib/list-changes.ts).

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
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

type Lists = { sessions: SessionSummary[]; archived: SessionSummary[]; seq: number };
const listEvents = (events: ServerEvent[]) => events.filter((e): e is Extract<ServerEvent, { type: "sessions.upsert" | "sessions.remove" }> => e.type === "sessions.upsert" || e.type === "sessions.remove");

test("each change to the session list is numbered in the order it's sent, and the lists say the last one before them", async () => {
    const engine = new Engine({ unloadAfterMs: 60_000 });
    const events: ServerEvent[] = [];
    const c = { subs: new Set<string>(), send: (e: ServerEvent) => void events.push(e) };
    engine.clients.add(c);
    const id = ((await engine.handle(c, "session.create", { cwd: createDemoProject(tempDir("cavvy-seq-proj-"), { git: false }) })) as SessionSnapshot).state.id;
    const rt = engine.runtimes.get(id)!;
    await engine.handle(c, "session.send", { id, text: "first prompt" });
    for (let i = 0; i < 200 && !(rt.idle && rt.session.messages.length >= 2); i++) await Bun.sleep(25);
    expect(rt.idle).toBe(true);

    const heard = listEvents(events);
    // It started and ended a turn: told at least as working and as idle.
    expect(heard.some((e) => e.type === "sessions.upsert" && e.session.status === "running")).toBe(true);
    const seqs = heard.map((e) => e.seq);
    expect(seqs.every((n) => typeof n === "number")).toBe(true);
    expect(seqs).toEqual([...seqs].sort((a, b) => a! - b!));
    expect(new Set(seqs).size).toBe(seqs.length);

    const lists = (await engine.handle(c, "sessions.lists", {})) as Lists;
    expect(lists.seq).toBe(seqs.at(-1)!);
    expect(lists.sessions.find((s) => s.id === id)?.status).toBe("idle");
    expect(lists.archived).toEqual([]);

    // A change after the lists has a later number.
    const before = events.length;
    await engine.handle(c, "session.rename", { id, title: "renamed" });
    const later = listEvents(events.slice(before));
    expect(later.length).toBeGreaterThan(0);
    for (const e of later) expect(e.seq!).toBeGreaterThan(lists.seq);
    await engine.stop();
});
