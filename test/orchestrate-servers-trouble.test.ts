// What goes wrong between a team's computer and a server with agents of its (src/server/outpost.ts, orchestrate-far.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "path";
import { isolate } from "./helpers/isolate";
import { fakeSsh } from "./helpers/fake-ssh";
import { call, plain, teamKit, until, used } from "./helpers/team";
import { serverKit } from "./helpers/team-servers";

const iso = isolate();
const ssh = fakeSsh();
ssh.trust("box.example");
process.env.CAVVY_SSH = ssh.bin;
const kit = await teamKit(iso.home, { allow: ["Bash(echo:*)", "Bash(git:*)"] });
const { left, tasks, box, start, plan, files, trees } = await serverKit(iso.home, kit);
const { orchestrateTiming } = await import("../src/agent/orchestrate");
const { farTiming } = await import("../src/server/orchestrate-far");
const timing = { ...farTiming };
beforeAll(() => void (Object.assign(farTiming, { retryMs: 100, placeMs: 200 }), (orchestrateTiming.atOnce = 1)));
afterAll(() => {
    Object.assign(farTiming, timing);
    delete process.env.CAVVY_SSH;
    kit.cleanup();
    ssh.cleanup();
    iso.cleanup();
});

/** The server's own window, for what the user does there. */
const there = (b: Awaited<ReturnType<typeof box>>, method: string, params: Record<string, unknown>) => b.engine.handle({ subs: new Set<string>(), watching: false, send: () => {} } as never, method as never, params) as Promise<any>;

describe("a server's trouble", () => {
    test("stopped while a task is checked there: what was handed in stays, on the server", async () => {
        const b = await box(1);
        kit.script = async (a) => (a.text.includes("# Check a task") && (await Bun.sleep(5000)), plain(a, { lead: plan(tasks(1, { machine: "box" })) }));
        const t = await start("stop", b);
        try {
            await until("the check", () => Boolean(t.team.works.get(t.id).tasks[0]?.checker));
            const commit = t.team.works.get(t.id).tasks[0].commit as string;
            await t.ask("orchestrate.control", { id: t.id, action: "stop" });
            await until("the server to hear", () => [...(b.engine as any).orchestrator.outpost.posts.values()].at(-1).over === true);
            await Bun.sleep(1000);
            expect(left()).toHaveLength(1);
            expect(kit.git(join(trees, left()[0]!), "rev-parse", "HEAD")).toBe(commit);
            kit.git(join(trees, left()[0]!), "worktree", "remove", "--force", join(trees, left()[0]!));
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("the lead's mode is made stricter while an agent works there: its check and the next task start all the same", async () => {
        const b = await box(1);
        let hold = true;
        kit.script = async (a) => {
            while (hold && a.text.includes("# Task: f1") && !used(a, "Bash")) await Bun.sleep(20);
            return plain(a, { lead: plan(tasks(2, { machine: "box" })) });
        };
        const t = await start("mode", b);
        try {
            await until("the agent there", () => t.view(t.id).tasks[0]?.session !== undefined);
            await t.ask("session.setMode", { id: t.id, mode: "auto" });
            await t.ask("session.setMode", { id: t.id, mode: "acceptEdits" });
            hold = false;
            await t.ends(t.id);
            expect([t.view(t.id).state, b.started]).toEqual(["done", 4]);
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("it goes away before a check can start there: the tasks elsewhere go on, and the check is made once it's back", async () => {
        const b = await box(1);
        b.before = (method, p) => void (method === "team.start" && p.role === "checker" && (b.up = false));
        let hold = true;
        kit.script = async (a) => {
            while (hold && a.text.includes("# Task: near") && !used(a, "Bash")) await Bun.sleep(20);
            return plain(a, { lead: plan([{ title: "far", brief: "x", done_when: "x", machine: "box" }, { title: "near", brief: "x", done_when: "x", machine: "here" }]) });
        };
        const t = await start("away", b);
        try {
            await until("it to go", () => !b.up);
            hold = false;
            await until("the task here", () => t.view(t.id).tasks[1]!.state === "done");
            expect(t.view(t.id).tasks[0]!.state).toBe("checking");
            b.before = undefined;
            b.up = true;
            await t.ends(t.id);
            expect([t.view(t.id).state, t.view(t.id).tasks[0]!.machine]).toEqual(["done", "box"]);
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("gone on with after its end, the same server takes its agents again", async () => {
        const b = await box(1);
        kit.script = (a) =>
            plain(a, {
                lead: (x) => (x.last.includes("One more file") ? call("PlanTasks", { tasks: [{ title: "f2.txt", brief: "x", done_when: "x", machine: "box" }] }) : plan(tasks(1, { machine: "box" }))(x as never)),
            });
        const t = await start("more", b);
        try {
            await t.ends(t.id);
            await until("the server to hear", () => !t.team.works.get(t.id).orders);
            await t.ask("session.send", { id: t.id, text: "One more file" });
            await until("it to be done again", () => t.view(t.id).tasks.length === 2 && t.view(t.id).state === "done");
            expect(t.view(t.id).tasks.map((x) => [x.state, x.machine])).toEqual([["done", "box"], ["done", "box"]]);
            expect(files(t.main, t.view(t.id).branch)).toEqual(["f1.txt", "f2.txt"]);
            await until("the server's folders to go", () => !left().length);
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("the lead's computer quits while an agent is being started there: that one is ended, and its folder goes", async () => {
        const b = await box(1);
        let quit: Promise<void> | undefined;
        kit.script = (a) => plain(a, { lead: plan(tasks(1)) });
        b.after = (method) => {
            if (method !== "team.start" || quit) return;
            quit = t.engine.stop();
            throw new Error("box went away before it answered.");
        };
        const t = await start("lost", b, ["box"]);
        await until("it to quit", () => Boolean(quit));
        await quit;
        expect(left()).toHaveLength(1);
        b.after = undefined;
        const again = await kit.open();
        b.join(again.engine);
        try {
            await again.ends(t.id);
            expect(again.view(t.id).state).toBe("done");
            await until("the server's folders to go", () => !left().length);
        } finally {
            await again.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("an agent the user stopped there goes on with Resume", async () => {
        const b = await box(1);
        let asked = 0;
        kit.script = async (a) => (a.text.includes("# Task: f1") && !used(a, "Bash") && !asked++ && (await Bun.sleep(5000)), plain(a, { lead: plan(tasks(1, { machine: "box" })) }));
        const t = await start("held", b);
        try {
            await until("the agent there", () => asked > 0 && t.view(t.id).tasks[0]?.session !== undefined);
            await there(b, "session.interrupt", { id: t.view(t.id).tasks[0]!.session!.slice(4) });
            await until("it to be held", () => t.view(t.id).tasks[0]!.held === true);
            await Bun.sleep(300);
            expect(asked).toBe(1);
            await t.ask("orchestrate.control", { id: t.id, action: "resume" });
            await t.ends(t.id);
            expect([t.view(t.id).state, b.started]).toEqual(["done", 2]);
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("two teams that end there at the same moment leave nothing", async () => {
        const b = await box(4);
        const waiting: (() => void)[] = [];
        b.before = async (method, p) => {
            if (method !== "team.sync" || !p.orders.some((o: any) => o.do === "drop" && o.remove)) return;
            await Promise.race([new Promise<void>((go) => (waiting.push(go), waiting.length >= 2 && waiting.forEach((f) => f()))), Bun.sleep(3000)]);
        };
        kit.script = (a) => plain(a, { lead: plan(tasks(1, { machine: "box" })) });
        const t = await start("both", b);
        try {
            const second = await t.ask("orchestrate.start", { cwd: kit.repo("both-2"), text: "Write the files", mode: "bypassPermissions" });
            await Promise.all([t.ends(t.id), t.ends(second.id)]);
            await until("the server's folders to go", () => !left().length);
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);
});
