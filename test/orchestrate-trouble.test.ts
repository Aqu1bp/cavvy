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
                    if (x.text.includes("# Task: one.txt") && !blocked) return used(x, "Bash") ? ((blocked = true), call("FinishTask", { report: "Tried.", blocked: "No compiler here." })) : commit("half.txt");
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
            // The tries that came to nothing too: only the work's own folder is left.
            await until("their folders to go", () => kit.git(t.main, "worktree", "list").split("\n").length === 2);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("a check of the whole that finds something isn't the end: it's put right, and checked with what was found before", async () => {
        const briefs: string[] = [];
        kit.script = (a) =>
            plain(a, {
                checker: (x) => {
                    if (!x.text.includes("# Check the whole work") || used(x, "GiveVerdict")) return undefined;
                    briefs.push(x.text);
                    return briefs.length < 5 ? call("GiveVerdict", { pass: false, findings: `three.txt is missing (${briefs.length})` }) : undefined;
                },
                lead: (x) => (x.last.includes("The check of the whole against the user's words found this") ? call("FinishWork", FINISH) : undefined),
            });
        const t = await kit.start(kit.repo("rounds"));
        try {
            await t.ends(t.id);
            expect([t.view(t.id).state, briefs.length]).toEqual(["done", 5]);
            expect(briefs[0]).not.toContain("What the check before found");
            expect(briefs[4]).toContain("three.txt is missing (4)");
            expect(t.notified()).toEqual([[t.id, "done", "Done and checked"]]);
            // Nobody works in any of these any more: the user's folder and the lead's are left.
            await until("the checks' worktrees to go", () => kit.git(t.main, "worktree", "list").split("\n").length === 2);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("it can't go on without the user: it pauses once the lead has said so, and a message goes on", async () => {
        const long = "x".repeat(300);
        const answers: string[] = [];
        kit.script = (a) =>
            plain(a, {
                lead: (x) => {
                    if (x.text.includes("Here it is")) return undefined;
                    if (x.messages.at(-1)?.role === "tool" && used(x, "FinishWork")) answers.push(x.last);
                    if (x.last.includes("Every task is in") || used(x, "FinishWork") === 1) return call("FinishWork", { summary: "s", needs_user: used(x, "FinishWork") ? "Add a Stripe test key" : long });
                    return used(x, "FinishWork") ? { text: "I need a Stripe test key." } : undefined;
                },
            });
        const t = await kit.start(kit.repo("needs"));
        try {
            await until("the pause", () => t.view(t.id).state === "paused");
            expect(t.view(t.id).note).toBe("Add a Stripe test key");
            expect(answers[0]).toContain("one sentence");
            expect(JSON.stringify(t.engine.runtimes.get(t.id)!.session.messages.at(-1))).toContain("I need a Stripe test key.");
            expect(t.notified()).toEqual([[t.id, "error", "Paused: Add a Stripe test key"]]);
            kit.script = (a) => plain(a, { lead: (x) => (x.last.includes("Here it is") ? call("FinishWork", FINISH) : undefined) });
            await t.ask("session.send", { id: t.id, text: "Here it is" });
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("what the user writes meanwhile is what the work is checked against, written during the last check too", async () => {
        const briefs: string[] = [];
        let wrote = 0;
        let t: Awaited<ReturnType<typeof kit.start>>;
        kit.script = async (a) =>
            plain(a, {
                checker: (x) => {
                    if (!x.text.includes("# Check the whole work") || used(x, "GiveVerdict")) return undefined;
                    briefs.push(x.text);
                    return undefined;
                },
                lead: (x) => (x.last.includes("the user wrote to one of you since") ? call("FinishWork", FINISH) : undefined),
            });
        const script = kit.script;
        kit.script = async (a) => {
            if (!wrote && a.text.includes("# Task: one.txt")) wrote++, await t.ask("session.send", { id: t.id, text: "Keep them under 150 words" });
            if (wrote === 1 && a.text.includes("# Check the whole work")) wrote++, await t.ask("session.send", { id: t.id, text: "And in French" }), await until("the lead to hear", () => !t.engine.runtimes.get(t.id)!.busy);
            return script(a);
        };
        t = await kit.start(kit.repo("words"));
        try {
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
            expect(briefs).toHaveLength(2);
            expect(briefs[0]).toContain("> Keep them under 150 words");
            expect(briefs[0]).not.toContain("And in French");
            expect(briefs[1]).toMatch(/> Keep them under 150 words\s+> And in French/);
            expect(briefs[1]!.split("> Write one.txt and two.txt")).toHaveLength(2);
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("Esc in the lead's chat stops the lead alone: its team goes on, and it does when written to", async () => {
        let inLead = false;
        kit.script = async (a) => {
            if (a.last.includes("how is it going") && !inLead) (inLead = true), await Bun.sleep(3000);
            if (a.text.includes("# Task: one.txt") && !used(a, "Bash")) await until("the lead", () => inLead), await Bun.sleep(300);
            return plain(a);
        };
        const t = await kit.start(kit.repo("esc"));
        try {
            await until("a worker", () => t.view(t.id).tasks[0]?.state === "working");
            // Nothing of the lead's runs: nothing to stop.
            await until("the lead to rest", () => !t.engine.runtimes.get(t.id)!.busy);
            await t.ask("session.interrupt", { id: t.id });
            expect(t.view(t.id).held).toBeUndefined();
            await t.ask("session.send", { id: t.id, text: "how is it going" });
            await until("its reply", () => inLead);
            await t.ask("session.interrupt", { id: t.id });
            expect(t.view(t.id)).toMatchObject({ state: "working", held: true });
            await until("the team to finish", () => t.view(t.id).tasks.every((x) => x.state === "done"));
            await Bun.sleep(500);
            expect([t.view(t.id).state, t.engine.runtimes.get(t.id)!.busy]).toEqual(["working", false]);
            expect(t.engine.summaryOf(t.engine.runtimes.get(t.id)!).status).toBe("idle");
            await t.ask("session.send", { id: t.id, text: "go on" });
            await t.ends(t.id);
            expect(t.view(t.id).state).toBe("done");
        } finally {
            await t.engine.stop();
        }
    }, 40_000);

    test("a folder with what its agents installed, or left lying about in the last check, goes too", async () => {
        const main = kit.repo("leftovers");
        kit.script = (a) =>
            plain(a, {
                checker: (x) => (x.text.includes("# Check the whole work") && !used(x, "Bash") ? bash("mkdir node_modules && echo x > node_modules/a && echo y > out.log && echo z >> readme.txt") : undefined),
                worker: (x) => (!used(x, "Bash") ? bash(`printf 'node_modules\n' > .gitignore; mkdir -p node_modules && echo x > node_modules/a; f=${x.text.match(/# Task: (\S+)/)![1]}; echo $f > $f && git add -A && git commit -qm $f`) : undefined),
            });
        const t = await kit.start(main);
        try {
            await t.ends(t.id);
            await until("the worktrees to go", () => kit.git(main, "worktree", "list").split("\n").length === 2);
            expect(JSON.stringify(await t.ask("session.open", { id: t.view(t.id).tasks[0]!.session! }))).not.toContain("folder is gone");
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
