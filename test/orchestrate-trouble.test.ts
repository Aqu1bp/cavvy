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

    test("not started where it can't work by itself: another mode, no repository, no words", async () => {
        const app = await kit.open();
        try {
            const main = kit.repo("refused");
            await expect(app.ask("orchestrate.start", { cwd: main, text: "x", mode: "default" })).rejects.toMatchObject({ code: "needs_mode" });
            await expect(app.ask("orchestrate.start", { cwd: iso.home, text: "x", mode: "auto" })).rejects.toMatchObject({ code: "not_git" });
            await expect(app.ask("orchestrate.start", { cwd: main, text: "  ", mode: "auto" })).rejects.toMatchObject({ code: "invalid" });
            expect(app.engine.runtimes.size).toBe(0);
            expect(kit.git(main, "worktree", "list").split("\n")).toHaveLength(1);
        } finally {
            await app.engine.stop();
        }
    }, 20_000);
});
