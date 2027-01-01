// A team from its one prompt to its end, and what can go wrong on the way (src/server/orchestrator.ts), with a scripted
// model: its sessions, worktrees, checks and merges are real.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";
import { bash, call, commit, FINISH, plain, teamKit, TWO, until, used } from "./helpers/team";

const iso = isolate();
const kit = await teamKit(iso.home, { allow: ["Bash(echo:*)", "Bash(git:*)"], ask: ["Bash(curl:*)"] });
const { orchestrateTiming } = await import("../src/agent/orchestrate");
afterAll(() => {
    kit.cleanup();
    iso.cleanup();
});
const states = (v: { tasks: { title: string; state: string }[] }) => v.tasks.map((t) => [t.title, t.state]);

describe("a team", () => {
    test("plans, builds, checks, sends back, merges, checks the whole, and ends with its last message", async () => {
        let sentBack = 0;
        kit.script = (a) =>
            plain(a, {
                checker: (x) => (x.text.includes("# Check a task: one.txt") && !sentBack++ ? call("GiveVerdict", { pass: false, findings: "one.txt says the wrong thing" }) : undefined),
                worker: (x) => (x.last.includes("The check of your task found this") ? commit("one.txt", "better") : x.text.includes("The check of your task found this") && used(x, "FinishTask") === 1 ? call("FinishTask", { report: "Fixed it." }) : undefined),
            });
        const t = await kit.start(kit.repo("whole"));
        try {
            await t.ends(t.id);
            const v = t.view(t.id);
            expect(v.state).toBe("done");
            expect(v.tasks.map((x) => [x.title, x.state, x.rounds ?? 0])).toEqual([["one.txt", "done", 1], ["two.txt", "done", 0]]);
            const folder = t.engine.runtimes.get(t.id)!.ws.cwd;
            expect(readFileSync(join(folder, "one.txt"), "utf-8")).toBe("better\n");
            expect(readFileSync(join(folder, "two.txt"), "utf-8")).toBe("two.txt\n");
            // The user's own folder is as it was.
            expect(existsSync(join(t.main, "one.txt"))).toBe(false);
            expect(kit.git(t.main, "branch", "--show-current")).toBe("main");
            expect(v.branch).toBe("orchestrate/write-one-txt-and-two-txt");
            expect([v.added, v.removed]).toEqual([2, 0]);
            // No remote here: what's left says what to do about the pull request.
            expect(v.pr).toBeUndefined();
            expect(v.left).toEqual(["Pick a licence", "Open the pull request: This repository has no remote."]);
            // Told once, at the end; its agents have no rows.
            expect(t.notified()).toEqual([[t.id, "done", "Done and checked"]]);
            expect((await t.ask("sessions.list", {})).map((s: { id: string }) => s.id)).toEqual([t.id]);
            // What's merged needs no worktree any more: the user's, the lead's, and the last check's are left.
            await until("the tasks' worktrees to go", () => kit.git(t.main, "worktree", "list").split("\n").length === 3);
            // Their chats are still there to read, with nothing to put right; what's next is said to the lead.
            const done = v.tasks[0]!.session!;
            const read = JSON.stringify(await t.ask("session.open", { id: done }));
            expect(read).toContain("Write one.txt");
            expect(read).not.toContain("folder is gone");
            await expect(t.ask("session.send", { id: done, text: "more" })).rejects.toThrow("Write to the lead instead");
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("paused by the user, it waits; resumed, it goes on to the end; archiving or deleting it while it works is refused", async () => {
        let gate: () => void = () => {};
        const held = new Promise<void>((r) => (gate = r));
        let reached = false;
        kit.script = async (a) => {
            if (!reached && a.text.includes("# Task: one.txt")) {
                reached = true;
                await Promise.race([held, Bun.sleep(5000)]);
            }
            return plain(a);
        };
        const t = await kit.start(kit.repo("pause"));
        try {
            await until("a worker", () => reached);
            await expect(t.ask("session.archive", { id: t.id, archived: true })).rejects.toThrow("Its team is still working. Stop it first.");
            await expect(t.ask("session.delete", { id: t.id })).rejects.toThrow("Its team is still working. Stop it first.");
            expect(t.engine.summaryOf(t.engine.runtimes.get(t.id)!)).toMatchObject({ status: "running", team: { done: 0, of: 2 } });
            await t.ask("orchestrate.control", { id: t.id, action: "pause" });
            gate();
            await Bun.sleep(300);
            expect(t.view(t.id)).toMatchObject({ state: "paused" });
            expect([...t.engine.runtimes.values()].some((rt) => rt.busy)).toBe(false);
            expect(t.engine.summaryOf(t.engine.runtimes.get(t.id)!)).toMatchObject({ status: "idle", team: { paused: true } });
            await t.ask("orchestrate.control", { id: t.id, action: "resume" });
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("stopped for good: nothing more runs, and what was done stays on the branch", async () => {
        let second = false;
        kit.script = async (a) => {
            if (a.text.includes("# Task: two.txt")) {
                second = true;
                await Bun.sleep(400);
            }
            return plain(a);
        };
        const t = await kit.start(kit.repo("stop"));
        try {
            await until("the second worker", () => second);
            await t.ask("orchestrate.control", { id: t.id, action: "stop" });
            await Bun.sleep(700);
            expect(t.view(t.id)).toMatchObject({ state: "stopped" });
            expect(states(t.view(t.id))).toEqual([["one.txt", "done"], ["two.txt", "cancelled"]]);
            expect([...t.engine.runtimes.values()].some((rt) => rt.busy)).toBe(false);
            expect(existsSync(join(t.engine.runtimes.get(t.id)!.ws.cwd, "one.txt"))).toBe(true);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("Cavvy restarts in the middle: it goes on by itself, and no task is done twice", async () => {
        let cut = true;
        let reached = false;
        const started: string[] = [];
        kit.script = async (a) => {
            const task = a.text.match(/# Task: (\S+)/)?.[1];
            if (task && !used(a, "Bash") && a.messages.length === 1) started.push(task);
            if (cut && task === "two.txt") {
                reached = true;
                await Bun.sleep(3000);
            }
            return plain(a);
        };
        const main = kit.repo("restart");
        const before = await kit.start(main);
        await until("the second worker", () => reached);
        await before.engine.stop();
        cut = false;
        const after = await kit.open();
        try {
            await after.ends(before.id);
            expect(after.view(before.id).state).toBe("done");
            expect(started.filter((x) => x === "one.txt")).toHaveLength(1);
            expect(kit.git(main, "log", "--oneline", "--no-merges", "main..orchestrate/write-one-txt-and-two-txt").split("\n")).toHaveLength(2);
        } finally {
            await after.engine.stop();
        }
        // Opened once more after it's over: the same end, under the same turn.
        const later = await kit.open();
        try {
            const snap = await later.ask("session.open", { id: before.id });
            const end = snap.state.orchestrate.endTurn;
            expect(end).toBeString();
            expect(snap.turns.some((x: { pos?: { seg: number; index: number } }) => x.pos && `${x.pos.seg}:${x.pos.index}` === end)).toBe(true);
        } finally {
            await later.engine.stop();
        }
    }, 60_000);

    test("work another running Cavvy has open is left to it, and goes on here once that one is gone", async () => {
        const { findSessionAnywhere } = await import("../src/agent/session");
        let reached = false;
        kit.script = async (a) => (!reached && a.text.includes("# Task: one.txt") ? ((reached = true), await Bun.sleep(3000), plain(a)) : plain(a));
        const before = await kit.start(kit.repo("elsewhere"));
        await until("a worker", () => reached);
        await before.engine.stop();
        const { lookMs } = orchestrateTiming;
        orchestrateTiming.lookMs = 100;
        const other = Bun.spawn(["sleep", "60"]);
        writeFileSync(`${findSessionAnywhere(before.id)}.lock`, JSON.stringify({ pid: other.pid }));
        const saved = join(iso.home, "orchestrate", `${before.id}.json`);
        const was = readFileSync(saved, "utf-8");
        const here = await kit.open();
        try {
            await Bun.sleep(500);
            expect(readFileSync(saved, "utf-8")).toBe(was);
            expect(here.notified()).toEqual([]);
            await expect(here.ask("orchestrate.control", { id: before.id, action: "stop" })).rejects.toThrow("Another Cavvy is running this");
            other.kill();
            await other.exited;
            await here.ends(before.id);
            expect(here.view(before.id).state).toBe("done");
        } finally {
            other.kill();
            orchestrateTiming.lookMs = lookMs;
            await here.engine.stop();
        }
    }, 40_000);
});
