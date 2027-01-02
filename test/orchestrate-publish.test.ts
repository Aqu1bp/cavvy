// The pull request a team opens once the whole has passed its check (src/server/orchestrator.ts openPull), with a fake
// gh and a local remote (test/helpers/git-publish.ts).

import { afterAll, expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import { publishFixtures } from "./helpers/git-publish";
import { call, FINISH, plain, teamKit, until, used } from "./helpers/team";

const iso = isolate();
const publish = publishFixtures(iso.home);
const kit = await teamKit(iso.home);
const { trustUntilExit } = await import("../src/config/trust");
afterAll(() => {
    kit.cleanup();
    publish.cleanup();
    iso.cleanup();
});
const repo = () => {
    const r = publish.repo(true);
    publish.git(r.cwd, "checkout", "-q", "main");
    trustUntilExit(r.cwd);
    return r;
};
const created = (state: string) => publish.calls(state).filter((c) => c[0] === "pr" && c[1] === "create");
const pushes = (state: string) => publish.calls(state, ".git-calls").filter((c) => c.includes("push"));

test("opened by Cavvy once the whole has passed, not before, and never into main directly", async () => {
    const r = repo();
    let early = 0;
    kit.script = (a) =>
        plain(a, {
            checker: (x) => {
                if (x.text.includes("# Check the whole work") && !used(x, "GiveVerdict")) early += pushes(r.state).length;
                return undefined;
            },
        });
    const t = await kit.start(r.cwd);
    try {
        await t.ends(t.id);
        const v = t.view(t.id);
        expect([v.state, v.pr]).toEqual(["done", "https://github.com/example/project/pull/7"]);
        expect(v.left).toEqual(["Pick a licence"]);
        expect(early).toBe(0);
        const [pr] = created(r.state);
        expect(created(r.state)).toHaveLength(1);
        expect(pr).toContain(FINISH.pull_request.title);
        expect(pr![pr!.indexOf("--base") + 1]).toBe("main");
        expect(pr).not.toContain("--draft");
        // What's on the remote is the work's branch, as it was checked; main there is as it was.
        const there = publish.git(r.remote, "rev-parse", v.branch);
        expect(there).toBe(publish.git(r.cwd, "rev-parse", v.branch));
        expect(publish.git(r.remote, "rev-parse", "main")).toBe(publish.git(r.cwd, "rev-parse", "main"));
        expect(t.notified()).toEqual([[t.id, "done", "Done: the pull request is open"]]);
        // The user asks for more: once that has passed too, it's in the same pull request.
        kit.script = (a) =>
            plain(a, {
                lead: (x) => {
                    if (x.last.includes("the work is done")) return { text: "All in." };
                    if (x.last.includes("Every task is in")) return call("FinishWork", FINISH);
                    return used(x, "PlanTasks") === 1 ? call("PlanTasks", { tasks: [{ title: "three.txt", brief: "Write three.txt", done_when: "three.txt is there" }] }) : { text: "Waiting." };
                },
            });
        await t.ask("session.send", { id: t.id, text: "Add three.txt too" });
        await until("the work to go on", () => t.view(t.id).state === "working");
        await until("its end", () => t.view(t.id).state === "done");
        expect(t.view(t.id).tasks).toHaveLength(3);
        expect(publish.git(r.remote, "rev-parse", v.branch)).toBe(publish.git(r.cwd, "rev-parse", v.branch));
        expect(publish.git(r.remote, "ls-tree", "--name-only", v.branch)).toContain("three.txt");
        expect(created(r.state)).toHaveLength(1);
    } finally {
        await t.engine.stop();
    }
}, 40_000);

test("signed out of GitHub, the work is done all the same and what's left says so", async () => {
    const r = repo();
    process.env.FAKE_PUBLISH_MODE = "unauthenticated";
    kit.script = plain;
    const t = await kit.start(r.cwd);
    try {
        await t.ends(t.id);
        const v = t.view(t.id);
        expect([v.state, v.pr]).toEqual(["done", undefined]);
        expect(v.left).toEqual(["Pick a licence", "Sign in to GitHub, then create the pull request."]);
        expect(created(r.state)).toHaveLength(0);
    } finally {
        delete process.env.FAKE_PUBLISH_MODE;
        await t.engine.stop();
    }
}, 40_000);

test("none when the user's words say not to, and none while the whole doesn't pass", async () => {
    const r = repo();
    kit.script = (a) => plain(a, { lead: (x) => (x.last.includes("Every task is in") ? call("FinishWork", { summary: "s", no_pull_request: "The user said: no PR" }) : undefined) });
    const t = await kit.start(r.cwd);
    try {
        await t.ends(t.id);
        expect([t.view(t.id).state, t.view(t.id).left]).toEqual(["done", []]);
    } finally {
        await t.engine.stop();
    }
    const again = repo();
    kit.script = (a) => plain(a, { checker: (x) => (x.text.includes("# Check the whole work") && !used(x, "GiveVerdict") ? call("GiveVerdict", { pass: false, findings: "Half is missing" }) : undefined), lead: (x) => (x.last.includes("The check of the whole against") ? call("FinishWork", FINISH) : undefined) });
    const bad = await kit.start(again.cwd);
    try {
        await until("the pause", () => bad.view(bad.id).state === "paused");
        expect(bad.view(bad.id).note).toBe("The last 10 checks all found something to fix.");
        for (const s of [r.state, again.state]) expect([pushes(s), created(s)]).toEqual([[], []]);
    } finally {
        await bad.engine.stop();
    }
}, 60_000);
