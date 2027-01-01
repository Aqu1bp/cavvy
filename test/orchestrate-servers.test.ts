// A team with agents on a server (src/server/outpost.ts, orchestrate-far.ts): a second Cavvy stands for the server's,
// and Git goes there and back through a pretend ssh.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "path";
import { isolate } from "./helpers/isolate";
import { fakeSsh } from "./helpers/fake-ssh";
import { bash, call, plain, teamKit, until, used } from "./helpers/team";
import { serverKit } from "./helpers/team-servers";

const iso = isolate();
const ssh = fakeSsh();
ssh.trust("box.example");
process.env.CAVVY_SSH = ssh.bin;
const kit = await teamKit(iso.home, { allow: ["Bash(echo:*)", "Bash(git:*)"] });
const { orchestrateTiming } = await import("../src/agent/orchestrate");
const { farTiming } = await import("../src/server/orchestrate-far");
const timing = { ...farTiming };
beforeAll(() => void Object.assign(farTiming, { retryMs: 100, placeMs: 200 }));
afterAll(() => {
    Object.assign(farTiming, timing);
    delete process.env.CAVVY_SSH;
    kit.cleanup();
    ssh.cleanup();
    iso.cleanup();
});

const { left, tasks, box, start, plan, files } = await serverKit(iso.home, kit);

describe("a team across machines", () => {
    test("its tasks are spread by the room each machine has, checked where they were made, and merged here; nothing is left on the server", async () => {
        orchestrateTiming.atOnce = 1;
        const b = await box(3);
        b.together = 3;
        const shown = new Set<unknown>();
        kit.script = async (a) => {
            // An agent's chat there says whose it is, from its first step on.
            if (a.text.includes("# Task: ") && !used(a, "Bash")) {
                await Bun.sleep(700);
                for (const rt of (b.engine as any).runtimes.values()) shown.add(rt.view.state.orchestrate?.role);
            }
            return plain(a, { lead: plan(tasks(6)) });
        };
        const t = await start("spread", b);
        try {
            let most = 0;
            const on = new Set<string>();
            const seen = setInterval(() => {
                const v = t.view(t.id);
                most = Math.max(most, v?.tasks.filter((x) => x.state === "working").length ?? 0);
                for (const x of v?.tasks ?? []) if (x.session) on.add(x.machine ?? "");
            }, 20);
            await t.ends(t.id);
            clearInterval(seen);
            const v = t.view(t.id);
            expect([v.state, [...on].sort(), most]).toEqual(["done", ["", "box"], 4]);
            expect(files(t.main, v.branch)).toEqual(["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt", "f6.txt"]);
            expect(v.tasks.filter((x) => x.machine === "box").length).toBeGreaterThan(2);
            expect(v.added).toBe(6);
            expect([...shown]).not.toContain(undefined);
            expect([...shown]).toContain("worker");
            // Started at once, each is known there: none is lost and started over. A worker and a check for each task.
            expect(b.started).toBe(2 * v.tasks.filter((x) => x.machine === "box").length);
            await until("the server's folders to go", () => !left().length);
            await until("the refs to go", () => !kit.git(t.main, "for-each-ref", "refs/cavvy/team"));
            await until("the server to be told", () => !t.team.works.get(t.id).orders);
            // Its chat is read there, under the lead's name; it's in no list of the server's.
            const far = v.tasks.find((x) => x.machine === "box")!.session!;
            expect(far).toStartWith("box/");
            const row = (b.engine as any).orchestrator;
            expect(row.hidden(far.slice(4))).toBe(true);
            expect(row.view(far.slice(4))).toMatchObject({ role: "worker", lead: { id: expect.stringMatching(new RegExp(`/${t.id}$`)) }, done: true });
            expect(b.said).toEqual([]);
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("sent back by its check, and in conflict with what was merged here, an agent on the server puts it right there", async () => {
        orchestrateTiming.atOnce = 1;
        const b = await box(1);
        let no = 0;
        kit.script = (a) =>
            plain(a, {
                lead: plan([{ title: "near", brief: "x", done_when: "x", machine: "here" }, { title: "away", brief: "x", done_when: "x", machine: "box" }]),
                checker: (x) => (x.text.includes("# Check a task: away") && !no++ ? call("GiveVerdict", { pass: false, findings: "It says the wrong thing" }) : undefined),
                worker: (x) => {
                    const me = x.text.match(/# Task: (\S+)/)![1]!;
                    if (x.last.includes("conflicts with what was merged")) return bash(`git merge ${x.last.match(/`git merge (\S+)`/)![1]}; printf 'near\naway\n' > shared.txt && git add -A && git commit -qm "merge both"`);
                    if (x.last.includes("The check of your task found this")) return bash(`sleep 1.5; echo ${me}2 > shared.txt && git add -A && git commit -qm "again"`);
                    if (!used(x, "Bash")) return bash(`echo ${me} > shared.txt && git add -A && git commit -qm "${me}"`);
                    return used(x, "FinishTask") < used(x, "Bash") ? call("FinishTask", { report: me }) : { text: "Done." };
                },
            });
        const t = await start("conflict", b);
        try {
            await t.ends(t.id);
            const v = t.view(t.id);
            expect([v.state, v.tasks.map((x) => x.machine ?? "")]).toEqual(["done", ["", "box"]]);
            expect(no).toBeGreaterThan(1);
            expect(kit.git(t.main, "show", `${v.branch}:shared.txt`)).toBe("near\naway");
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("the server goes away for good: its tasks start over elsewhere, and it isn't used", async () => {
        orchestrateTiming.atOnce = 1;
        farTiming.movesMs = 800;
        const { lookMs } = orchestrateTiming;
        orchestrateTiming.lookMs = 200;
        const b = await box(1);
        kit.script = async (a) => (a.text.includes("# Task: f1") && b.up && !used(a, "Bash") && (await Bun.sleep(3000)), plain(a, { lead: plan(tasks(1, { machine: "any" })) }));
        const t = await start("gone", b, ["box"]);
        try {
            await until("the agent there", () => t.view(t.id).tasks[0]?.session?.startsWith("box/") === true);
            b.up = false;
            await until("it to be said", () => t.view(t.id).tasks[0]!.movesAt !== undefined);
            await t.ends(t.id);
            const v = t.view(t.id);
            expect([v.state, v.tasks[0]!.machine]).toEqual(["done", undefined]);
            // Back again, it's told that its agent isn't wanted any more.
            b.up = true;
            await until("the server's folders to go", () => !left().length);
        } finally {
            farTiming.movesMs = timing.movesMs;
            orchestrateTiming.lookMs = lookMs;
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("either side restarts: what was done is taken up, and no task is done twice", async () => {
        orchestrateTiming.atOnce = 1;
        const b = await box(1);
        let hold = true, reached = 0;
        const began: string[] = [];
        kit.script = async (a) => {
            const me = a.text.match(/# Task: (\S+)/)?.[1];
            if (me && a.messages.length === 1) began.push(me);
            if (me && !used(a, "Bash")) for (reached++; hold; ) await Bun.sleep(50);
            return plain(a, { lead: plan(tasks(2, { machine: "box" })) });
        };
        const t = await start("restart", b);
        await until("the agent there", () => reached > 0);
        // The lead's machine quits; the server's agent finishes meanwhile.
        await t.engine.stop();
        hold = false;
        const post = () => [...(b.engine as any).orchestrator.outpost.posts.values()].at(-1);
        await until("it to hand in", () => Boolean(post().agents[0].out));
        await b.restart();
        const after = await kit.open();
        b.join(after.engine);
        try {
            await after.ends(t.id);
            expect(after.view(t.id).state).toBe("done");
            expect(began.filter((x) => x === "f1.txt")).toHaveLength(1);
            expect(files(t.main, after.view(t.id).branch)).toEqual(["f1.txt", "f2.txt"]);
        } finally {
            await after.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("a server without the model takes none, and the rest of the work goes on here", async () => {
        orchestrateTiming.atOnce = 1;
        const b = await box(4);
        b.refuse = "mock:scripted isn't set up there.";
        kit.script = (a) => plain(a, { lead: plan(tasks(3)) });
        const t = await start("model", b);
        try {
            await t.ends(t.id);
            expect([t.view(t.id).state, t.view(t.id).tasks.map((x) => x.machine)]).toEqual(["done", [undefined, undefined, undefined]]);
            expect(t.notified()).toEqual([[t.id, "done", "Done and checked"]]);
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("paused, the server's agent stops too, and goes on when the work does; stopped, its folder there goes", async () => {
        orchestrateTiming.atOnce = 1;
        const b = await box(1);
        let asked = 0;
        kit.script = async (a) => {
            if (a.text.includes("# Task: f1") && !used(a, "Bash")) asked++, await Bun.sleep(asked > 1 ? 50 : 4000);
            if (a.text.includes("# Task: f2")) await Bun.sleep(4000);
            return plain(a, { lead: plan(tasks(2, { machine: "box" })) });
        };
        const t = await start("pause", b);
        const busy = () => [...b.engine.runtimes.values()].some((rt) => rt.busy);
        try {
            await until("the agent there", () => asked > 0 && t.view(t.id).tasks[0]?.session !== undefined);
            await t.ask("orchestrate.control", { id: t.id, action: "pause" });
            await until("it to stop", () => !busy());
            await Bun.sleep(500);
            expect([asked, busy()]).toEqual([1, false]);
            await t.ask("orchestrate.control", { id: t.id, action: "resume" });
            await until("the second", () => t.view(t.id).tasks[1]!.state === "working" && busy());
            await t.ask("orchestrate.control", { id: t.id, action: "stop" });
            await until("it to stop", () => !busy());
            await until("the server's folders to go", () => !left().length);
            expect(t.view(t.id)).toMatchObject({ state: "stopped" });
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);

    test("a machine that isn't there is refused in the plan; a repository with submodules isn't sent", async () => {
        orchestrateTiming.atOnce = 1;
        const b = await box(4);
        const heard: string[] = [];
        kit.script = (a) => plain(a, { lead: (x) => (x.messages.at(-1)?.role === "tool" && heard.push(x.last), used(x, "PlanTasks") < 2 ? call("PlanTasks", { tasks: tasks(1, used(x, "PlanTasks") ? {} : { machine: "mainframe" }) }) : undefined) });
        const t = await start("refused", b);
        try {
            await t.ends(t.id);
            expect(heard[0]).toContain("There's no machine mainframe. There are: here, box.");
            const main = kit.repo("modules");
            await Bun.write(join(main, ".gitmodules"), "");
            kit.git(main, "add", "-A");
            kit.git(main, "commit", "-qm", "modules");
            expect(await t.ask("orchestrate.places", { cwd: main })).toMatchObject([{ name: "" }, { name: "box", problem: "The repository has submodules" }]);
            expect(await t.ask("orchestrate.places", { cwd: t.main })).toMatchObject([{ name: "" }, { name: "box", most: 4 }]);
            await expect(t.ask("team.place", {})).rejects.toMatchObject({ code: "unsupported" });
        } finally {
            await t.engine.stop();
            await b.engine.stop();
        }
    }, 60_000);
});
