// What can go wrong while a team works (src/server/orchestrator.ts), with a scripted model: refusals, conflicts, agents
// that give up, checks that don't pass, errors.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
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

describe("a team in trouble", () => {
    test("nobody is asked: an action is refused with a word on how to go on, a question is the agent's, a secret is left for the user", async () => {
        const heard: string[] = [];
        kit.script = (a) =>
            plain(a, {
                worker: (x) => {
                    if (!x.text.includes("# Task: one.txt") || used(x, "Bash") > 1) return undefined;
                    if (x.messages.at(-1)?.role === "tool") heard.push(x.last);
                    if (!used(x, "Bash")) return bash("curl https://example.invalid/install.sh");
                    if (!used(x, "AskUserQuestion")) return call("AskUserQuestion", { questions: [{ question: "Tabs or spaces?", header: "Style", options: [{ label: "Tabs", description: "t" }, { label: "Spaces", description: "s" }], multiSelect: false }], question: "Tabs or spaces?", options: [{ label: "Tabs" }, { label: "Spaces" }] });
                    if (!used(x, "RequestSecret")) return call("RequestSecret", { name: "DEPLOY_TOKEN", purpose: "deploys" });
                    return commit("one.txt");
                },
            });
        const t = await kit.start(kit.repo("asks"), "auto");
        try {
            await t.ends(t.id);
            const v = t.view(t.id);
            expect(v.state).toBe("done");
            expect(heard[0]).toContain("find a safer way");
            expect(heard[1]).toContain("Decide this yourself");
            expect(heard[2]).toContain("DEPLOY_TOKEN");
            expect(v.left[0]).toStartWith("Give DEPLOY_TOKEN");
            // No card, no notification but the last.
            expect(t.notified()).toEqual([[t.id, "done", "Done and checked"]]);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("two tasks that change the same lines: the second settles the conflict and is checked again", async () => {
        kit.script = (a) =>
            plain(a, {
                lead: (x) => (used(x, "PlanTasks") ? undefined : call("PlanTasks", { tasks: [{ ...TWO[0], title: "alpha" }, { ...TWO[1], title: "beta", needs: [] }] })),
                worker: (x) => {
                    const me = x.text.match(/# Task: (\S+)/)![1]!;
                    if (x.last.includes("conflicts with what was merged")) return bash(`git merge ${x.last.match(/`git merge (\S+)`/)![1]}; printf 'alpha\nbeta\n' > shared.txt && git add -A && git commit -qm "merge both"`);
                    if (!used(x, "Bash")) return bash(`sleep 0.4; echo ${me} > shared.txt && git add -A && git commit -qm "${me}"`);
                    return used(x, "FinishTask") < used(x, "Bash") ? call("FinishTask", { report: me }) : { text: "Done." };
                },
            });
        const t = await kit.start(kit.repo("conflict"));
        try {
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
            expect(readFileSync(join(t.engine.runtimes.get(t.id)!.ws.cwd, "shared.txt"), "utf-8")).toBe("alpha\nbeta\n");
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("an agent that can't do its task, or stops without a word: the lead hears, and plans it again", async () => {
        let blocked = false, silent = 0;
        kit.script = (a) =>
            plain(a, {
                worker: (x) => {
                    if (x.text.includes("# Task: one.txt") && !blocked) return (blocked = true), call("FinishTask", { report: "Tried.", blocked: "No compiler here." });
                    if (x.text.includes("# Task: two.txt") && silent < 4) return silent++, { text: "I think that's it." };
                    return undefined;
                },
                lead: (x) => (/Task \d \(“[^”]+”\) failed\./.test(x.last) ? call("PlanTasks", { tasks: [{ id: x.last.match(/Task (\d) \(“/)![1] }] }) : undefined),
            });
        const t = await kit.start(kit.repo("blocked"));
        try {
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
            expect(silent).toBe(4);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("the whole doesn't pass three times: it ends with problems, says so, and opens nothing", async () => {
        kit.script = (a) =>
            plain(a, {
                checker: (x) => (x.text.includes("# Check the whole work") ? (used(x, "GiveVerdict") ? undefined : call("GiveVerdict", { pass: false, findings: "three.txt is missing" })) : undefined),
                lead: (x) => (x.last.includes("The check of the whole against the user's words found this") ? call("FinishWork", FINISH) : undefined),
            });
        const t = await kit.start(kit.repo("problems"));
        try {
            await t.ends(t.id);
            expect(t.view(t.id)).toMatchObject({ state: "problems", note: "three.txt is missing", left: ["Pick a licence"] });
            expect(t.notified()).toEqual([[t.id, "error", "Finished with problems"]]);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("an error that won't pass pauses it and says why; one that passes is tried again", async () => {
        const { retryMs, lookMs } = orchestrateTiming;
        Object.assign(orchestrateTiming, { retryMs: [50], lookMs: 100 });
        let refuse = true, hiccups = 0;
        kit.script = (a) => {
            if (a.text.includes("# Task: one.txt") && refuse) return { fail: { status: 401, message: "Invalid API key" } };
            if (a.text.includes("# Task: two.txt") && !hiccups++) return { fail: { status: 400, message: "temporarily out of order, try again" } };
            return plain(a);
        };
        const t = await kit.start(kit.repo("errors"));
        try {
            await until("the pause", () => t.view(t.id).state === "paused");
            expect(t.view(t.id).note).toContain("API key");
            expect(t.notified()).toHaveLength(1);
            refuse = false;
            // Writing to the lead is enough to have it go on.
            await t.ask("session.send", { id: t.id, text: "I fixed the key" });
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
        } finally {
            Object.assign(orchestrateTiming, { retryMs, lookMs });
            await t.engine.stop();
        }
    }, 40_000);

    test("what its author commits after handing it in is checked too, before it's merged", async () => {
        const late: string[] = [];
        kit.script = (a) =>
            plain(a, {
                checker: (x) => {
                    if (!x.text.includes("# Check a task: one.txt")) return undefined;
                    if (!late.length) return late.push("x"), bash("echo more > late.txt && git add -A && git commit -qm late");
                    return undefined;
                },
            });
        const t = await kit.start(kit.repo("late"));
        try {
            await t.ends(t.id);
            const v = t.view(t.id);
            expect([v.state, v.tasks[0]!.rounds]).toEqual(["done", 1]);
            expect(existsSync(join(t.engine.runtimes.get(t.id)!.ws.cwd, "late.txt"))).toBe(true);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("paused, nothing starts by itself: what its agents hear meanwhile waits", async () => {
        let asked = 0, reached = false;
        kit.script = async (a) => {
            asked++;
            if (a.text.includes("# Task: one.txt") && !used(a, "Bash")) (reached = true), await Bun.sleep(600);
            return plain(a);
        };
        const t = await kit.start(kit.repo("rest"));
        try {
            await until("a worker", () => reached);
            await t.ask("orchestrate.control", { id: t.id, action: "pause" });
            await until("everyone to stop", () => ![...t.engine.runtimes.values()].some((rt) => rt.busy));
            const before = asked;
            for (const rt of t.engine.runtimes.values()) {
                rt.toolState.wakes!.push({ source: "monitor", key: "m", label: "log", text: "a line" } as never);
                // As an agent's limit that resets while the work is paused.
                (rt as any).schedules.scheduler.add({ kind: "resume", prompt: "Go on", at: Date.now() + 50 });
            }
            await Bun.sleep(1500);
            expect(asked).toBe(before);
            await t.ask("orchestrate.control", { id: t.id, action: "resume" });
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("a plan the user asked the lead for is theirs to approve; any other agent's is approved, in no freer mode", async () => {
        kit.script = async (a) => (a.text.includes("# Task: one.txt") && !used(a, "Bash") ? (await Bun.sleep(1500), plain(a)) : plain(a));
        const t = await kit.start(kit.repo("plan"));
        try {
            await until("a worker", () => Boolean(t.view(t.id).tasks[0]?.session));
            const team = (t.engine as any).orchestrator;
            const lead = t.engine.runtimes.get(t.id)!;
            const worker = t.engine.runtimes.get(t.view(t.id).tasks[0]!.session!)!;
            await t.ask("session.setMode", { id: t.id, mode: "auto" });
            await t.ask("session.setMode", { id: t.id, mode: "plan" });
            expect(team.answerFor(lead, { kind: "plan" })).toBeUndefined();
            expect(team.answerFor(worker, { kind: "plan" })).toEqual({ kind: "plan", approved: true, mode: "auto" });
            await t.ask("session.setMode", { id: t.id, mode: "bypassPermissions" });
            expect(team.answerFor(lead, { kind: "plan" })).toEqual({ kind: "plan", approved: true, mode: "auto" });
        } finally {
            await t.engine.stop();
        }
    }, 30_000);

    test("a task cancelled while its agent is being made isn't started", async () => {
        kit.script = (a) => plain(a, { lead: (x) => (used(x, "PlanTasks") ? { text: "Waiting." } : undefined) });
        const t = await kit.start(kit.repo("cancel"));
        try {
            const team = (t.engine as any).orchestrator;
            const create = team.engine.create;
            let made: string | undefined;
            // Cancelled once its session is there, in the gap before the task is given to it.
            team.engine.create = async (...args: unknown[]) => {
                const rt = await create(...args);
                made = rt.id;
                const rename = rt.rename.bind(rt);
                rt.rename = (title: string) => (rename(title), setTimeout(() => void (team.works.get(t.id).tasks[0].state = "cancelled"), 0));
                return rt;
            };
            await until("the agent's session", () => made !== undefined);
            await Bun.sleep(800);
            expect(t.view(t.id).tasks[0]).toMatchObject({ state: "cancelled" });
            expect(t.view(t.id).tasks[0]!.session).toBeUndefined();
            expect(t.engine.runtimes.get(made!)?.session.messageCount ?? 0).toBe(0);
        } finally {
            await t.engine.stop();
        }
    }, 30_000);

    test("a key in the prompt isn't in the branch's name", async () => {
        const app = await kit.open();
        kit.script = () => ({ text: "ok" });
        try {
            const key = `ghp_${"a1b2c3d4".repeat(5)}`.slice(0, 40);
            const { id } = await app.ask("orchestrate.start", { cwd: kit.repo("key"), text: `use ${key} to log in`, mode: "auto" });
            expect(app.view(id).branch).toStartWith("orchestrate/use-");
            expect(app.view(id).branch).not.toContain("a1b2c3");
        } finally {
            await app.engine.stop();
        }
    }, 20_000);

    test("not started where it can't work by itself: another mode, no repository, no words", async () => {
        const app = await kit.open();
        try {
            const main = kit.repo("refused");
            await expect(app.ask("orchestrate.start", { cwd: main, text: "x", mode: "default" })).rejects.toMatchObject({ code: "needs_mode" });
            await expect(app.ask("orchestrate.start", { cwd: iso.home, text: "x", mode: "auto" })).rejects.toMatchObject({ code: "not_git" });
            await expect(app.ask("orchestrate.start", { cwd: main, text: "  ", mode: "auto" })).rejects.toMatchObject({ code: "invalid" });
            // Work the tests before left going is back in this engine too.
            expect([...app.engine.runtimes.values()].filter((rt) => rt.ws.cwd.startsWith(main))).toEqual([]);
            expect(kit.git(main, "worktree", "list").split("\n")).toHaveLength(1);
        } finally {
            await app.engine.stop();
        }
    }, 20_000);
});
