// What the Pull requests and Issues screens work out (gui/src/lib/github.ts): grouping, checks, where comments sit.

import { describe, expect, test } from "bun:test";
import { checkGroups, checkWords, draftOf, fileTree, githubWords, issuePrompt, jobPrompt, pullGroups, refOf, reviewParts, threadComment, timeline } from "../gui/src/lib/github";
import { buildComment } from "../gui/src/lib/review-comments";
import { parsePatch } from "../src/server/github/patch";
import type { GhCheck, GhFile, GhPull, GhPullRow, GhThread } from "../src/server/github/types";

const pr = (number: number, over: Partial<GhPullRow> = {}): GhPullRow => ({ number, title: `t${number}`, state: "open", author: { login: "ann" }, head: `b${number}`, base: "main", labels: [], added: 0, removed: 0, files: 0, comments: 0, updatedAt: 0, ...over });

describe("the list", () => {
    test("what waits on the person first, then their own, then the rest", () => {
        const g = pullGroups([pr(1), pr(2, { author: { login: "me" } }), pr(3, { reviewAsked: true })], "me", true);
        expect(g.map((x) => [x.id, x.items.map((i) => i.pull.number)])).toEqual([["asked", [3]], ["mine", [2]], ["rest", [1]]]);
        expect(pullGroups([pr(1), pr(2, { author: { login: "me" } })], "me", false).map((x) => x.id)).toEqual(["rest"]);
    });
    test("a stack stays together, top first, where its most pressing one belongs", () => {
        const g = pullGroups([pr(9), pr(1, { head: "a", reviewAsked: true }), pr(2, { head: "b", base: "a" })], "me", true);
        expect(g.map((x) => [x.id, x.items.map((i) => i.pull.number)])).toEqual([["asked", [2, 1]], ["rest", [9]]]);
        expect(g[0]!.items.map((i) => i.link)).toEqual([{ above: false, below: true, size: 2 }, { above: true, below: false, size: 2 }]);
    });
    test("two on the same one: each is listed once", () => {
        const g = pullGroups([pr(3, { head: "c", base: "a" }), pr(2, { head: "b", base: "a" }), pr(1, { head: "a" })], "me", false);
        expect(g[0]!.items.map((i) => i.pull.number).sort()).toEqual([1, 2, 3]);
    });
    test("merged ones aren't stacked", () => {
        expect(pullGroups([pr(1, { head: "a", state: "merged" }), pr(2, { base: "a", state: "merged" })], "me", false)[0]!.items.every((i) => !i.link)).toBe(true);
    });
});

describe("checks", () => {
    const c = (name: string, status: GhCheck["status"], over: Partial<GhCheck> = {}): GhCheck => ({ id: name, name, group: "CI", status, ...over });
    test("in words", () => {
        expect(checkWords({ passed: 3, failed: 1, pending: 1 })).toBe("1 of 5 failed");
        expect(checkWords({ passed: 3, failed: 0, pending: 1 })).toBe("3 of 4 done");
        expect(checkWords({ passed: 3, failed: 0, pending: 0 })).toBe("All 3 checks passed");
        expect(checkWords({ passed: 1, failed: 0, pending: 0 })).toBe("1 check passed");
    });
    test("the workflow with something wrong comes first, its failure on top", () => {
        const g = checkGroups([c("a", "passed", { group: "Docs" }), c("b", "passed"), c("c", "failed")]);
        expect(g.map((x) => [x.name, x.checks.map((k) => k.name)])).toEqual([["CI", ["c", "b"]], ["Docs", ["a"]]]);
    });
    test("bars run from the first start to the last end; a running one reaches now", () => {
        const [a, b] = [c("a", "passed", { startedAt: 1000, endedAt: 6000 }), c("b", "pending", { startedAt: 6000 })];
        const t = timeline([a, b], 11_000)!;
        expect(t.at(a)).toEqual({ left: 0, width: 50 });
        expect(t.at(b)).toEqual({ left: 50, width: 50 });
    });
    test("a status posted at one moment, or one check alone, has no bar", () => {
        const s = c("s", "passed", { startedAt: 1000 });
        expect(timeline([s], 5000)).toBeUndefined();
        const alone = c("a", "passed", { startedAt: 1000, endedAt: 2000 });
        expect(timeline([s, alone], 5000)!.at(alone)).toBeUndefined();
    });
});

const patch = "@@ -1,4 +1,5 @@\n one\n-two\n+TWO\n+more\n three\n four";
const file = (path: string, p = patch): GhFile => ({ path, status: "modified", added: 2, removed: 1, hunks: parsePatch(p).hunks });
const thread = (over: Partial<GhThread>): GhThread => ({ id: "T", path: "a.ts", side: "new", resolved: false, outdated: false, canResolve: true, comments: [], ...over });

describe("comments on lines", () => {
    test("a thread sits under its lines, by its side's numbers", () => {
        expect(threadComment(thread({ line: 3, startLine: 2 }), file("a.ts"))).toMatchObject({ id: "t:T", start: { side: "new", line: 2 }, end: { side: "new", line: 3 } });
        expect(threadComment(thread({ line: 2, side: "old" }), file("a.ts"))!.end).toEqual({ side: "old", line: 2 });
        expect(threadComment(thread({ line: 40 }), file("a.ts"))).toBeUndefined();
        expect(threadComment(thread({}), file("a.ts"))).toBeUndefined();
    });
    const lines = file("a.ts").hunks[0]!.lines;
    const draft = (from: number, to: number, path = "a.ts") => buildComment({ id: "d", path, lines: lines.slice(from, to), before: lines.slice(0, from), after: lines.slice(to), text: "why" })!;
    test("a draft goes to GitHub by where its lines are now", () => {
        expect(draftOf(draft(2, 4), file("a.ts"))).toEqual({ path: "a.ts", line: 3, startLine: 2, side: "new", body: "why" });
        expect(draftOf(draft(1, 2), file("a.ts"))).toEqual({ path: "a.ts", line: 2, side: "old", body: "why" });
        // Ten lines were added above since.
        const later = file("a.ts", patch.replace("-1,4 +1,5", "-11,4 +11,5"));
        expect(draftOf(draft(2, 4), later)).toMatchObject({ line: 13, startLine: 12 });
    });
    test("one whose lines are gone goes into the review's text, so it isn't lost", () => {
        const r = reviewParts([draft(2, 4), draft(2, 4, "gone.ts")], [file("a.ts")], "Looks good ");
        expect(r.comments).toHaveLength(1);
        expect(r).toMatchObject({ moved: 1, body: "Looks good\n\n`gone.ts`: why" });
    });
});

test("files sit under their folders, and a folder of one folder is one row", () => {
    expect(fileTree([file("src/server/github/b.ts"), file("src/server/github/a.ts"), file("README.md")]).map((r) => [r.kind, r.name, r.depth])).toEqual([["dir", "src/server/github", 0], ["file", "a.ts", 1], ["file", "b.ts", 1], ["file", "README.md", 0]]);
    expect(fileTree([file("src/a.ts"), file("src/x/b.ts")]).map((r) => r.name)).toEqual(["src", "x", "b.ts", "a.ts"]);
});

describe("words", () => {
    test("#12 links here, except in code, links and addresses; hidden notes are left out", () => {
        expect(githubWords("See #12, (#3)", "o/r")).toBe("See [#12](https://github.com/o/r/issues/12), ([#3](https://github.com/o/r/issues/3))");
        for (const same of ["`#12`", "```\n#12\n```", "[a #12](https://x.dev)", "https://x.dev/#12", "color#12", "`<!-- kept -->`"]) expect(githubWords(same, "o/r")).toBe(same);
        expect(githubWords("a<!-- fill\nthis in -->b", "o/r")).toBe("ab");
    });
    test("an address of this repository opens here, another's doesn't", () => {
        expect(refOf("https://github.com/O/R/pull/5#discussion_r1", "o/r")).toEqual({ number: 5, pull: true });
        expect(refOf("https://github.com/o/r/issues/5", "o/r")).toEqual({ number: 5, pull: false });
        for (const no of ["https://github.com/o/other/pull/5", "https://github.com/o/r/pull/5/files", "https://evil.dev/o/r/pull/5"]) expect(refOf(no, "o/r")).toBeUndefined();
    });
    test("what an agent is asked names the pull request and the work", () => {
        const p = { ...pr(7), url: "https://github.com/o/r/pull/7", checkRuns: [{ id: "1", name: "test", group: "CI", status: "failed" }, { id: "2", name: "lint", group: "CI", status: "passed" }, { id: "3", name: "e2e", group: "CI", status: "cancelled" }] } as unknown as GhPull;
        expect(jobPrompt("checks", p)).toContain("These checks failed: CI / test, CI / e2e.");
        expect(jobPrompt("conflicts", p)).toContain("conflicts with main");
        expect(jobPrompt("work", p)).toBe("Pull request #7: t7\nhttps://github.com/o/r/pull/7\n\n");
        expect(issuePrompt({ number: 3, title: "Bug", url: "u", body: " It breaks " } as any)).toBe("Issue #3: Bug\nu\n\nIt breaks\n\n");
    });
});
