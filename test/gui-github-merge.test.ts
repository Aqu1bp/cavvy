// The merge box (gui/src/lib/github-merge.ts) against the table in docs/pull-requests.md, "Merging": what it says
// first and what it offers, for each state GitHub reports. The pull requests are the demo's (gui/src/lib/github-demo.ts),
// read as the page reads them, so the sample data and the box are checked against each other too.

import { describe, expect, test } from "bun:test";
import type { GhPrDetail } from "../src/github/types";
import { demoGithub } from "../gui/src/lib/github-demo";
import { deleteBranchChoice, mergeBox, pickMethod } from "../gui/src/lib/github-merge";

const demo = demoGithub("demo");
const where = { cwd: "/demo", repo: "acme/platform" };
const pr = async (number: number) => (await demo.call("github.pr", { ...where, number })) as GhPrDetail;
const kinds = (d: GhPrDetail, o?: { archived?: boolean }) => mergeBox(d, o).offers.map((x) => x.kind);

describe("the merge box says whether it can merge, then how", () => {
    test("ready: Merge, with the methods the repository allows; a failed check that isn't required is said", async () => {
        const box = mergeBox(await pr(128));
        expect(box.headline).toBe("Ready to merge");
        expect(box.lines).toEqual(["1 check failed"]);
        expect(box.offers).toEqual([{ kind: "merge", methods: ["squash", "merge", "rebase"], admin: false, queue: false }]);
    });

    test("draft: Ready for review", async () => {
        const box = mergeBox(await pr(131));
        expect(box.headline).toBe("Draft");
        expect(box.offers).toEqual([{ kind: "ready" }]);
    });

    test("conflicts: Resolve in a session, Open on GitHub", async () => {
        const box = mergeBox(await pr(127));
        expect(box.headline).toBe("Conflicts with `main`");
        expect(box.tone).toBe("bad");
        expect(box.offers.map((o) => o.kind)).toEqual(["resolve", "github"]);
    });

    test("behind: Update branch, with rebase in its menu where allowed", async () => {
        const box = mergeBox(await pr(126));
        expect(box.headline).toBe("Behind `main`");
        expect(box.offers).toEqual([{ kind: "update", rebase: true }]);
        const noRebase = await pr(126);
        noRebase.merge.methods = ["squash"];
        expect(mergeBox(noRebase).offers).toEqual([{ kind: "update", rebase: false }]);
        const fork = await pr(126);
        fork.viewer.canUpdateBranch = false;
        expect(mergeBox(fork).offers).toEqual([]);
    });

    test("changes requested, review required: who and how many, and auto-merge where allowed", async () => {
        const changes = mergeBox(await pr(125));
        expect(changes.headline).toBe("Changes requested by kim");
        expect(changes.offers.map((o) => o.kind)).toEqual(["auto"]);
        const review = await pr(124);
        expect(mergeBox(review).headline).toBe("Needs 1 approving review");
        review.merge.reviewsNeeded = undefined;
        expect(mergeBox(review).headline).toBe("Needs an approving review");
        review.merge.autoMergeAllowed = false;
        expect(mergeBox(review).offers).toEqual([]);
    });

    test("required checks failing: the checks named, nothing to merge with", async () => {
        const box = mergeBox(await pr(123));
        expect(box.headline).toBe("2 required checks failing");
        expect(box.checks.map((c) => c.name)).toEqual(["test (unit)", "test (e2e)"]);
        expect(box.offers).toEqual([]);
    });

    test("required checks pending: Merge when ready", async () => {
        const box = mergeBox(await pr(122));
        expect(box.headline).toBe("Waiting on 3 checks");
        expect(box.offers).toEqual([{ kind: "auto", methods: ["squash", "merge", "rebase"], queue: false, stack: false }]);
    });

    test("auto-merge on: it says so, who turned it on, and Turn off", async () => {
        const box = mergeBox(await pr(121));
        expect(box.headline).toBe("Merges by itself when ready (squash)");
        expect(box.lines).toEqual(["Turned on by kim", "Waiting on 1 check"]);
        expect(box.offers).toEqual([{ kind: "autoOff" }]);
    });

    test("GitHub hasn't worked it out: Checking…, nothing offered", async () => {
        const box = mergeBox(await pr(120));
        expect(box.headline).toBe("Checking…");
        expect(box.offers).toEqual([]);
    });

    test("blocked by rules: Open on GitHub; an admin has Merge without waiting in a menu", async () => {
        const d = await pr(119);
        expect(mergeBox(d).headline).toBe("Blocked by the repository's rules");
        expect(kinds(d)).toEqual(["github", "admin"]);
        d.viewer.canMergeAsAdmin = false;
        expect(kinds(d)).toEqual(["github"]);
    });

    test("no right to merge: one line says why, nothing offered", async () => {
        const box = mergeBox(await pr(118));
        expect(box.headline).toBe("Only people with write access can merge.");
        expect(box.offers).toEqual([]);
    });

    test("in the merge queue: its place, and Remove from queue; a base with a queue joins it", async () => {
        const queued = await pr(117);
        expect(mergeBox(queued).headline).toBe("3rd in the queue");
        expect(kinds(queued)).toEqual(["dequeue"]);
        queued.merge.queue = {};
        expect(mergeBox(queued).offers).toEqual([{ kind: "merge", methods: ["squash", "merge", "rebase"], admin: false, queue: true }]);
        // Waiting on checks, where the repository has a queue and no auto-merge: Merge when ready still joins the queue.
        const waiting = await pr(122);
        Object.assign(waiting.merge, { queue: {}, autoMergeAllowed: false });
        expect(mergeBox(waiting).offers).toEqual([{ kind: "auto", methods: ["squash", "merge", "rebase"], queue: true, stack: false }]);
    });

    test("merged and closed: said, nothing offered; an archived repository offers nothing to change", async () => {
        expect(mergeBox(await pr(110))).toMatchObject({ headline: "Merged by kim", offers: [] });
        expect(mergeBox(await pr(109))).toMatchObject({ headline: "Closed", offers: [] });
        expect(kinds(await pr(128), { archived: true })).toEqual([]);
        expect(kinds(await pr(131), { archived: true })).toEqual([]);
    });
});

describe("stacks", () => {
    test("one that isn't at the bottom warns where it merges, and can still merge", async () => {
        const d = await pr(112);
        d.merge.blockers = [];
        const box = mergeBox(d);
        expect(box.lines).toEqual(["This merges into #111's branch, not `main`."]);
        expect(box.offers.map((o) => o.kind)).toEqual(["merge", "open"]);
        expect(box.offers.at(-1)).toEqual({ kind: "open", number: 111 });
    });

    test("the bottom one says nothing of the stack", async () => {
        expect(mergeBox(await pr(111)).lines).toEqual([]);
    });

    test("its base merged, the branch kept: Retarget to the stack's base", async () => {
        const box = mergeBox(await pr(115));
        expect(box.lines).toContain("Its base, `flags-1-table`, is merged.");
        expect(box.offers).toContainEqual({ kind: "retarget", to: "main" });
    });

    test("a stack GitHub knows can merge as a whole when ready", async () => {
        const d = await pr(112);
        expect(mergeBox(d).offers).toContainEqual({ kind: "auto", methods: ["squash", "merge", "rebase"], queue: false, stack: true });
    });
});

describe("the Merge dialog", () => {
    test("the button does the method used last here, else GitHub's default, else the first allowed", () => {
        expect(pickMethod(["squash", "merge", "rebase"], "rebase", "squash")).toBe("rebase");
        expect(pickMethod(["squash", "merge"], "rebase", "merge")).toBe("merge");
        expect(pickMethod(["squash", "merge"], undefined, "rebase")).toBe("squash");
        expect(pickMethod([], "merge", "merge")).toBeUndefined();
    });

    test("Delete branch: ticked where you may, fixed where the repository deletes them, not there for a fork's", async () => {
        const d = await pr(128);
        // Open, as GitHub answers for it: nobody "can delete the head ref" yet. Those who may push to the repository may.
        expect(d.viewer.canDeleteHeadRef).toBe(false);
        expect(deleteBranchChoice(d, { defaultBranch: "main" })).toEqual({ shown: true, checked: true, fixed: false });
        d.merge.deleteBranchOnMerge = true;
        expect(deleteBranchChoice(d)).toEqual({ shown: true, checked: true, fixed: true });
        d.merge.deleteBranchOnMerge = false;
        // Not the repository's default branch (a pull request from it), nor for someone who can only read or triage.
        expect(deleteBranchChoice({ ...d, head: { ...d.head, ref: "main" } }, { defaultBranch: "main" }).shown).toBe(false);
        expect(deleteBranchChoice({ ...d, viewer: { ...d.viewer, permission: "triage" } }).shown).toBe(false);
        expect(deleteBranchChoice({ ...d, viewer: { ...d.viewer, permission: "read", canDeleteHeadRef: true } }).shown).toBe(true);
        // A fork's branch isn't this repository's to delete; one already gone has nothing to delete.
        expect(deleteBranchChoice(await pr(118)).shown).toBe(false);
        expect(deleteBranchChoice({ ...d, head: { ...d.head, deleted: true } }).shown).toBe(false);
    });

    test("blocked with required checks still to report is waiting on them, with Merge when ready", async () => {
        const d = await pr(128);
        d.merge.blockers = ["blocked"];
        d.checks.items = [{ ...d.checks.items[0]!, name: "check", status: "pending", required: true, expected: true }];
        const box = mergeBox(d);
        expect(box.headline).toBe("Waiting on 1 check");
        expect(box.checks.map((c) => c.name)).toEqual(["check"]);
        expect(box.offers.map((x) => x.kind)).toContain("auto");
        // Blocked for something else too, or with nothing pending: as GitHub says it.
        d.checks.items = [];
        expect(mergeBox(d).headline).toBe("Blocked by the repository's rules");
    });
});
