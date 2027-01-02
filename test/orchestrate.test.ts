// The plan and what's done next (src/agent/orchestrate.ts): no sessions or Git in it.

import { pickPlace, roomFor } from "../src/server/orchestrate-places";
import { describe, expect, test } from "bun:test";
import { changePlan, decide, memberOf, newMember, notFinished, NO_PROGRESS, ORCHESTRATE_LIMITS, orchestrateTiming, roleOf, told, turnEnded, type Seen, type Work } from "../src/agent/orchestrate";

const NOW = 1_000_000_000;
const work = (over: Partial<Work> = {}): Work => ({ v: 1, id: "lead", title: "t", prompt: "p", project: "/p", folder: "/f", branch: "orchestrate/t", base: "b", mode: "auto", state: "working", tasks: [], members: { lead: newMember() }, finalRounds: 0, left: [], unanswered: [], needs: [], starts: 0, restarts: [], createdAt: 0, ...over });
const idle = (over: Partial<Seen> = {}): Seen => ({ busy: false, asking: false, pending: false, background: false, started: true, lastActive: NOW, ...over });
const T = (title: string, needs?: string[]) => ({ title, brief: "b", done_when: "d", ...(needs ? { needs } : {}) });
const planned = (...tasks: ReturnType<typeof T>[]) => {
    const w = work();
    expect(changePlan(w, tasks)).not.toHaveProperty("error");
    return w;
};
const next = (w: Work, seen: Record<string, Seen | undefined> = {}, room = 4) => decide(w, (s) => (s in seen ? seen[s] : idle()), NOW, () => (room > 0 ? "" : undefined));

describe("the plan", () => {
    test("numbers its tasks; a bad one changes nothing", () => {
        const w = planned(T("a"), T("b", ["1"]));
        expect(w.tasks.map((t) => [t.id, t.needs, t.state])).toEqual([["1", [], "waiting"], ["2", ["1"], "waiting"]]);
        const before = structuredClone(w.tasks);
        for (const [tasks, cancel, says] of [
            [[{ title: "x" }], [], "needs a title, a brief and done_when"],
            [[T("c", ["9"])], [], "there's no such task"],
            [[T("c", ["3"])], [], "that's itself"],
            [[{ id: "1", needs: ["2"] }], [], "wait for each other: 1 → 2 → 1"],
            [[{ ...T("c"), id: "7" }], [], "the next is 3"],
            [[], ["7"], "no task 7"],
        ] as const) {
            expect((changePlan(w, [...tasks], [...cancel]) as { error: string }).error).toContain(says);
            expect(w.tasks).toEqual(before);
        }
    });

    test("keeps the same task objects, so a step under way goes on with the plan's own", () => {
        const w = planned(T("a"));
        const a = w.tasks[0]!;
        a.state = "merging";
        changePlan(w, [T("b")]);
        expect(w.tasks[0]).toBe(a);
        expect(changePlan(w, [], ["1"])).toHaveProperty("error");
    });

    test("a working task changed tells its agent; one cancelled stops it; a failed one is planned afresh", () => {
        const w = planned(T("a"), T("b"), T("c"));
        Object.assign(w.tasks[0]!, { state: "working", worker: "w1" });
        Object.assign(w.tasks[1]!, { state: "checking", worker: "w2", checker: "c2" });
        Object.assign(w.tasks[2]!, { state: "failed", worker: "w3", folder: "/x", rounds: 3, found: "no" });
        const change = changePlan(w, [{ id: "1", brief: "new" }, { id: "3", brief: "smaller" }], ["2"]);
        expect(change).toMatchObject({ told: [{ id: "1", brief: "new", title: "a" }], stopped: ["w2", "c2"] });
        expect(w.tasks[2]).toMatchObject({ state: "waiting", rounds: 0, brief: "smaller" });
        expect([w.tasks[2]!.worker, w.tasks[2]!.found]).toEqual([undefined, undefined]);
        expect(roleOf(w, "w2")).toBeUndefined();
    });

    test("handed in only with nothing open and nothing failed", () => {
        const w = planned(T("a"), T("b"));
        w.tasks[0]!.state = "done";
        expect(notFinished(w)).toContain("2 (waiting)");
        w.tasks[1]!.state = "failed";
        expect(notFinished(w)).toContain("Failed: task 2");
        w.tasks[1]!.state = "cancelled";
        expect(notFinished(w)).toBeUndefined();
    });
});

describe("what's next", () => {
    const working = () => {
        const w = planned(T("a"), T("b"), T("c", ["1"]));
        Object.assign(w.tasks[0]!, { state: "working", worker: "w1" });
        return w;
    };

    test("starts what's ready while there's room, and never what waits for another", () => {
        const w = working();
        expect(next(w, { w1: idle({ busy: true }) })).toMatchObject({ do: "start", task: { id: "2" } });
        expect(next(w, { w1: idle({ busy: true }) }, 0)).toBeUndefined();
        w.tasks[1]!.state = "done";
        expect(next(w, { w1: idle({ busy: true }) })).toBeUndefined();
        w.tasks[0]!.state = "done";
        expect(next(w)).toMatchObject({ do: "start", task: { id: "3" } });
    });

    test("with no agent free, what's ready waits: the lead isn't told to go on", () => {
        const w = planned(T("a"));
        expect(next(w, {}, 0)).toBeUndefined();
        expect(next(w, {}, 1)).toMatchObject({ do: "start" });
    });

    test("a task isn't checked before its author's turn is over", () => {
        const w = planned(T("a"));
        Object.assign(w.tasks[0]!, { state: "checking", worker: "w1" });
        expect(next(w, { w1: idle({ busy: true }) })).toBeUndefined();
        expect(next(w, { w1: idle({ busy: true, lastActive: NOW - orchestrateTiming.hungMs }) })).toEqual({ do: "interrupt", session: "w1" });
        expect(next(w)).toMatchObject({ do: "check", task: { id: "1" } });
        expect(next(w, { w1: undefined })).toMatchObject({ do: "check" });
    });

    test("nothing while paused, stopped or over", () => {
        for (const state of ["paused", "stopped", "done"] as const) expect(next(Object.assign(working(), { state }))).toBeUndefined();
    });

    test("merges one at a time, before anything starts; a blocked one is the lead's to clear", () => {
        const w = working();
        Object.assign(w.tasks[0]!, { state: "merging" });
        expect(next(w)).toMatchObject({ do: "merge", task: { id: "1" } });
        w.tasks[0]!.blocked = true;
        w.tasks[1]!.state = "done";
        expect(next(w)).toEqual({ do: "tell", session: "lead", what: "nudge" });
    });

    test("an idle agent that owes a report is told to go on, and given up on after three times without having done anything", () => {
        const w = working();
        for (let i = 0; i < ORCHESTRATE_LIMITS.nudges; i++) {
            expect(next(w)).toEqual({ do: "tell", session: "w1", what: "nudge" });
            told(w, "w1", "nudge");
        }
        expect(next(w)).toMatchObject({ do: "giveUp", session: "w1", task: { id: "1" } });
        // It did something: counted afresh, but not for ever.
        turnEnded(w, "w1", { reason: "done", usedTools: true }, NOW);
        expect(next(w)).toMatchObject({ do: "tell", what: "nudge" });
        memberOf(w, "w1").nudgesInAll = ORCHESTRATE_LIMITS.nudgesInAll;
        expect(next(w)).toMatchObject({ do: "giveUp" });
    });

    test("waits for a limit, a background command, a retry and the user's own stop; not for a hung turn", () => {
        const w = working();
        w.tasks[1]!.state = "done";
        expect(next(w, { w1: idle({ limitUntil: NOW + 1 }) })).toBeUndefined();
        expect(next(w, { w1: idle({ background: true }) })).toBeUndefined();
        expect(next(w, { w1: idle({ background: true, lastActive: NOW - orchestrateTiming.backgroundMs }) })).toMatchObject({ what: "nudge" });
        expect(next(w, { w1: idle({ pending: true }) })).toBeUndefined();
        memberOf(w, "w1").retryAt = NOW + 1;
        expect(next(w)).toBeUndefined();
        memberOf(w, "w1").retryAt = NOW;
        expect(next(w)).toMatchObject({ what: "retry" });
        memberOf(w, "w1").held = true;
        expect(next(w)).toBeUndefined();
        memberOf(w, "w1").held = undefined;
        expect(next(w, { w1: idle({ busy: true, lastActive: NOW - orchestrateTiming.hungMs }) })).toEqual({ do: "interrupt", session: "w1" });
    });

    test("a session that's gone is replaced; one that needs the user pauses it", () => {
        const w = working();
        expect(next(w, { w1: undefined })).toMatchObject({ do: "lost", session: "w1" });
        expect(next(w, { w1: idle({ needsUser: "Sign in to Codex" }) })).toEqual({ do: "pause", why: "Sign in to Codex", session: "w1" });
    });

    test("the whole's check starts, and nothing else meanwhile", () => {
        const w = planned(T("a"));
        w.final = { commit: "c" };
        expect(next(w)).toEqual({ do: "check" });
        w.final.checker = "c1";
        expect(next(w, { c1: idle({ busy: true }) })).toBeUndefined();
    });

    test("a lead that stops with nothing going on is reminded, then it pauses", () => {
        const w = planned(T("a"));
        w.tasks[0]!.state = "done";
        for (let i = 0; i < ORCHESTRATE_LIMITS.nudges; i++) {
            expect(next(w)).toEqual({ do: "tell", session: "lead", what: "nudge" });
            told(w, "lead", "nudge");
        }
        expect(next(w)).toEqual({ do: "pause", why: NO_PROGRESS, session: "lead" });
    });
});

describe("where the next agent goes", () => {
    const at = (name: string, most: number, busy: number, load = 0) => ({ name, most, busy, load });
    test("to the machine with the largest share free, this one where they're even", () => {
        expect(pickPlace([at("", 4, 0), at("box", 8, 0)])).toBe("");
        expect(pickPlace([at("", 4, 1), at("box", 8, 1)])).toBe("box");
        expect(pickPlace([at("", 4, 2), at("box", 8, 6)])).toBe("");
        // Twenty at once, each machine by its size.
        const all = [at("", 4, 0), at("box", 8, 0), at("big", 12, 0)];
        for (let i = 0; i < 20; i++) all.find((c) => c.name === pickPlace(all))!.busy++;
        expect(all.map((c) => c.busy).reduce((a, b) => a + b)).toBe(20);
        expect(all.every((c) => c.busy / c.most > 0.6)).toBe(true);
    });
    test("not where it's full, or the processor is", () => {
        expect(pickPlace([at("", 2, 2), at("box", 2, 2)])).toBeUndefined();
        expect(pickPlace([at("", 4, 1, 0.99), at("box", 2, 1)])).toBe("box");
        expect(pickPlace([at("", 4, 0, 0.99)])).toBe("");
    });
    test("room grows with the machine, with no most", () => {
        expect([roomFor(8, 16, true), roomFor(8, 16, false), roomFor(128, 512, false), roomFor(1, 1, true)]).toEqual([3, 4, 64, 1]);
    });
});

describe("a turn that ends with an error", () => {
    const end = (error: string, limited = false) => ({ reason: "error", error, usedTools: false, limited });
    test("passes: later and later; doesn't: pauses; too long a conversation: another agent", () => {
        const w = planned(T("a"));
        Object.assign(w.tasks[0]!, { state: "working", worker: "w1" });
        const waits = [0, 1, 2, 3, 4].map(() => (turnEnded(w, "w1", end("fetch failed"), NOW), memberOf(w, "w1").retryAt! - NOW));
        expect(waits).toEqual([1, 5, 15, 30, 30].map((m) => m * 60_000));
        expect(turnEnded(w, "w1", end("fetch failed"), NOW + orchestrateTiming.failingMs)).toHaveProperty("pause");
        expect(turnEnded(w, "w1", end("401 Invalid API key"), NOW)).toHaveProperty("pause");
        expect(turnEnded(w, "w1", end("prompt is too long"), NOW)).toHaveProperty("giveUp");
        expect(turnEnded(w, "lead", end("prompt is too long"), NOW)).toHaveProperty("pause");
        // A limit is waited for, whatever its words.
        expect(turnEnded(w, "w1", end("quota: 403 forbidden until 3pm", true), NOW)).toBeUndefined();
    });
});
