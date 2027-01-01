// What the Pull requests and Issues screens work out (gui/src/lib/github.ts): grouping, checks, where comments sit.

import { describe, expect, test } from "bun:test";
import { reviewsByPath, sameFileReview, checkGroups, checkWords, draftOf, fileTree, guideFile, githubWords, issuePrompt, jobPrompt, landed, looseThreads, mergeAsk, mergeFacts, pullGroups, otherPull, readIn, refOf, repoAt, reviewParts, reviewWords, threadComment, timeline, timelineRows } from "../gui/src/lib/github";
import { itemChanges, titleProblem } from "../src/server/github/edits";
import { buildComment } from "../src/transcript/review-comments";
import { parsePatch } from "../src/server/github/patch";
import type { GhCheck, GhEvent, GhFile, GhPull, GhPullRow, GhThread } from "../src/server/github/types";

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

test("what goes with a review is only what there is", () => {
    expect(reviewWords({ comments: [1], moved: 0 })).toBe("With 1 comment on lines");
    expect(reviewWords({ comments: [], moved: 1 })).toBe("1 comment on changed lines goes in the text");
    expect(reviewWords({ comments: [1, 2], moved: 2 })).toBe("With 2 comments on lines. 2 comments on changed lines go in the text");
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
    test("read again while something is going, and for a minute after a push that has none yet", () => {
        const d = (over: object) => ({ state: "open", merge: { status: "ready" }, updatedAt: 0, ...over }) as unknown as GhPull;
        expect(readIn(d({ checks: { passed: 1, failed: 0, pending: 1 } }), 1e6)).toBe(20_000);
        expect(readIn(d({}), 5000)).toBe(8000);
        expect(readIn(d({ merge: { status: "ready", auto: { by: "me", method: "squash" } } }), 5000)).toBe(8000);
        expect(readIn(d({}), 61_000)).toBeUndefined();
        expect(readIn(d({ state: "merged" }), 5000)).toBeUndefined();
        expect(readIn(d({ checks: { passed: 1, failed: 0, pending: 0 } }), 5000)).toBeUndefined();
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

test("a guide shows only the requested hunks, in order, without changing the whole file", () => {
    const f = file("a.ts", "@@ -1 +1 @@\n-old\n+first\n@@ -18 +18 @@\n-other\n+second");
    const [first, second] = f.hunks;
    expect(f.hunks).toHaveLength(2);
    expect(guideFile(f, [1, 7, 0])).toEqual({ ...f, hunks: [second, first] });
    expect(guideFile(f, []).hunks).toEqual([]);
    expect(guideFile(f)).toBe(f);
    expect(f.hunks).toEqual([first, second]);
});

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
        expect(r.unplaced).toEqual([{ id: "d", label: "gone.ts, lines 2–3", text: "why" }]);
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
    test("a link to another repository never opens the same number here", () => {
        const url = "https://github.com/owner/one/pull/5";
        const d = { url } as GhPull;
        expect(repoAt(url)).toBe("owner/one");
        expect(repoAt(undefined)).toBe("");
        expect(otherPull(url.toLowerCase().replace("one", "ONE"), d)).toBe(false);
        expect(otherPull("https://github.com/owner/two/pull/5", d)).toBe(true);
        expect(otherPull(url, undefined, "not_found")).toBe(true);
        expect(otherPull(url, undefined, "offline")).toBe(false);
        expect(otherPull(url, undefined)).toBe(false);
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

describe("whether it can merge", () => {
    const about = { repo: "o/r", canWrite: true, method: "squash", methods: ["squash", "merge"] };
    const pull = (over: object = {}) => ({ ...pr(1), merge: { status: "ready" }, reviewers: [], threads: [], about, checks: { passed: 2, failed: 0, pending: 0 }, ...over }) as unknown as GhPull;
    test("ready, with the way it was picked to; a way that isn't allowed is left", () => {
        expect(mergeFacts(pull(), "merge")).toMatchObject({ live: true, ready: true, held: false, later: false, how: "merge", canDelete: true, past: false, tone: "ready", title: "Ready to merge", checks: "All 2 checks passed", base: "clear" });
        expect(mergeFacts(pull(), "rebase").how).toBe("squash");
    });
    test("a failed check or someone against it holds it back, though GitHub lets it in", () => {
        expect(mergeFacts(pull({ checks: { passed: 1, failed: 1, pending: 0 } }))).toMatchObject({ held: true, tone: "stopped", title: "Checks failed" });
        const against = mergeFacts(pull({ reviewers: [{ login: "ann", state: "changes", asked: true }, { login: "bo", state: "approved", asked: true }] }));
        // One asked again hasn't approved, and still stands against it.
        expect(against).toMatchObject({ held: true, title: "Changes requested", against: "ann asked for changes", approved: undefined, waiting: "Waiting for ann and bo" });
    });
    test("not yet: when it's ready, past the rules, or in a queue", () => {
        const f = mergeFacts(pull({ merge: { status: "blocked", canAuto: true, admin: true, missing: ["a", "b", "c", "d"] }, decision: "required" }));
        expect(f).toMatchObject({ ready: false, later: true, past: true, tone: "waiting", title: "Not ready to merge", missing: "Waiting for 4 required checks", waiting: "Needs a review", base: undefined });
        expect(mergeFacts(pull({ merge: { status: "conflicts", admin: true } }))).toMatchObject({ past: false, tone: "stopped", base: "conflicts" });
        expect(mergeFacts(pull({ merge: { status: "behind", canUpdate: true } }))).toMatchObject({ title: "Behind its base", base: "behind" });
        expect(mergeFacts(pull({ merge: { status: "blocked", auto: {} } })).title).toBe("Merges when ready");
        expect(mergeFacts(pull({ state: "merged" }))).toMatchObject({ live: false, tone: "merged", title: "Merged" });
    });
    test("what's asked first", () => {
        const a = { base: "main", method: "squash" as const };
        expect(mergeAsk(a)).toBe("Squash and merge into main?");
        expect(mergeAsk(a, true)).toBe("Add to main's merge queue?");
        expect(mergeAsk({ ...a, admin: true }, true)).toBe("Merge past the requirements?");
    });
});

describe("what was said and done", () => {
    test("commits in a row together, and threads whose review isn't here on their own", () => {
        const events = [{ t: "commit", id: "1" }, { t: "commit", id: "2" }, { t: "review", id: "r" }, { t: "commit", id: "3" }] as unknown as GhEvent[];
        expect(timelineRows(events).map((r) => (r.kind === "commits" ? r.commits.length : r.event.t))).toEqual([2, "review", 1]);
        const threads = [{ id: "a", review: "r" }, { id: "b", review: "older" }, { id: "c" }] as unknown as GhThread[];
        expect(looseThreads(events, threads).map((t) => t.id)).toEqual(["b", "c"]);
    });
    test("what was just said is there from GitHub's yes, before it's read again", () => {
        const d = { about: { me: "me" }, title: "t", body: "b", events: [{ t: "comment", id: "c", body: "old", at: 1, author: { login: "ann" } }], threads: [thread({ comments: [{ id: "x", databaseId: 7, author: { login: "ann" }, body: "why?", at: 1 }] })] } as unknown as GhPull;
        landed(d, { do: "comment", body: "hi" }, 9);
        landed(d, { do: "reply", comment: 7, body: "because" }, 9);
        landed(d, { do: "edit-comment", comment: "x", body: "why not?" }, 9);
        landed(d, { do: "edit", body: "new" }, 9);
        landed(d, { do: "review", verdict: "comment", body: "", head: "h", comments: [{ path: "a.ts", line: 2, side: "new", body: "here" }] }, 9);
        expect([d.title, d.body]).toEqual(["t", "new"]);
        expect(d.events.map((e) => [e.t, e.author.login, "body" in e && e.body])).toEqual([["comment", "ann", "old"], ["comment", "me", "hi"], ["review", "me", ""]]);
        expect(d.threads.map((t) => t.comments.map((c) => c.body))).toEqual([["why not?", "because"], ["here"]]);
        // Under its review, not once more by itself.
        expect(looseThreads(d.events, d.threads).map((t) => t.id)).toEqual(["T"]);
        expect(threadComment(d.threads[1]!, file("a.ts"))?.end).toMatchObject({ side: "new", line: 2 });
    });
});

test("a file review counts unresolved threads and drafts, reading each path just once", () => {
    let reads = 0;
    const named = (path: string) => Object.defineProperty(thread({}), "path", { get: () => (reads++, path) });
    const open = Array.from({ length: 200 }, (_, n) => named(`dir/${n}.ts`));
    let checks = 0;
    const resolved = Object.defineProperty(thread({ path: "dir/1.ts" }), "resolved", { get: () => (++checks, true) });
    const draft = buildComment({ id: "pending", path: "dir/1.ts", lines: [{ t: "add", b: 1, text: "one" }], text: "Check me" })!;
    const by = reviewsByPath([...open, resolved], [draft, { ...draft, id: "moved", path: "1.ts" }]);
    expect(reads).toBe(200);
    expect(checks).toBe(0);
    for (let n = 0; n < 200; n++) expect(by.get(`dir/${n}.ts`)?.count).toBe(n === 1 ? 2 : 1);
    expect(reads).toBe(200);
    expect(checks).toBe(1);
    expect(by.get("dir/1.ts")!.threads).toEqual([open[1]!, resolved]);
    expect(by.get("dir/1.ts")!.drafts).toEqual([draft]);
    expect(by.get("1.ts")?.count).toBe(1);
});

test("removing another file's draft keeps editors, but replacing a thread or draft updates them", () => {
    const t = thread({ path: "one.ts" });
    const draft = buildComment({ id: "pending", path: "one.ts", lines: [{ t: "add", b: 1, text: "one" }], text: "why" })!;
    const before = reviewsByPath([t], [draft, { ...draft, id: "other", path: "gone.ts" }]).get("one.ts");
    const after = reviewsByPath([t], [draft]).get("one.ts");
    expect(sameFileReview(before, after)).toBe(true);
    expect(sameFileReview(before, reviewsByPath([{ ...t }], [draft]).get("one.ts"))).toBe(false);
    expect(sameFileReview(before, reviewsByPath([t], [{ ...draft, text: "how" }]).get("one.ts"))).toBe(false);
    expect(sameFileReview(before, reviewsByPath([t], []).get("one.ts"))).toBe(false);
    expect(sameFileReview(before, undefined)).toBe(false);
});

test("edits omit unchanged fields and never send a base with an issue", () => {
    const pr = { title: "Title", base: "main" };
    expect(itemChanges(pr, "Title  ", " ")).toBeUndefined();
    expect(itemChanges(pr, "   ", "other")).toBeUndefined();
    expect(itemChanges(pr, "Title", "other ")).toEqual({ do: "edit", base: "other" });
    expect(itemChanges(pr, "New", "main")).toEqual({ do: "edit", title: "New" });
    expect(itemChanges(pr, "New", "other")).toEqual({ do: "edit", title: "New", base: "other" });
    expect(itemChanges({ title: "Issue" }, "Task", "other")).toEqual({ do: "edit", title: "Task" });
    expect(titleProblem("x".repeat(256))).toBeUndefined();
    expect(titleProblem("x".repeat(257))).toContain("256");
});
