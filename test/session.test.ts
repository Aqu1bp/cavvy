import { afterAll, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import * as fs from "fs";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { isolate, tempDir, FAKE } from "./helpers/isolate";

const iso = isolate();
const { Session, savingRetry } = await import("../src/agent/session");
const { listSessions, findSession } = await import("../src/agent/session-list");
const { takeOver } = await import("../src/agent/session-lock");
const { UiLog } = await import("../src/server/history");
const { registerSecret, unregisterSecret } = await import("../src/util/redact");
const { projectStateDir } = await import("../src/config/paths");
import type { AssistantMessage, Message, UserMessage } from "../src/providers/types";

const PROJECTS = tempDir("cavvy-proj-");
const realAppend = fs.appendFileSync;
afterAll(() => {
    rmSync(PROJECTS, { recursive: true, force: true });
    iso.cleanup();
});

let n = 0;
/** A distinct (non-existent) project path per test, so session dirs don't mix. */
const project = () => join(PROJECTS, `p${++n}`);

const user = (text: string, extra: Partial<UserMessage> = {}): UserMessage => ({ role: "user", content: [{ type: "text", text }], meta: { kind: "prompt" }, ...extra });
const assistant = (text: string, calls: { id: string; name: string }[] = []): AssistantMessage => ({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "text", text }, ...calls.map((c) => ({ type: "tool_call" as const, id: c.id, name: c.name, input: { path: "x" } }))],
    stopReason: calls.length ? "tool_use" : "end_turn",
});

function lines(file: string): any[] {
    return readFileSync(file, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
}

describe("Session persistence", () => {
    test("a message withdrawn from the middle (a steer never taken) is gone when read back; what came after, its notices and a backend's place move back one", () => {
        const s = Session.create(project());
        s.push(user("start"));
        s.push(user("and then deploy"));
        s.push(assistant("still working"));
        s.recordNotice("warn", "after it");
        s.setBackendSession("claude-code", "cli-1", 3);
        const kept = s.messages[2];
        s.withdraw(1);
        expect(s.messages.map((m) => (m.content[0] as { text: string }).text)).toEqual(["start", "still working"]);
        expect(s.messages[1]).toBe(kept!);
        expect(s.notices.map((x) => [x.text, x.index])).toEqual([["after it", 2]]);
        expect(s.backends.get("claude-code")).toMatchObject({ id: "cli-1", synced: 2 });
        s.release();
        const again = Session.load(s.path, { persist: false });
        expect(JSON.stringify(again.messages)).not.toContain("and then deploy");
        expect(again.messages).toHaveLength(2);
        expect(again.notices.map((x) => [x.text, x.index])).toEqual([["after it", 2]]);
        expect(again.backends.get("claude-code")).toMatchObject({ id: "cli-1", synced: 2 });
    });

    test("a withdrawal cut short anywhere (a partial append) reads back as the history before it, or after it: never short", () => {
        const shapes = new Set<string>();
        for (const share of [0.1, 0.5, 0.9, 1]) {
            const s = Session.create(project());
            s.push(user("start"));
            s.push(user("and then deploy"));
            s.push(assistant("still working"));
            s.push(user("next one"));
            // The withdrawal's append writes only its first bytes (a full disk), then fails.
            const spy = spyOn(fs, "appendFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
                const text = String(data);
                const cut = Math.floor(text.length * share);
                realAppend(file, text.slice(0, cut), opts);
                if (cut < text.length) throw new Error("ENOSPC");
            }) as typeof fs.appendFileSync);
            try {
                s.withdraw(1);
            } finally {
                spy.mockRestore();
            }
            s.release();
            const said = Session.load(s.path, { persist: false }).messages.map((m) => (m.content[0] as { text: string }).text);
            shapes.add(said.join(" | "));
            expect([["start", "and then deploy", "still working", "next one"], ["start", "still working", "next one"]]).toContainEqual(said);
        }
        // Whole, it's the history after it.
        expect(shapes).toContain("start | still working | next one");
    });

    test("what a full disk kept from being saved is saved with the next write that works: in order, none twice, and it says so", () => {
        const s = Session.create(project());
        const told: (string | undefined)[] = [];
        s.onSaving = (e) => told.push(e?.message);
        s.push(user("before"));
        // Full: each append writes a few bytes, then fails.
        const spy = spyOn(fs, "appendFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
            realAppend(file, String(data).slice(0, 7), opts);
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }) as typeof fs.appendFileSync);
        try {
            s.push(assistant("while full 1"));
            s.push(user("while full 2"));
            s.push(assistant("while full 3"));
        } finally {
            spy.mockRestore();
        }
        expect(told).toEqual(["ENOSPC: no space left on device"]);
        // What waits would be lost by quitting now (server.unsaved).
        expect(s.unsaved).toBe(true);
        // Room again: the next write takes what waited, then itself.
        s.push(user("after"));
        expect(told).toEqual(["ENOSPC: no space left on device", undefined]);
        expect(s.unsaved).toBe(false);
        s.release();
        const said = Session.load(s.path, { persist: false }).messages.map((m) => (m.content[0] as { text: string }).text);
        expect(said).toEqual(["before", "while full 1", "while full 2", "while full 3", "after"]);
    });

    /** A disk that's full until `room()`: each append writes a few bytes, then fails. */
    function fullDisk() {
        const spy = spyOn(fs, "appendFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
            realAppend(file, String(data).slice(0, 7), opts);
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }) as typeof fs.appendFileSync);
        return { room: () => spy.mockRestore() };
    }
    const said = (path: string) => Session.load(path, { persist: false }).messages.map((m) => (m.content[0] as { text: string }).text);

    test("a new session whose first message a full disk kept from being saved is saved once there's room, whole", async () => {
        const was = savingRetry.ms;
        savingRetry.ms = 50;
        onTestFinished(() => void (savingRetry.ms = was));
        const s = Session.create(project());
        const told: (string | undefined)[] = [];
        s.onSaving = (e) => told.push(e?.message);
        s.setTitle("Kept back");
        const disk = fullDisk();
        try {
            s.push(user("the first"));
            // Nothing half made is left for the next try to go on from.
            expect(fs.existsSync(s.path)).toBe(false);
        } finally {
            disk.room();
        }
        for (let i = 0; i < 80 && told.length < 2; i++) await Bun.sleep(25);
        expect(told).toEqual(["ENOSPC: no space left on device", undefined]);
        expect(s.unsaved).toBe(false);
        expect(said(s.path)).toEqual(["the first"]);
        const back = Session.load(s.path, { persist: false });
        expect([back.meta.id, back.title]).toEqual([s.meta.id, "Kept back"]);
        s.release();
    });

    test("a session is saved where the file's permissions can't be set (some drives have none)", () => {
        const refused = spyOn(fs, "chmodSync").mockImplementation(() => {
            throw Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" });
        });
        const s = Session.create(project());
        const told: (string | undefined)[] = [];
        s.onSaving = (e) => told.push(e?.message);
        try {
            s.push(user("the first"));
            s.push(assistant("the second"));
        } finally {
            refused.mockRestore();
        }
        s.release();
        expect([said(s.path), told, s.unsaved]).toEqual([["the first", "the second"], [], false]);
    });

    test("what a full disk kept from being saved is saved once there's room, with nothing more written", async () => {
        const was = savingRetry.ms;
        savingRetry.ms = 50;
        onTestFinished(() => void (savingRetry.ms = was));
        const s = Session.create(project());
        const told: (string | undefined)[] = [];
        s.onSaving = (e) => told.push(e?.message);
        s.push(user("before"));
        const disk = fullDisk();
        try {
            s.push(assistant("while full"));
        } finally {
            disk.room();
        }
        // Idle from here: it's tried again on its own.
        for (let i = 0; i < 80 && told.length < 2; i++) await Bun.sleep(25);
        expect(told).toEqual(["ENOSPC: no space left on device", undefined]);
        expect(said(s.path)).toEqual(["before", "while full"]);
        s.release();
    });

    test("what a full disk kept from being saved is saved as the session is let go, if there's room by then", () => {
        const s = Session.create(project());
        s.push(user("before"));
        const disk = fullDisk();
        try {
            s.push(assistant("while full"));
        } finally {
            disk.room();
        }
        s.release();
        expect(said(s.path)).toEqual(["before", "while full"]);
    });

    test("a Claude Code session's steps a full disk kept from its GUI log are written once there's room, in order", () => {
        const s = Session.create(project());
        s.push(user("go"));
        const ui = new UiLog(s.path, s.meta.id, false);
        const step = (id: string) => ({ t: "step" as const, seg: 0, index: 0, prompt: "go", block: { t: "text" as const, id, text: id } });
        ui.write(step("one"));
        const disk = fullDisk();
        try {
            ui.write(step("two"));
            ui.write(step("three"));
        } finally {
            disk.room();
        }
        // Let go of with nothing more to write: what waited goes now.
        ui.close();
        s.release();
        const again = new UiLog(s.path, s.meta.id, true);
        expect(again.steps.get("0:0")?.blocks.map((b) => (b as { id: string }).id)).toEqual(["one", "two", "three"]);
    });

    test("background tasks are kept as bgtask lines: the last for an id wins, bad ones are skipped, and a fork doesn't take them", () => {
        const s = Session.create(project());
        s.push(user("hi"));
        const task = { id: "task-1", provider: "claude-code", kind: "agent" as const, label: "Map auth", toolUseId: "toolu_1", startedAt: 5, status: "running" as const, stoppable: true };
        s.recordBackgroundTask(task);
        s.recordBackgroundTask({ id: "bash_1", provider: "cavvy", kind: "shell", label: "npm run dev", startedAt: 6, status: "running", stoppable: true });
        s.recordBackgroundTask({ ...task, status: "done", endedAt: 9 });
        appendFileSync(s.path, JSON.stringify({ t: "bgtask", task: { id: "bad", kind: "nonsense" } }) + "\n");
        expect(lines(s.path).filter((l) => l.t === "bgtask")).toHaveLength(4);
        const back = Session.load(s.path);
        expect([...back.backgroundTasks.values()]).toEqual([
            { ...task, status: "done", endedAt: 9 },
            { id: "bash_1", provider: "cavvy", kind: "shell", label: "npm run dev", startedAt: 6, status: "running", stoppable: true },
        ]);
        const fork = back.fork({ persist: false });
        expect(fork.backgroundTasks.size).toBe(0);
        back.release();
    });

    test("SessionBackground.ranAfter: a sub-agent or workflow that began by a time and went on past it, in this sitting or by the log; never a shell", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const task = (id: string, kind: string, startedAt: number, status: string, endedAt?: number) => ({ id, provider: "claude-code", kind, label: id, startedAt, status, stoppable: true, ...(endedAt === undefined ? {} : { endedAt }) }) as any;
        const bg = new SessionBackground(undefined, () => 100);
        expect(bg.ranAfter(50)).toBe(false);
        bg.report(task("a", "agent", 10, "running"));
        // Running still; one that began later wasn't yet.
        expect([bg.ranAfter(50), bg.ranAfter(5)]).toEqual([true, false]);
        bg.report(task("a", "agent", 10, "done", 60));
        expect([bg.ranAfter(50), bg.ranAfter(60), bg.ranAfter(70)]).toEqual([true, false, false]);
        bg.report(task("w", "workflow", 65, "running"));
        expect(bg.ranAfter(70)).toBe(true);
        // A shell or a monitor runs for as long as it likes: edits made by hand meanwhile aren't its work.
        const shells = new SessionBackground(undefined, () => 100);
        shells.report(task("s", "shell", 10, "running"));
        shells.report(task("m", "monitor", 10, "running"));
        expect(shells.ranAfter(50, { shells: new Map([["bash_1", { id: "bash_1", command: "npm run dev", startedAt: 10, exitCode: null } as any]]) })).toBe(false);
        // Opened again: by what the log has (one running as Cavvy quit, one that had ended).
        const log = (tasks: any[]) => ({ backgroundTasks: new Map(tasks.map((t) => [t.id, t])), recordBackgroundTask() {} });
        expect(new SessionBackground(log([task("a", "agent", 10, "running")]), () => 100).ranAfter(50)).toBe(true);
        expect(new SessionBackground(log([task("a", "agent", 10, "done", 60)]), () => 100).ranAfter(50)).toBe(true);
        expect(new SessionBackground(log([task("a", "agent", 10, "done", 40)]), () => 100).ranAfter(50)).toBe(false);
    });

    test("SessionBackground.sync says what ended on its own once, not the user's stops, and keeps the finished ones until cleared", async () => {
        const { SessionBackground, endedText } = await import("../src/agent/background");
        const bg = new SessionBackground(undefined, () => 100);
        const shells = new Map<string, any>([
            ["bash_1", { id: "bash_1", command: "npm test", startedAt: 10, exitCode: null }],
            ["bash_2", { id: "bash_2", command: "npm run dev", startedAt: 20, exitCode: null }],
        ]);
        expect(bg.sync({ shells })).toEqual([]);
        bg.stoppedByUser(["bash_2"]);
        shells.get("bash_1").exitCode = 0;
        shells.get("bash_2").exitCode = 143;
        const news = bg.sync({ shells });
        expect(news.map((t) => [t.id, t.status])).toEqual([["bash_1", "done"]]);
        expect(endedText({ ...news[0]!, endedAt: 135_010 })).toBe("Background command finished: npm test (2m 15s)");
        expect(bg.sync({ shells })).toEqual([]);
        // Killed by the user: stopped, not failed.
        expect(bg.shown({ shells }).map((t) => [t.id, t.status])).toEqual([["bash_1", "done"], ["bash_2", "stopped"]]);
        bg.clearEnded();
        expect(bg.shown({ shells })).toEqual([]);
        // A delegated task a call waits on is the turn's own work: not listed.
        const delegated = [{ id: "task-1", description: "Review", agent: "explore", model: "gemini:g", writes: false, status: "running", startedAt: 1, delivered: false, foreground: 1, settled: Promise.resolve(), controller: new AbortController() }] as any;
        expect(bg.list({ delegated })).toEqual([]);
        delegated[0].foreground = 0;
        expect(bg.list({ delegated }).map((t) => t.id)).toEqual(["task-1"]);
    });

    test("the user's stop of task-1 doesn't cover a later task-1 (ids start again with a rebuilt Agent): its failure is shown and is news (#282 review round 3)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const bg = new SessionBackground(undefined, () => 100);
        const task = (startedAt: number, status: string) => ({ id: "task-1", description: "Review", agent: "explore", model: "gemini:g", writes: false, status, startedAt, delivered: false, settled: Promise.resolve(), controller: new AbortController() }) as any;
        bg.sync({ delegated: [task(1, "running")] });
        bg.stoppedByUser(["task-1"]);
        expect(bg.sync({ delegated: [task(1, "failed")] })).toEqual([]);
        expect(bg.list({ delegated: [task(1, "failed")] }).map((t) => t.status)).toEqual(["stopped"]);
        // The Agent is rebuilt (a settings change): its first delegated task is task-1 again, and it fails on its own.
        expect(bg.sync({ delegated: [task(50, "running")] })).toEqual([]);
        expect(bg.list({ delegated: [task(50, "failed")] }).map((t) => t.status)).toEqual(["failed"]);
        expect(bg.sync({ delegated: [task(50, "failed")] }).map((t) => [t.id, t.startedAt, t.status])).toEqual([["task-1", 50, "failed"]]);
    });

    test("a stop answered 'ended' (the task had ended on its own first) leaves its outcome and its news (#282 review round 3)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const bg = new SessionBackground(undefined, () => 100);
        const shells = new Map<string, any>([["bash_1", { id: "bash_1", command: "npm test", startedAt: 10, exitCode: null }]]);
        bg.sync({ shells });
        // It fails between looks; the user's Stop of it (from a list a moment old) finds it ended.
        shells.get("bash_1").exitCode = 1;
        expect(await bg.userStop(["bash_1"], async () => ({ bash_1: "ended" }))).toEqual({ bash_1: "ended" });
        expect(bg.sync({ shells }).map((t) => [t.id, t.status])).toEqual([["bash_1", "failed"]]);
        expect(bg.shown({ shells }).map((t) => [t.id, t.status])).toEqual([["bash_1", "failed"]]);
        // Ended while the stop was pending (seen by a look then): the same.
        const bg2 = new SessionBackground(undefined, () => 100);
        shells.get("bash_1").exitCode = null;
        bg2.sync({ shells });
        const news: string[] = [];
        await bg2.userStop(["bash_1"], async () => {
            shells.get("bash_1").exitCode = 1;
            news.push(...bg2.sync({ shells }).map((t) => t.status));
            return { bash_1: "ended" };
        });
        expect(news).toEqual([]);
        expect(bg2.sync({ shells }).map((t) => [t.id, t.status])).toEqual([["bash_1", "failed"]]);
    });

    test("a task said done, then failed, while the user's stop is pending: a refused stop lets the failure go as news, not the done (#282 review round 3, Astra P2)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const bg = new SessionBackground(undefined, () => 100);
        const t = { id: "cli-1", provider: "fake-cli", kind: "agent" as const, label: "Map auth", startedAt: 5, status: "running" as const, stoppable: true };
        bg.report(t);
        bg.sync();
        await bg.userStop(["cli-1"], async () => {
            bg.report({ ...t, status: "done" });
            expect(bg.sync()).toEqual([]);
            bg.report({ ...t, status: "failed" });
            expect(bg.sync()).toEqual([]);
            return { "cli-1": "failed" };
        });
        expect(bg.sync().map((x) => [x.id, x.status])).toEqual([["cli-1", "failed"]]);
        expect(bg.shown().map((x) => [x.id, x.status])).toEqual([["cli-1", "failed"]]);
    });

    test("Clear finished while the user's stop is pending: a revision of the held end still decides what's told (#282 review round 4, Astra 2)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const bg = new SessionBackground(undefined, () => 100);
        const t = { id: "cli-1", provider: "fake-cli", kind: "agent" as const, label: "Map auth", startedAt: 5, status: "running" as const, stoppable: true };
        bg.report(t);
        bg.sync();
        for (const answer of ["ended", "failed"] as const) {
            const b = new SessionBackground(undefined, () => 100);
            b.report(t);
            b.sync();
            await b.userStop(["cli-1"], async () => {
                b.report({ ...t, status: "done" });
                expect(b.sync()).toEqual([]);
                b.clearEnded();
                b.report({ ...t, status: "failed" });
                expect(b.sync()).toEqual([]);
                return { "cli-1": answer };
            });
            expect(b.sync().map((x) => [x.id, x.status])).toEqual([["cli-1", "failed"]]);
        }
    });

    test("a revision while the user's stop is pending, of an end told before the stop (a Stop from a list a moment old): held, then told (#282 review round 4, Bug D)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const t = { id: "toolu_x", provider: "claude-code", kind: "agent" as const, label: "Map auth", startedAt: 1000, stoppable: true };
        const bg = new SessionBackground();
        bg.report({ ...t, status: "running" });
        bg.sync();
        bg.report({ ...t, status: "done" });
        expect(bg.sync().map((x) => x.status)).toEqual(["done"]);
        await bg.userStop(["toolu_x"], async () => {
            bg.report({ ...t, status: "failed" });
            expect(bg.sync()).toEqual([]);
            return { toolu_x: "ended" };
        });
        expect(bg.sync().map((x) => x.status)).toEqual(["failed"]);
        // Ended, then revised, both while the stop is pending, in two looks: the revision is what's told.
        const b2 = new SessionBackground();
        b2.report({ ...t, status: "running" });
        b2.sync();
        await b2.userStop(["toolu_x"], async () => {
            b2.report({ ...t, status: "done" });
            b2.sync();
            b2.report({ ...t, status: "failed" });
            b2.sync();
            return { toolu_x: "ended" };
        });
        expect(b2.sync().map((x) => x.status)).toEqual(["failed"]);
    });

    test("a stop not confirmed in time is for that task: a later task with its id that ends stopped is news (#282 review round 4, B3)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const bg = new SessionBackground(undefined, () => 100);
        const t = (startedAt: number, status: string) => ({ id: "task-1", provider: "gemini", kind: "agent" as const, label: "Review", startedAt, status: status as any, stoppable: true });
        bg.report(t(1, "running"));
        bg.sync();
        expect(await bg.userStop(["task-1"], async () => ({ "task-1": "timeout" }))).toEqual({ "task-1": "timeout" });
        // It goes (its Agent rebuilt); a new task-1 starts, and is stopped by something else.
        bg.report(t(50, "running"));
        bg.sync();
        bg.report(t(50, "stopped"));
        expect(bg.sync().map((x) => [x.id, x.startedAt, x.status])).toEqual([["task-1", 50, "stopped"]]);
    });

    test("what an adopted turn's CLI wasn't sent is kept with its backend session: through a reload, a cursor move, a fork and a new session id; a delivered prompt takes it (#282 review rounds 3-4, D3)", () => {
        const s = Session.create(project());
        s.push(user("hi"));
        s.setBackendSession("claude-code", "cli-1", 1);
        s.setBackendUnsent("claude-code", "<conversation-so-far>earlier</conversation-so-far>");
        s.push(user("more"));
        s.setBackendSession("claude-code", "cli-1", 2);
        expect(s.backends.get("claude-code")).toEqual({ id: "cli-1", synced: 2, unsent: "<conversation-so-far>earlier</conversation-so-far>" });
        const back = Session.load(s.path);
        expect(back.backends.get("claude-code")?.unsent).toBe("<conversation-so-far>earlier</conversation-so-far>");
        // Never part of the history other models see.
        expect(JSON.stringify(back.messages)).not.toContain("earlier");
        const fork = back.fork({ persist: false, shareBackends: true });
        expect(fork.backends.get("claude-code")?.unsent).toBe("<conversation-so-far>earlier</conversation-so-far>");
        // Shared with a fork (from now on only forked): still waiting, in memory and in the log.
        expect(back.markBackendForked("claude-code")).toBe(true);
        expect(Session.load(s.path).backends.get("claude-code")).toMatchObject({ fork: true, unsent: "<conversation-so-far>earlier</conversation-so-far>" });
        back.setBackendUnsent("claude-code", undefined);
        expect(Session.load(s.path).backends.get("claude-code")).toEqual({ id: "cli-1", synced: 2, fork: true });
        // A new id (a native fork, a compaction) continues a session that never saw it either: it stays, until a
        // prompt that carried it is delivered (consumeBackendUnsent), and only that one.
        back.setBackendUnsent("claude-code", "again");
        back.setBackendSession("claude-code", "cli-2", 2);
        expect(Session.load(s.path).backends.get("claude-code")).toEqual({ id: "cli-2", synced: 2, unsent: "again" });
        back.consumeBackendUnsent("claude-code", "older");
        expect(back.backends.get("claude-code")?.unsent).toBe("again");
        back.consumeBackendUnsent("claude-code", "again");
        expect(Session.load(s.path).backends.get("claude-code")).toEqual({ id: "cli-2", synced: 2 });
        // Written with the place, in one line (an adopted turn's move).
        back.setBackendSession("claude-code", "cli-2", 3, undefined, "with the move");
        expect(Session.load(s.path).backends.get("claude-code")).toEqual({ id: "cli-2", synced: 3, unsent: "with the move" });
        back.release();
    });

    test("a SessionBackground made from the log has its running tasks as stopped when Cavvy quit, until they're told", async () => {
        const { SessionBackground, lostNote } = await import("../src/agent/background");
        const s = Session.create(project());
        s.push(user("hi"));
        s.recordBackgroundTask({ id: "bash_1", provider: "cavvy", kind: "shell", label: "npm run dev", startedAt: 6, status: "running", stoppable: true });
        s.recordBackgroundTask({ id: "task-1", provider: "gemini", kind: "agent", label: "Review", startedAt: 7, status: "done", endedAt: 8, stoppable: true });
        const back = Session.load(s.path);
        const bg = new SessionBackground(back, () => 100);
        expect(bg.shown()).toEqual([{ id: "bash_1", provider: "cavvy", kind: "shell", label: "npm run dev", startedAt: 6, status: "stopped", endedAt: 100, lost: true, stoppable: true }]);
        const lost = bg.takeLost();
        expect(lostNote(lost)).toBe("These background tasks stopped when Cavvy quit: background command: npm run dev (bash_1). They are no longer running and will not produce further results. Restart them only if still needed; do not wait for their old task IDs.");
        expect(bg.shown()).toEqual([]);
        expect(bg.takeLost()).toEqual([]);
        // Written stopped: opened again, there's nothing to tell.
        expect(back.backgroundTasks.get("bash_1")).toMatchObject({ status: "stopped", lost: true });
        expect(new SessionBackground(Session.load(s.path)).shown()).toEqual([]);
        back.release();
    });

    test("account selections survive reopen and invalidate only their provider's native thread", () => {
        const s = Session.create(project());
        s.setModel("codex:default");
        s.setFastMode(true);
        s.push(user("Earlier conversation"));
        s.setBackendSession("codex", "old-home-thread", 1);
        s.setBackendSession("claude-code", "claude-session", 1);
        expect(s.setAccount("codex", "personal")).toBe(true);
        expect(s.setAccount("codex", "personal")).toBe(false);
        expect(s.backends.has("codex")).toBe(false);
        expect(s.backends.has("claude-code")).toBe(true);
        s.release();
        const reopened = Session.load(s.path);
        expect(reopened.accountId("codex")).toBe("personal");
        expect(reopened.accountId("claude-code")).toBe("default");
        expect(reopened.backends.has("codex")).toBe(false);
        expect(reopened.model).toBe("codex:default");
        expect(reopened.fastMode).toBe(true);
        expect(reopened.messages).toEqual(s.messages);
        reopened.release();
    });

    test("forks preserve account selections and conversation without sharing native threads", () => {
        const original = Session.create(project(), { persist: false, system: "system" });
        original.setAccount("codex", "personal");
        original.setAccount("claude-code", "work");
        original.setModel("codex:default");
        original.setFastMode(true);
        original.push(user("Earlier conversation"));
        original.setBackendSession("codex", "original-thread", 1);
        const fork = original.fork();
        expect(fork.meta.id).not.toBe(original.meta.id);
        expect(fork.messages).toEqual(original.messages);
        expect(fork.messages[0]).not.toBe(original.messages[0]);
        expect(fork.accounts).toEqual(original.accounts);
        expect(fork.model).toBe(original.model);
        expect(fork.fastMode).toBe(true);
        expect(fork.backends.size).toBe(0);
        fork.release();
        const reopened = Session.load(fork.path);
        expect(reopened.accountId("codex")).toBe("personal");
        expect(reopened.accountId("claude-code")).toBe("work");
        expect(reopened.backends.size).toBe(0);
        reopened.release();
    });

    test("resume bindings survive reload and reject a different folder even when the account id is unchanged", () => {
        const s = Session.create(project());
        s.setAccount("codex", "personal");
        s.push(user("prior"));
        s.setBackendSession("codex", "bound-thread", 1, { folder: "/tmp/original-home" });
        s.release();
        const loaded = Session.load(s.path);
        expect(loaded.backendSession("codex", { folder: "/tmp/original-home" })?.id).toBe("bound-thread");
        expect(loaded.backendSession("codex", { folder: "/tmp/replacement-home" })).toBeUndefined();
        expect(loaded.backends.has("codex")).toBe(false);
        loaded.release();
        const reopened = Session.load(s.path);
        expect(reopened.backends.has("codex")).toBe(false);
        reopened.release();
    });

    // A native thread goes on in another home whose CLI finds the same transcripts (#377): Claude Code's
    // projects/, Codex's sessions/, by real path, as Cavvy-made accounts link Default's.
    describe("native threads across homes sharing a history", () => {
        const { realpathSync, symlinkSync } = require("fs") as typeof import("fs");
        const homes = () => {
            const root = realpathSync(tempDir("homes-"));
            const at = (name: string) => join(root, name);
            for (const d of ["default/projects", "default/sessions", "shared", "custom/projects", "custom/sessions"]) mkdirSync(at(d), { recursive: true });
            symlinkSync(at("default/projects"), at("shared/projects"));
            symlinkSync(at("default/sessions"), at("shared/sessions"));
            const place = (name: string, history: string) => ({ folder: at(name), history: realpathSync(join(at(name), history)) });
            return { at, place };
        };

        for (const [provider, history] of [["claude-code", "projects"], ["codex", "sessions"]] as const) test(`${provider}: kept where its ${history}/ is the same folder, forgotten elsewhere; the history is saved with the home`, () => {
            const { place } = homes();
            const s = Session.create(project());
            s.push(user("prior"));
            s.setBackendSession(provider, "thread", 1, place("default", history));
            expect(s.backendSession(provider, place("shared", history))?.id).toBe("thread");
            s.release();
            const line = readFileSync(s.path, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.t === "backend").at(-1);
            expect(line).toMatchObject({ folder: place("default", history).folder, history: place("default", history).history });
            const loaded = Session.load(s.path);
            expect(loaded.backendSession(provider, place("shared", history))?.id).toBe("thread");
            expect(loaded.backendSession(provider, place("custom", history))).toBeUndefined();
            loaded.release();
        });

        test("a session file from before histories were saved (its home only) still loads, and goes on where that home's history is shared", () => {
            const { at, place } = homes();
            const s = Session.create(project());
            s.push(user("prior"));
            s.release();
            // As the earlier version wrote them: the home, no history.
            appendFileSync(s.path, JSON.stringify({ t: "backend", provider: "claude-code", id: "old-claude", synced: 1, folder: at("default") }) + "\n");
            appendFileSync(s.path, JSON.stringify({ t: "backend", provider: "codex", id: "old-codex", synced: 1, folder: at("default") }) + "\n");
            const loaded = Session.load(s.path);
            expect(loaded.messages).toHaveLength(1);
            expect(loaded.backendPlace("claude-code")).toEqual({ folder: at("default") });
            expect(loaded.backendSession("claude-code", { folder: at("default") })?.id).toBe("old-claude");
            expect(loaded.backendSession("claude-code", place("shared", "projects"))?.id).toBe("old-claude");
            expect(loaded.backendSession("codex", place("custom", "sessions"))).toBeUndefined();
            loaded.release();
        });

        test("an account line after a thread with its home saved keeps it until a turn checks its place (a torn switch can't bind it elsewhere); one with no home saved is Default's, dropped by another account", () => {
            const { place } = homes();
            const s = Session.create(project());
            s.push(user("prior"));
            s.setBackendSession("codex", "bound", 1, place("default", "sessions"));
            s.setBackendSession("claude-code", "unbound", 1);
            s.release();
            // A switch whose forget line never made it to the file.
            appendFileSync(s.path, JSON.stringify({ t: "account", provider: "codex", id: "custom" }) + "\n");
            appendFileSync(s.path, JSON.stringify({ t: "account", provider: "claude-code", id: "work" }) + "\n");
            const loaded = Session.load(s.path);
            expect(loaded.accountId("codex")).toBe("custom");
            expect(loaded.backends.get("codex")?.id).toBe("bound");
            expect(loaded.backendSession("codex", place("custom", "sessions"))).toBeUndefined();
            expect(loaded.backends.has("claude-code")).toBe(false);
            loaded.release();
        });

        test("a thread with no home saved (from before accounts) goes on only on Default", () => {
            const { place } = homes();
            const s = Session.create(project(), { persist: false });
            s.push(user("prior"));
            s.setBackendSession("codex", "legacy", 1);
            expect(s.backendSession("codex", place("default", "sessions"))?.id).toBe("legacy");
            s.accounts.codex = "work";
            expect(s.backendSession("codex", place("shared", "sessions"))).toBeUndefined();
        });
    });

    test("legacy sessions keep Default without rewriting their selection", () => {
        const s = Session.create(project());
        s.push(user("legacy"));
        s.release();
        const loaded = Session.load(s.path);
        expect(loaded.accountId("codex")).toBe("default");
        expect(loaded.accountId("claude-code")).toBe("default");
        expect(lines(s.path).some((l) => l.t === "account")).toBe(false);
        loaded.release();
    });

    test("no file until the first message; earlier records are buffered and flushed in order", () => {
        const s = Session.create(project(), { system: "frozen system prompt" });
        expect(s.meta.id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{6}$/);
        expect(s.path).toBe(join(projectStateDir(s.meta.cwd), `${s.meta.id}.jsonl`));
        expect(s.path.startsWith(iso.home)).toBe(true);
        expect(s.persisted).toBe(true);

        s.setModel("anthropic:claude-a");
        s.setTitle("First title");
        s.recordUsage("anthropic:claude-a", { inputTokens: 10, outputTokens: 5 }, 0.01);
        expect(existsSync(s.path)).toBe(false);
        expect(existsSync(dirname(s.path))).toBe(false);

        s.push(user("hello"));
        expect(existsSync(s.path)).toBe(true);
        const ls = lines(s.path);
        expect(ls.map((l) => l.t)).toEqual(["meta", "model", "title", "usage", "msg"]);
        expect(ls[0]).toMatchObject({ t: "meta", id: s.meta.id, cwd: s.meta.cwd, system: "frozen system prompt", version: s.meta.version });
        expect(ls[1].model).toBe("anthropic:claude-a");
        expect(ls[2].title).toBe("First title");
        expect(ls[4].m).toEqual(user("hello"));

        // After the first message, records are written immediately.
        s.setTitle("Second title");
        expect(lines(s.path).at(-1)).toEqual({ t: "title", title: "Second title" });
    });

    test("re-choosing the model or speed it already has writes nothing", () => {
        const s = Session.create(project());
        s.push(user("x"));
        s.setModel("anthropic:claude-a");
        s.setFastMode(false);
        s.setModel("anthropic:claude-a");
        s.setFastMode(false);
        expect(lines(s.path).map((l) => l.t)).toEqual(["meta", "msg", "model", "fastMode"]);
        const l = Session.load(s.path);
        l.setModel("anthropic:claude-a");
        l.setFastMode(false);
        l.setFastMode(true);
        l.setModel("anthropic:claude-b");
        // From before worked lines: its first write after loading keeps when it last worked (Session.worked).
        expect(lines(s.path).slice(4)).toEqual([{ t: "worked", at: expect.any(Number) }, { t: "fastMode", enabled: true }, { t: "model", model: "anthropic:claude-b" }]);
        // A speed held only in memory (a chat from before speeds were saved) is written once chosen.
        const legacy = Session.create(project());
        legacy.push(user("y"));
        const old = Session.load(legacy.path);
        old.fastMode = false;
        old.setFastMode(false);
        expect(lines(legacy.path).at(-1)).toEqual({ t: "fastMode", enabled: false });
    });

    test("session files are 0600 and their directory 0700", () => {
        const s = Session.create(project());
        s.push(user("x"));
        expect(statSync(s.path).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(s.path)).mode & 0o777).toBe(0o700);
    });

    test("persist:false never writes", () => {
        const s = Session.create(project(), { persist: false });
        s.setModel("m");
        s.push(user("x"));
        expect(s.persisted).toBe(false);
        expect(existsSync(s.path)).toBe(false);
        expect(s.messages).toHaveLength(1);
    });

    test("load() restores messages, model, title, cost and usageByModel", () => {
        const s = Session.create(project(), { system: "sys" });
        s.setModel("anthropic:claude-a");
        s.push(user("q1"));
        s.push(assistant("a1"));
        s.recordUsage("anthropic:claude-a", { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 7 }, 0.5);
        s.setModel("openai:gpt-6-sol");
        s.push(user("q2"));
        s.recordUsage("openai:gpt-6-sol", { inputTokens: 50, outputTokens: 10 }, 0.25);
        s.recordUsage("anthropic:claude-a", { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 }, 0.125);
        s.setTitle("A title");

        const l = Session.load(s.path);
        expect(l.meta).toEqual(s.meta);
        expect(l.path).toBe(s.path);
        expect(l.messages).toEqual([user("q1"), assistant("a1"), user("q2")]);
        expect(l.model).toBe("openai:gpt-6-sol");
        expect(l.title).toBe("A title");
        expect(l.cost).toBeCloseTo(0.875, 10);
        expect(l.usageByModel.get("anthropic:claude-a")).toEqual({ usage: { inputTokens: 101, outputTokens: 22, cacheReadTokens: 8, cacheWriteTokens: 7 }, cost: 0.625 });
        expect(l.usageByModel.get("openai:gpt-6-sol")).toEqual({ usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0.25 });
        expect(l.usageByModel).toEqual(s.usageByModel);

        // A loaded session keeps appending to the same file.
        l.push(assistant("a2"));
        expect(Session.load(s.path).messages).toHaveLength(4);
    });

    test("a crash-truncated last line is ignored", () => {
        const s = Session.create(project());
        s.push(user("q1"));
        s.push(assistant("a1"));
        appendFileSync(s.path, '{"t":"msg","m":{"role":"user","content":[{"type":"te');
        const l = Session.load(s.path);
        expect(l.messages).toEqual([user("q1"), assistant("a1")]);
    });

    for (const worked of [false, true]) test(`a record appended after loading a torn file survives ${worked ? "with" : "without"} a worked line`, () => {
        // The torn tail has no trailing newline, so the next append lands on the
        // same line and both become unparseable on the following load.
        const s = Session.create(project());
        s.push(user("q1"));
        s.push(assistant("calling", [{ id: "toolu_1", name: "read_file" }]));
        if (worked) s.worked(Date.now(), true);
        s.release();
        appendFileSync(s.path, '{"t":"usage","usage":{"inputTok');

        const l1 = Session.load(s.path); // repairTail appends synthetic tool results
        expect(l1.messages).toHaveLength(3);
        l1.push(user("continue please"));
        l1.release();

        const l2 = Session.load(s.path, { persist: false });
        expect(l2.messages).toMatchObject([
            user("q1"),
            assistant("calling", [{ id: "toolu_1", name: "read_file" }]),
            { role: "user", content: [{ type: "tool_result", toolCallId: "toolu_1", isError: true }] },
            user("continue please"),
        ]);
    });

    test("dangling tool calls get synthetic error results on load (and only once)", () => {
        const s = Session.create(project());
        s.push(user("do it"));
        s.push(
            assistant("running two tools", [
                { id: "toolu_a", name: "bash" },
                { id: "toolu_b", name: "read_file" },
            ]),
        );
        const l = Session.load(s.path);
        expect(l.messages).toHaveLength(3);
        const repair = l.messages[2] as UserMessage;
        expect(repair.role).toBe("user");
        expect(repair.meta).toEqual({ kind: "tool_results" });
        expect(repair.content).toEqual([
            { type: "tool_result", toolCallId: "toolu_a", toolName: "bash", content: "Interrupted: the session ended before this tool ran.", isError: true },
            { type: "tool_result", toolCallId: "toolu_b", toolName: "read_file", content: "Interrupted: the session ended before this tool ran.", isError: true },
        ]);
        // A second load could synthesize the same answer again. Check what was saved too.
        expect(Session.load(s.path).messages).toHaveLength(3);
        expect(lines(s.path).filter((l) => l.t === "msg" && l.m.meta?.kind === "tool_results")).toEqual([{ t: "msg", m: repair }]);
    });

    test("no repair when the last message is a user turn or has no tool calls", () => {
        const a = Session.create(project());
        a.push(user("q"));
        a.push(assistant("done"));
        expect(Session.load(a.path).messages).toHaveLength(2);

        const b = Session.create(project());
        b.push(assistant("calling", [{ id: "t1", name: "bash" }]));
        b.push({ role: "user", content: [{ type: "tool_result", toolCallId: "t1", toolName: "bash", content: "ok" }], meta: { kind: "tool_results" } });
        expect(Session.load(b.path).messages).toHaveLength(2);
    });

    test("compact() replaces history in memory and on disk", () => {
        const s = Session.create(project());
        s.push(user("old 1"));
        s.push(assistant("old 2"));
        const summary = user("(summary of earlier work)", { meta: { kind: "summary", display: "(conversation summary)" } });
        s.compact("the summary text", [summary, user("latest")]);
        expect(s.messages).toEqual([summary, user("latest")]);
        expect(lines(s.path).map((l) => l.t)).toEqual(["meta", "msg", "msg", "compact", "msg", "msg"]);
        expect(lines(s.path)[3]).toEqual({ t: "compact", summary: "the summary text" });
        const l = Session.load(s.path);
        expect(l.messages).toEqual([summary, user("latest")]);
        // Appends after the compaction keep working.
        l.push(assistant("after"));
        expect(Session.load(s.path).messages).toHaveLength(3);
    });

    test("compact() before the first message is buffered like other records", () => {
        const s = Session.create(project());
        s.compact("nothing yet", []);
        expect(existsSync(s.path)).toBe(false);
        s.push(user("first"));
        expect(lines(s.path).map((l) => l.t)).toEqual(["meta", "compact", "msg"]);
    });

    test("registered secrets and known key formats are redacted on disk and in the user turns sent to models", () => {
        const secret = "my-very-private-token-0123456789";
        registerSecret(secret, "test-secret");
        // Other test files store FAKE.anthropic as a key; here it should be caught by its format.
        unregisterSecret(FAKE.anthropic);
        try {
            const s = Session.create(project(), { system: `system mentions ${secret}` });
            s.setTitle(`title with ${secret}`);
            s.push(user(`here is ${secret} and ${FAKE.anthropic}`));
            const text = readFileSync(s.path, "utf-8");
            expect(text).not.toContain(secret);
            expect(text).not.toContain(FAKE.anthropic);
            expect(text).toContain("[REDACTED test-secret]");
            expect(text).toContain("[REDACTED anthropic-key]");
            // In memory too: these messages are what providers receive.
            expect((s.messages[0]!.content[0] as { text: string }).text).toBe("here is [REDACTED test-secret] and [REDACTED anthropic-key]");
            const l = Session.load(s.path);
            expect((l.messages[0]!.content[0] as { text: string }).text).toBe("here is [REDACTED test-secret] and [REDACTED anthropic-key]");
            expect(l.meta.system).toBe("system mentions [REDACTED test-secret]");
        } finally {
            unregisterSecret(secret);
        }
    });

    test("load() rejects files without a meta record", () => {
        const f = join(PROJECTS, "not-a-session.jsonl");
        writeFileSync(f, '{"t":"msg","m":{"role":"user","content":[]}}\n');
        expect(() => Session.load(f)).toThrow(/Not a session file/);
    });
});

describe("listSessions / findSession", () => {
    const cwd = project();
    const older = Session.create(cwd);
    older.push(user("  first   prompt\nof the older session  "));
    older.push(assistant("reply"));
    const newer = Session.create(cwd);
    newer.push(user("ignored because a title exists"));
    newer.setTitle("Newer session title");
    const display = Session.create(cwd);
    display.push(user("raw text", { meta: { kind: "summary" } }));
    display.push(user("expanded @file mention", { meta: { kind: "prompt", display: "shown prompt" } }));
    const now = Date.now() / 1000;
    utimesSync(older.path, now - 300, now - 300);
    utimesSync(display.path, now - 200, now - 200);
    utimesSync(newer.path, now - 100, now - 100);

    // An empty session file (meta only) and a non-jsonl file are skipped.
    const dir = projectStateDir(cwd);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "20260101-000000-aaaaaa.jsonl"), JSON.stringify({ t: "meta", id: "20260101-000000-aaaaaa", cwd, createdAt: 0, version: "1" }) + "\n");
    writeFileSync(join(dir, "notes.txt"), "not a session");

    test("lists sessions newest first with titles and message counts", () => {
        const all = listSessions(cwd);
        expect(all.map((s) => s.id)).toEqual([newer.meta.id, display.meta.id, older.meta.id]);
        expect(all[0]).toMatchObject({ title: "Newer session title", messages: 1, file: newer.path, cwd });
        expect(all[1]).toMatchObject({ title: "shown prompt", messages: 2 });
        expect(all[2]).toMatchObject({ title: "first prompt of the older session", messages: 2 });
        expect(all[0]!.updatedAt).toBeGreaterThan(all[1]!.updatedAt);
        expect(listSessions(cwd, 1)).toHaveLength(1);
    });

    test("other projects have their own list", () => {
        expect(listSessions(project())).toEqual([]);
    });

    test("findSession by exact id and by prefix", () => {
        expect(findSession(cwd, older.meta.id)).toBe(older.path);
        expect(findSession(cwd, older.meta.id.slice(0, -1))).toBe(older.path);
        expect(findSession(cwd, "zzzz")).toBeUndefined();
        // The meta-only file isn't listed, so it can't be found either.
        expect(findSession(cwd, "20260101-000000-aaaaaa")).toBeUndefined();
    });
});

describe("one writer per session", () => {
    const holder = join(import.meta.dir, "fixtures", "hold-session.ts");

    test("a session another process has open isn't opened (or written) until that process is gone", async () => {
        const s = Session.create(project());
        s.push(user("hi"));
        s.push(assistant("running it", [{ id: "c1", name: "Bash" }]));
        s.release();
        const child = Bun.spawn([process.execPath, "--no-env-file", holder, s.path], { stdin: "pipe", stdout: "pipe", env: process.env as Record<string, string> });
        const first = await child.stdout.getReader().read();
        expect(new TextDecoder().decode(first.value)).toContain("held");
        const before = readFileSync(s.path, "utf-8");
        expect(() => Session.load(s.path)).toThrow(/open in another Cavvy process \(pid \d+\)/);
        // Nothing was written under the process that has it (such as answering its running tool call as interrupted).
        expect(readFileSync(s.path, "utf-8")).toBe(before);
        child.stdin.end();
        await child.exited;
        const again = Session.load(s.path);
        expect(again.messages).toHaveLength(3);
        again.release();
        expect(existsSync(`${s.path}.lock`)).toBe(false);
    });

    test("a lock left by a process that has exited doesn't count", async () => {
        const s = Session.create(project());
        s.push(user("hi"));
        s.release();
        const gone = Bun.spawn(["true"]);
        await gone.exited;
        writeFileSync(`${s.path}.lock`, JSON.stringify({ pid: gone.pid }));
        const again = Session.load(s.path);
        expect(JSON.parse(readFileSync(`${s.path}.lock`, "utf-8")).pid).toBe(process.pid);
        again.release();
    });

    test("processes taking over the same stale lock at once: one gets it", async () => {
        const s = Session.create(project());
        s.push(user("hi"));
        s.release();
        const gone = Bun.spawn(["true"]);
        await gone.exited;
        writeFileSync(`${s.path}.lock`, JSON.stringify({ pid: gone.pid }));
        const kids = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, "--no-env-file", holder, s.path], { stdin: "pipe", stdout: "pipe", env: process.env as Record<string, string> }));
        try {
            const said = await Promise.all(kids.map(async (k) => new TextDecoder().decode((await k.stdout.getReader().read()).value).trim()));
            expect(said.filter((w) => w === "held")).toHaveLength(1);
            expect(said.filter((w) => w === "in_use")).toHaveLength(7);
        } finally {
            for (const k of kids) k.stdin.end();
            await Promise.all(kids.map((k) => k.exited));
        }
        expect(existsSync(`${s.path}.lock`)).toBe(false);
    }, 20_000);

    test("a released copy writes nothing more (another process may have it now)", () => {
        const s = Session.create(project());
        s.push(user("hi"));
        s.release();
        const other = Session.load(s.path);
        other.setTitle("Renamed there");
        // A title that was still being made when it was closed.
        s.setTitle("Late title");
        s.push(user("late"));
        other.release();
        const again = Session.load(s.path);
        expect(again.title).toBe("Renamed there");
        expect(again.messages).toHaveLength(1);
        again.release();
    });

    test("taking over a lock that another process has just made its own leaves it", async () => {
        // The lost race: this process saw a stale lock, and before it removed
        // it, another process replaced it with its own.
        const s = Session.create(project());
        s.push(user("hi"));
        s.release();
        const other = Bun.spawn(["sleep", "30"]);
        try {
            const theirs = JSON.stringify({ pid: other.pid, at: Date.now() });
            writeFileSync(`${s.path}.lock`, theirs);
            expect(takeOver(`${s.path}.lock`)).toBe(true);
            expect(readFileSync(`${s.path}.lock`, "utf-8")).toBe(theirs);
            expect(() => Session.load(s.path)).toThrow(/open in another Cavvy process/);
        } finally {
            other.kill();
            await other.exited;
        }
    });

    test("a stale lock another process is taking over is left to it", async () => {
        const s = Session.create(project());
        s.push(user("hi"));
        s.release();
        const gone = Bun.spawn(["true"]);
        await gone.exited;
        const stale = JSON.stringify({ pid: gone.pid });
        writeFileSync(`${s.path}.lock`, stale);
        writeFileSync(`${s.path}.lock.takeover`, "");
        expect(takeOver(`${s.path}.lock`)).toBe(true);
        expect(readFileSync(`${s.path}.lock`, "utf-8")).toBe(stale);
        expect(() => Session.load(s.path)).toThrow(/open in another Cavvy process/);
        // One that crashed while taking it over doesn't block it for good.
        const old = new Date(Date.now() - 60_000);
        utimesSync(`${s.path}.lock.takeover`, old, old);
        const again = Session.load(s.path);
        expect(JSON.parse(readFileSync(`${s.path}.lock`, "utf-8")).pid).toBe(process.pid);
        expect(existsSync(`${s.path}.lock.takeover`)).toBe(false);
        again.release();
    });

    test("this process may load what it already has open; the lock goes with the last copy released", () => {
        const s = Session.create(project());
        s.push(user("hi"));
        expect(existsSync(`${s.path}.lock`)).toBe(true);
        // A copy still closing (the GUI unloading it) overlapping the one reopened.
        const again = Session.load(s.path);
        expect(again.messages).toHaveLength(1);
        s.release();
        s.release();
        expect(existsSync(`${s.path}.lock`)).toBe(true);
        again.release();
        expect(existsSync(`${s.path}.lock`)).toBe(false);
    });
});
