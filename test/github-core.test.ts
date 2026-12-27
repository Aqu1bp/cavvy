// The Pull requests and Issues screens' core (src/server/github): what GitHub's answers become, what each action sends,
// and what is refused. GitHub is a stand-in here: no network and no gh.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { forgetGithub, ghError, github, githubDeps } = await import("../src/server/github/api");
const { parsePatch } = await import("../src/server/github/patch");
const { stackOf } = await import("../src/server/github/stack");
const { checksOf, counts, events, fileOf, issueRow, listGithub, logTail, mergeOf, pullRow, readCheckLog, readFiles, readPull, reviewersOf, searchQuery } = await import("../src/server/github/read");
const { actOnGithub, createIssue } = await import("../src/server/github/act");
const { guidePrompt, parseGuide, ReviewGuides } = await import("../src/server/github/guide");
const { RpcError } = await import("../src/server/rpc-error");
const { dropKept, githubViews, keepGuide, keepList, keptList, readGuide, saveGithubView } = await import("../src/server/github/store");
import type { GhAction, GhFile, GhGuide, GhRepo } from "../src/server/github/types";

const HEAD = "a".repeat(40);
const real = { ...githubDeps };
interface Sent { method?: string; path?: string; query?: string; vars?: any; body?: any; args: string[] }
let sent: Sent[] = [];
/** What GitHub answers a call with; nothing answers `{}`. */
let answer: (s: Sent) => { out?: unknown; err?: string; code?: number } | undefined = () => undefined;
githubDeps.repo = async () => "example/project";
githubDeps.ready = async () => {};
githubDeps.gh = (async (_cwd: string, args: string[], _signal: unknown, input?: string) => {
    const v = input ? JSON.parse(input) : undefined;
    const s: Sent = args[1] === "graphql"
        ? { query: v.query, vars: v.variables, args }
        : { method: args[args.indexOf("--method") + 1], path: args.find((a) => a.startsWith("repos/"))?.slice("repos/example/project/".length), body: v, args };
    sent.push(s);
    const r = answer(s) ?? {};
    return { out: typeof r.out === "string" ? r.out : JSON.stringify(r.out ?? (s.query ? { data: {} } : {})), err: r.err ?? "", code: r.code ?? 0 };
}) as typeof githubDeps.gh;
beforeEach(() => {
    sent = [];
    answer = () => undefined;
    forgetGithub();
});
afterAll(() => {
    Object.assign(githubDeps, real);
    forgetGithub();
    iso.cleanup();
});
const open = () => github("/repo");
const act = async (a: GhAction, number = 7) => actOnGithub(await open(), number, a);
const code = async (p: Promise<unknown>) => p.then(() => "none", (e) => e.code);

describe("reaching GitHub", () => {
    test("each failure has the code the app acts on, and words a person can use", () => {
        const at = (err: string, out = "") => { const e = ghError({ err, out }); return [e.code, e.message]; };
        expect(at("gh: Not Found (HTTP 404)")[0]).toBe("not_found");
        expect(at("gh: Bad credentials (HTTP 401)")).toEqual(["sign_in", "GitHub isn't signed in."]);
        expect(at("error connecting to api.github.com")).toEqual(["offline", "Can't reach GitHub."]);
        expect(at('Post "https://api.github.com/graphql": unexpected EOF')).toEqual(["offline", "Can't reach GitHub."]);
        expect(at('Get "https://api.github.com/repos/o/r": net/http: TLS handshake timeout')).toEqual(["offline", "Can't reach GitHub."]);
        expect(at("gh: API rate limit exceeded (HTTP 403)")[0]).toBe("rate");
        expect(at("gh: HTTP 409", JSON.stringify({ message: "Head branch was modified. Review and try the merge again." }))[0]).toBe("stale");
        expect(at("gh: HTTP 403", JSON.stringify({ message: "Must have admin rights to Repository." }))).toEqual(["forbidden", "Must have admin rights to Repository."]);
        // The field's own message, not "Validation Failed".
        expect(at("gh: Validation Failed (HTTP 422)", JSON.stringify({ message: "Validation Failed", errors: [{ message: "No commits between main and x" }] }))).toEqual(["refused", "No commits between main and x"]);
        expect(at("gh: Unprocessable Entity (HTTP 422)", JSON.stringify({ message: "Unprocessable Entity", errors: ["Can not approve your own pull request"] }))[1]).toBe("Can not approve your own pull request");
    });

    test("a part GitHub keeps back isn't the whole answer's failure, unless something was to be done", async () => {
        answer = () => ({ code: 1, err: "gh: no", out: { data: { viewer: { login: "me" } }, errors: [{ message: "Resource not accessible", type: "FORBIDDEN" }] } });
        const gh = await open();
        expect(await gh.query("query{viewer{login}}")).toEqual({ viewer: { login: "me" } });
        expect(await code(gh.query("mutation{x}", {}, true))).toBe("forbidden");
        answer = () => ({ code: 1, out: { data: { repository: null }, errors: [{ message: "Could not resolve to a Repository", type: "NOT_FOUND" }] } });
        expect(await code(gh.query("query{x}"))).toBe("not_found");
    });

    test("the folder and sign-in are checked once for calls in a row, and again after a sign-out", async () => {
        let checks = 0;
        githubDeps.ready = async () => { checks++; };
        await open();
        await open();
        expect(checks).toBe(1);
        answer = () => ({ code: 1, err: "gh: Bad credentials (HTTP 401)" });
        expect(await code((await open()).rest("GET", "pulls"))).toBe("sign_in");
        await open();
        expect(checks).toBe(2);
        githubDeps.ready = async () => {};
    });

    test("a folder that moved to another repository's branch is that one's at once", async () => {
        await open();
        githubDeps.repo = async () => "fork/project";
        try {
            expect((await open()).repo).toBe("fork/project");
        } finally {
            githubDeps.repo = async () => "example/project";
        }
    });

    test("the app's screens don't ask first; signed out or without gh, the first call says so", async () => {
        const ready = githubDeps.ready;
        const gh = githubDeps.gh;
        let checks = 0;
        githubDeps.ready = async () => { checks++; throw new RpcError("Pull requests need the GitHub CLI (gh).", "gh_missing"); };
        try {
            const straight = await github("/repo", undefined, true);
            await straight.rest("GET", "pulls");
            expect(checks).toBe(0);
            // It answered, so the agent's tools needn't ask either.
            await open();
            expect(checks).toBe(0);
            answer = () => ({ code: 4, err: "To get started with GitHub CLI, please run:  gh auth login" });
            expect(await code(straight.rest("GET", "pulls"))).toBe("sign_in");
            githubDeps.gh = async () => { throw new RpcError("gh is not installed or could not be started.", "unavailable"); };
            expect(await code((await github("/repo", undefined, true)).rest("GET", "pulls"))).toBe("gh_missing");
        } finally {
            Object.assign(githubDeps, { ready, gh });
        }
    });
});

describe("a patch", () => {
    test("keeps both sides' line numbers and leaves the newline note out", () => {
        const { hunks } = parsePatch("@@ -1,3 +1,3 @@ fn\n a\n-b\n+B\n c\n\\ No newline at end of file\n@@ -10 +10,2 @@\n x\n+y");
        expect(hunks.map((h) => [h.oldStart, h.oldLines, h.newStart, h.newLines])).toEqual([[1, 3, 1, 3], [10, 1, 10, 2]]);
        expect(hunks[0]!.lines).toEqual([{ t: "ctx", text: "a", a: 1, b: 1 }, { t: "del", text: "b", a: 2 }, { t: "add", text: "B", b: 2 }, { t: "ctx", text: "c", a: 3, b: 3 }]);
        expect(hunks[1]!.lines[1]).toEqual({ t: "add", text: "y", b: 11 });
    });
    test("an empty context line without its space counts; past the limit it's cut and says so", () => {
        expect(parsePatch("@@ -1,3 +1,3 @@\n a\n\n b").hunks[0]!.lines.map((l) => l.b)).toEqual([1, 2, 3]);
        const cut = parsePatch("@@ -1,3 +1,3 @@\n a\n b\n@@ -9,1 +9,1 @@\n c", 2);
        expect(cut.truncated).toBe(true);
        expect(cut.hunks).toHaveLength(1);
    });
    test("a file says why it has no lines", () => {
        expect(fileOf({ filename: "logo.png", status: "added", changes: 0 })).toMatchObject({ status: "added", hunks: [], note: "No lines to show." });
        expect(fileOf({ filename: "b.ts", previous_filename: "a.ts", status: "renamed", changes: 0 })).toMatchObject({ from: "a.ts", note: "Renamed, nothing else changed." });
        expect(fileOf({ filename: "lock", status: "modified", changes: 9000 }).note).toBe("Too long to show here.");
        expect(fileOf({ filename: "a.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-a" }, "DISMISSED")).toMatchObject({ status: "deleted", changed: true });
    });
});

describe("stacks", () => {
    const pr = (number: number, head: string, base: string, fork?: true) => ({ number, head, base, ...(fork ? { fork } : {}) });
    const all = [pr(3, "c", "b"), pr(1, "a", "main"), pr(2, "b", "a"), pr(9, "x", "main")];
    test("bottom first, whichever one is asked about; one alone has none", () => {
        for (const n of [1, 2, 3]) expect(stackOf(all, n).map((s) => [s.number, s.depth])).toEqual([[1, 0], [2, 1], [3, 2]]);
        expect(stackOf(all, 9)).toEqual([]);
        expect(stackOf(all, 404)).toEqual([]);
    });
    test("two on the same one stay with their own", () => {
        expect(stackOf([...all, pr(4, "d", "a")], 1).map((s) => [s.number, s.depth])).toEqual([[1, 0], [2, 1], [3, 2], [4, 1]]);
    });
    test("a fork's branch is nobody's base, and branches in a circle end", () => {
        expect(stackOf([pr(1, "main", "main", true), pr(2, "b", "main")], 2)).toEqual([]);
        expect(stackOf([pr(1, "a", "b"), pr(2, "b", "a")], 1).map((s) => s.number)).toEqual([2, 1]);
    });
});

describe("lists", () => {
    test("a search stays in this repository", () => {
        expect(searchQuery("o/r", "pr", "is:open repo:other/x org:y user:z is:issue label:\"good first\" bug user interface")).toBe("repo:o/r is:pr sort:updated-desc is:open label:\"good first\" bug user interface");
        expect(searchQuery("o/r", "issue", "sort:created-asc user-review-requested:@me")).toBe("repo:o/r is:issue sort:created-asc user-review-requested:@me");
    });
    const row = (number: number, updatedAt: string, over = {}) => ({ number, title: `t${number}`, state: "OPEN", headRefName: `b${number}`, baseRefName: "main", updatedAt, author: { login: "you" }, ...over });
    // #6 was merged a moment ago: GitHub's search still finds it as open.
    test("the open view brings in what waits on the person, however old, and leaves out what isn't open any more", async () => {
        answer = (s) => ({ out: { data: s.vars.q.includes("review-requested:@me") ? { found: { nodes: [row(1, "2026-01-01T00:00:00Z")] } }
            : s.vars.q.includes("author:@me") ? { found: { nodes: [row(6, "2026-12-03T00:00:00Z", { state: "MERGED" }), row(5, "2026-12-02T00:00:00Z")] } }
            : { viewer: { login: "me" }, repository: { defaultBranchRef: { name: "main" } }, all: { issueCount: 60, pageInfo: { hasNextPage: true, endCursor: "CUR" }, nodes: [row(5, "2026-12-02T00:00:00Z")] } } } });
        const l = await listGithub(await open(), "pr", "is:open");
        expect(l).toMatchObject({ base: "main", me: "me", total: 60, next: "CUR" });
        expect(l.pulls!.map((p) => [p.number, p.reviewAsked])).toEqual([[5, undefined], [1, true]]);
        expect(sent).toHaveLength(3);
        // The next page is only that.
        await listGithub(await open(), "pr", "is:open", "CUR");
        expect(sent).toHaveLength(4);
        expect(sent[3]!.vars).toMatchObject({ after: "CUR" });
    });
    test("checks replaced by a later run don't make a passing pull request look failed", () => {
        const contexts = { checkRunCountsByState: [{ state: "SUCCESS", count: 3 }, { state: "CANCELLED", count: 1 }], statusContextCountsByState: [{ state: "PENDING", count: 1 }] };
        expect(counts({ state: "SUCCESS", contexts })).toEqual({ passed: 5, failed: 0, pending: 0 });
        expect(counts({ state: "FAILURE", contexts })).toEqual({ passed: 3, failed: 1, pending: 1 });
        expect(counts(undefined)).toBeUndefined();
    });
    test("only an open one shows conflicts; a deleted author is ghost; a bot loses its suffix", () => {
        expect(pullRow(row(1, "", { mergeable: "CONFLICTING", author: null }))).toMatchObject({ conflicts: true, author: { login: "ghost" } });
        expect(pullRow(row(1, "", { mergeable: "CONFLICTING", state: "MERGED", author: { login: "renovate[bot]" } }))).toMatchObject({ state: "merged", author: { login: "renovate", bot: true } });
        expect(pullRow(row(1, "", { mergeable: "CONFLICTING", state: "MERGED" })).conflicts).toBeUndefined();
    });
});

describe("one pull request", () => {
    const run = (name: string, over = {}) => ({ __typename: "CheckRun", databaseId: 11, name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-01T10:00:00Z", completedAt: "2026-12-01T10:01:00Z", checkSuite: { app: { slug: "github-actions", name: "GitHub Actions" }, workflowRun: { databaseId: 99, workflow: { name: "CI" } } }, ...over });
    test("checks: the newest run of each counts, a skipped one doesn't hide it, failures come first", () => {
        const list = checksOf([
            run("test", { databaseId: 1, conclusion: "FAILURE" }),
            run("test", { databaseId: 2, startedAt: "2026-12-01T11:00:00Z" }),
            run("test", { databaseId: 3, conclusion: "SKIPPED", startedAt: "2026-12-01T12:00:00Z" }),
            run("build", { databaseId: 4, conclusion: "TIMED_OUT" }),
            { __typename: "StatusContext", context: "deploy", state: "PENDING", description: "Waiting", targetUrl: "javascript:alert(1)", createdAt: "2026-12-01T10:00:00Z" },
        ]);
        expect(list.map((c) => [c.name, c.id, c.status, c.note])).toEqual([["build", "4", "failed", "Timed out"], ["deploy", "s:deploy", "pending", "Waiting"], ["test", "2", "passed", undefined]]);
        expect(list[0]).toMatchObject({ job: "4", run: "99", group: "CI" });
        // Only a web address becomes a link.
        expect(list[1]!.url).toBeUndefined();
    });
    test("checks of two workflows with one name are two checks", () => {
        const of = (id: string) => ({ app: { slug: "github-actions" }, workflowRun: { databaseId: 1, workflow: { id, name: "CI" } } });
        const list = checksOf([run("build", { databaseId: 1, conclusion: "FAILURE", checkSuite: of("W1") }), run("build", { databaseId: 2, startedAt: "2026-12-01T11:00:00Z", checkSuite: of("W2") })]);
        expect(list.map((c) => c.status)).toEqual(["failed", "passed"]);
    });
    test("an issue's pull request in another repository says which", () => {
        const pr = (nameWithOwner: string) => ({ number: 42, state: "OPEN", repository: { nameWithOwner } });
        expect(issueRow({ number: 1, title: "T", state: "OPEN", repository: { nameWithOwner: "o/r" }, closedByPullRequestsReferences: { nodes: [pr("o/r"), pr("o/other")] } }).pulls).toEqual([{ number: 42, state: "open" }, { number: 42, state: "open", repo: "o/other" }]);
    });
    test("reviewers: a later comment doesn't take back a verdict; asked again keeps it; the author isn't one", () => {
        const at = "2026-12-01T10:00:00Z";
        expect(reviewersOf({
            author: { login: "author" },
            latestReviews: { nodes: [{ state: "COMMENTED", submittedAt: at, author: { login: "ann" } }, { state: "COMMENTED", submittedAt: at, author: { login: "author" } }] },
            latestOpinionatedReviews: { nodes: [{ state: "APPROVED", submittedAt: at, author: { login: "ann" } }] },
            reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "ann" } }, { requestedReviewer: { __typename: "Team", name: "Core", slug: "core" } }] },
        })).toMatchObject([{ login: "ann", state: "approved", asked: true }, { login: "core", team: true, asked: true }]);
    });
    test("what stands in the way of a merge", () => {
        const about = { autoMerge: true } as GhRepo;
        const s = (v: any) => mergeOf(v, about).status;
        expect(s({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" })).toBe("ready");
        expect(s({ mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE" })).toBe("ready");
        expect(s({ mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" })).toBe("blocked");
        expect(s({ mergeable: "MERGEABLE", mergeStateStatus: "BEHIND" })).toBe("behind");
        expect(s({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })).toBe("conflicts");
        expect(s({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })).toBe("checking");
        expect(s({ isDraft: true, mergeable: "CONFLICTING" })).toBe("draft");
        expect(mergeOf({ mergeStateStatus: "BLOCKED", viewerCanMergeAsAdmin: true, viewerCanEnableAutoMerge: true }, about)).toMatchObject({ admin: true, canAuto: true });
        // Required checks nothing has reported aren't among its checks: they're named, unless the list wasn't read whole.
        const waits = (told: any[], more = false, state = "BLOCKED") => mergeOf({ mergeStateStatus: state, baseRef: { refUpdateRule: { requiredStatusCheckContexts: ["build", "lint"] } }, runs: { nodes: [{ commit: { statusCheckRollup: told.length ? { contexts: { pageInfo: { hasNextPage: more }, nodes: told } } : null } }] } }, about).missing;
        expect(waits([])).toEqual(["build", "lint"]);
        expect(waits([{ name: "build" }])).toEqual(["lint"]);
        expect(waits([{ name: "build" }, { context: "lint" }])).toBeUndefined();
        expect(waits([{ name: "build" }], true)).toBeUndefined();
        expect(waits([], false, "CLEAN")).toBeUndefined();
        expect(mergeOf({ viewerCanEnableAutoMerge: true }, { autoMerge: false } as GhRepo).canAuto).toBeUndefined();
    });
    test("the conversation: merging isn't also closing, a review being written and an empty one are left out", () => {
        const by = { login: "ann" };
        expect(events([
            { __typename: "PullRequestReview", id: "R1", state: "PENDING", author: by }, { __typename: "PullRequestReview", id: "R2", state: "COMMENTED", body: "", author: by },
            { __typename: "PullRequestReview", id: "R3", state: "APPROVED", body: "", author: by }, { __typename: "MergedEvent", id: "E1", actor: by, mergeRefName: "main" }, { __typename: "ClosedEvent", id: "E2", actor: by },
            { __typename: "SomethingNew", id: "E3" },
        ]).map((e) => [e.t, e.id])).toEqual([["review", "R3"], ["event", "E1"]]);
    });
    test("read whole: outdated threads have no line but keep their code, and its stack is in it", async () => {
        const thread = (id: string, over = {}) => ({ id, path: "a.ts", line: 4, startLine: 2, diffSide: "RIGHT", isResolved: false, viewerCanResolve: true, comments: { totalCount: 4, nodes: [{ id: `${id}c`, databaseId: 5, body: "why", author: { login: "ann" }, diffHunk: "@@ -1 +1 @@\n+a" }] }, ...over });
        answer = (s) => ({ out: { data: s.query!.includes("open:pullRequests") ? { repository: {
            open: { nodes: [{ number: 7, headRefName: "b", baseRefName: "a", state: "OPEN" }, { number: 6, headRefName: "a", baseRefName: "main", state: "OPEN" }, { number: 5, headRefName: "z", baseRefName: "main", state: "OPEN" }] },
        } } : s.query!.includes("p6:pullRequest(number:6)") ? { repository: {
            // Only the stack's own are asked how they stand: 5 isn't in it.
            p7: null, p6: s.query!.includes("number:5") ? null : { reviewDecision: "APPROVED", commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { checkRunCountsByState: [{ state: "SUCCESS", count: 4 }] } } } }] } },
        } } : { viewer: { login: "me" }, repository: {
            nameWithOwner: "example/project", viewerPermission: "WRITE", squashMergeAllowed: true, rebaseMergeAllowed: true, viewerDefaultMergeMethod: "MERGE", defaultBranchRef: { name: "main" },
            pullRequest: { number: 7, title: "T", state: "OPEN", commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { checkRunCountsByState: [{ state: "SUCCESS", count: 2 }, { state: "FAILURE", count: 1 }] } } } }] }, headRefName: "b", baseRefName: "a", headRefOid: HEAD, baseRefOid: HEAD, id: "PR_1", body: "Uses ghp_" + "a1B2".repeat(9), viewerDidAuthor: true, reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "me" } }] },
                runs: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 3, nodes: [run("test", { conclusion: "FAILURE" })] } } } }] },
                threads: { totalCount: 3, nodes: [thread("T1"), thread("T2", { isOutdated: true })] }, timelineItems: { filteredCount: 4, nodes: [] } },
        } } } });
        const p = await readPull(await open(), 7);
        expect(p.threads).toMatchObject([{ line: 4, startLine: 2, side: "new", canResolve: true, more: 3 }, { outdated: true, hunk: "@@ -1 +1 @@\n+a" }]);
        expect(p.threads[1]!.line).toBeUndefined();
        expect(p).toMatchObject({ reviewAsked: true, checks: { passed: 2, failed: 1, pending: 0 }, moreChecks: 2, earlier: 5, mine: true });
        expect(p.stack).toMatchObject([{ number: 6, depth: 0, decision: "approved", checks: { passed: 4, failed: 0, pending: 0 } }, { number: 7, depth: 1 }]);
        // The person's usual method isn't allowed here: the first that is.
        expect(p.about).toMatchObject({ methods: ["squash", "rebase"], method: "squash", canWrite: true });
        expect(p.body).not.toContain("a1B2a1B2");
        answer = () => ({ out: { data: { viewer: { login: "me" }, repository: { pullRequest: null } } } });
        expect(await code(readPull(await open(), 8))).toBe("not_found");
    });
    test("files: every page is read, each with whether it was viewed", async () => {
        let oid = HEAD;
        const file = (i: number) => ({ filename: `f${i}`, status: "modified", additions: 1, deletions: 0, changes: 1, patch: "@@ -0,0 +1 @@\n+a", contents_url: `https://api.github.com/x?ref=${oid}` });
        answer = (s) => s.query
            ? { out: { data: { repository: { pullRequest: { headRefOid: "c".repeat(40), baseRefName: "main", files: { totalCount: 130, pageInfo: {}, nodes: [{ path: "f0", viewerViewedState: "VIEWED" }, { path: "f1", viewerViewedState: "UNVIEWED" }] } } } } } }
            : { out: s.path!.endsWith("page=1") ? Array.from({ length: 100 }, (_, i) => file(i)) : Array.from({ length: 20 }, (_, i) => file(100 + i)) };
        const f = await readFiles(await open(), 7);
        // The commit the lines are of, not one pushed while they were read.
        expect([f.files.length, f.more, f.headOid, f.base]).toEqual([120, 10, HEAD, "main"]);
        expect(f.files.slice(0, 2).map((x) => x.viewed)).toEqual([true, undefined]);
        // Only deleted ones, which name no commit of it: it's asked before and after.
        const gone = answer;
        let asked = 0;
        answer = (s) => (s.query?.includes("title") ? { out: { data: { repository: { pullRequest: { title: "T", headRefOid: ++asked < 3 ? HEAD : String(asked % 10).repeat(40), baseRefName: "main" } } } } } : s.query ? gone(s) : { out: [{ ...file(1), status: "removed" }] });
        expect((await readFiles(await open(), 7)).headOid).toBe(HEAD);
        expect(await code(readFiles(await open(), 7))).toBe("stale");
        answer = gone;
        const was = answer;
        answer = (s) => { oid = s.path?.endsWith("page=2") ? "d".repeat(40) : HEAD; return was(s); };
        expect(await code(readFiles(await open(), 7))).toBe("stale");
    });
    test("files: a known count asks for the pages side by side, and for those past it", async () => {
        const list = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ filename: `f${from + i}`, status: "modified", changes: 1, patch: "@@ -0,0 +1 @@\n+a", contents_url: `x?ref=${HEAD}` }));
        const states = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${from + i}`, viewerViewedState: "VIEWED" }));
        const all = 207;
        answer = (s) => {
            if (!s.query) { const n = Number(/page=(\d)$/.exec(s.path!)![1]); return { out: list((n - 1) * 100, Math.max(0, Math.min(100, all - (n - 1) * 100))) }; }
            const from = s.vars.after ? Number(s.vars.after) : 0;
            return { out: { data: { repository: { pullRequest: { headRefOid: HEAD, baseRefName: "main", files: { totalCount: all, pageInfo: { hasNextPage: from + 100 < all, endCursor: String(from + 100) }, nodes: states(from, 100) }, ...(s.query.includes("end:files") ? { end: { nodes: states(all - 100, 100) } } : {}) } } } } };
        };
        for (const count of [all, 0, 90]) {
            sent = [];
            const f = await readFiles(await open(), 7, count);
            expect([f.files.length, f.more, f.files.every((x) => x.viewed)]).toEqual([all, 0, true]);
            expect(f.files.map((x) => x.path)).toEqual(list(0, all).map((x) => x.filename));
            expect(sent.filter((s) => !s.query)).toHaveLength(3);
            expect(sent.filter((s) => s.query)).toHaveLength(count === all ? 2 : 3);
        }
    });
    test("a failed job's log ends at its error, without columns, times and colours", async () => {
        const at = "test\tRun tests\t2026-12-01T10:00:00.0000000Z ";
        expect(logTail([`${at}##[group]Run bun test`, `${at}\x1b[31mexpected 1\x1b[0m`, `${at}^[[36;1mbun test^[[0m`, `${at}##[error]Process completed with exit code 1.`, `${at}Cleaning up`].join("\n"))).toBe("expected 1\nbun test\nProcess completed with exit code 1.");
        answer = () => ({ code: 1, err: "HTTP 410: Gone" });
        expect(await readCheckLog(await open(), "12").catch((e) => e.message)).toBe("GitHub no longer has this log.");
        expect(await code(readCheckLog(await open(), "12 --web"))).toBe("invalid");
    });
    test("an older gh that finds nothing in a job's log has GitHub's whole one read", async () => {
        const at = "2026-12-01T10:00:00.0000000Z ";
        const real = githubDeps.gh;
        const asked: string[] = [];
        let whole = { code: 0, out: `${at}Set up job\n${at}a.ts\t42\texpected 1\n${at}##[error]Process completed with exit code 1.\n${at}Cleaning up`, err: "" };
        githubDeps.gh = (async (_cwd: string, args: string[]) => (asked.push(args.join(" ")), args[0] === "run" ? { code: 0, out: "", err: "" } : whole)) as typeof real;
        try {
            expect(await readCheckLog(await open(), "12")).toBe("Set up job\na.ts\t42\texpected 1\nProcess completed with exit code 1.");
            expect(asked.at(-1)).toBe("api repos/example/project/actions/jobs/12/logs");
            for (const [err, want] of [["gh: Not Found (HTTP 404)", "not_found"], ["API rate limit exceeded (HTTP 403)", "rate"]] as const) {
                whole = { code: 1, out: "", err };
                expect(await code(readCheckLog(await open(), "12"))).toBe(want);
            }
            whole = { code: 1, out: "", err: "the response has escape sequences; use --allow-escape-sequences" };
            expect(await readCheckLog(await open(), "12")).toBe("");
        } finally {
            githubDeps.gh = real;
        }
    });
});

describe("acting", () => {
    const headIs = (head = HEAD, rest?: ReturnType<typeof answer>, base = "main") => (s: Sent) => (s.query?.startsWith("query") ? { out: { data: { repository: { issueOrPullRequest: { __typename: "PullRequest", id: "PR_1", headRefOid: head, baseRefName: base } } } } } : rest);
    test("a review and a viewed mark are refused once newer commits are there", async () => {
        answer = headIs("b".repeat(40));
        expect(await code(act({ do: "review", verdict: "approve", body: "", head: HEAD, comments: [] }))).toBe("stale");
        expect(await code(act({ do: "viewed", path: "a.ts", viewed: true, head: HEAD }))).toBe("stale");
        expect(sent.every((s) => s.query?.startsWith("query"))).toBe(true);
    });
    test("saving text read with its secrets hidden is refused, a comment that only mentions the words isn't", async () => {
        for (const a of [{ do: "edit", body: "key: [REDACTED secret]" }, { do: "edit-comment", comment: "IC_abc", body: "[REDACTED GitHub token] x" }] as GhAction[]) expect(await act(a).catch((e) => e.message)).toContain("hides a secret");
        expect(sent).toEqual([]);
        await act({ do: "comment", body: "Why [REDACTED secret]?" });
        expect(sent).toHaveLength(1);
    });
    test("a review names the commit looked at and puts each comment on its lines", async () => {
        answer = headIs();
        await act({ do: "review", verdict: "changes", body: " ", head: HEAD, comments: [{ path: "a.ts", line: 9, startLine: 7, side: "new", body: "x" }, { path: "b.ts", line: 3, startLine: 3, side: "old", body: "y" }] });
        expect(sent[1]).toMatchObject({ method: "POST", path: "pulls/7/reviews" });
        expect(sent[1]!.body).toEqual({ commit_id: HEAD, event: "REQUEST_CHANGES", comments: [{ path: "a.ts", line: 9, side: "RIGHT", body: "x", start_line: 7, start_side: "RIGHT" }, { path: "b.ts", line: 3, side: "LEFT", body: "y" }] });
    });
    test("nothing is sent for what GitHub would refuse or what names no commit", async () => {
        const bad: GhAction[] = [
            { do: "comment", body: "  " }, { do: "comment", body: "x".repeat(65_537) }, { do: "review", verdict: "comment", body: "", head: HEAD, comments: [] }, { do: "review", verdict: "changes", body: "", head: HEAD, comments: [] },
            { do: "review", verdict: "approve", body: "", head: "abc", comments: [] }, { do: "merge", method: "squash", head: "", base: "main" }, { do: "merge", method: "force" as any, head: HEAD, base: "main" }, { do: "viewed", path: "a", viewed: true, head: "" }, { do: "edit", base: "a b" }, { do: "edit", title: "" },
            { do: "rerun", run: "1/../../2" }, { do: "resolve", thread: "x\"y", resolved: true }, { do: "nope" } as any,
        ];
        for (const a of bad) expect([a.do, await code(act(a))]).toEqual([a.do, "invalid"]);
        expect(await code(act({ do: "comment", body: "x" }, 0))).toBe("invalid");
        expect(sent).toEqual([]);
    });
    test("a review begun on GitHub is named as what's in the way", async () => {
        answer = headIs(HEAD, { code: 1, err: "gh: HTTP 422", out: { message: "Unprocessable Entity", errors: ["User can only have one pending review per pull request"] } });
        expect(await act({ do: "review", verdict: "approve", body: "", head: HEAD, comments: [] }).catch((e) => e.message)).toContain("unfinished review on GitHub");
    });
    test("teams are asked by their slug, labels with a space or slash go whole", async () => {
        await act({ do: "reviewers", add: ["ann", "team/core"] });
        expect(sent[0]!.body).toEqual({ reviewers: ["ann"], team_reviewers: ["core"] });
        await act({ do: "labels", remove: ["area/ui kit"] });
        expect(sent[1]!.path).toBe("issues/7/labels/area%2Fui%20kit");
    });
    test("an issue is closed as done or as not planned; a pull request just closes", async () => {
        await act({ do: "state", open: false, dropped: true });
        await act({ do: "state", open: false });
        expect(sent.map((s) => s.body)).toEqual([{ state: "closed", state_reason: "not_planned" }, { state: "closed" }]);
    });
    test("a new issue", async () => {
        answer = () => ({ out: { number: 12 } });
        expect(await createIssue(await open(), { title: " Bug ", labels: ["bug"] })).toEqual({ number: 12, url: "https://github.com/example/project/issues/12" });
        expect(sent[0]!.body).toEqual({ title: "Bug", body: "", labels: ["bug"] });
    });

    describe("merging", () => {
        const pr = (over = {}, repo = {}) => ({ out: { data: { repository: { id: "R_1", deleteBranchOnMerge: false, ...repo, pullRequest: { id: "PR_1", state: "OPEN", isDraft: false, headRefOid: HEAD, headRefName: "feat/x", baseRefName: "main", ...over } } } } });
        const merge = (over = {}) => act({ do: "merge", method: "squash", head: HEAD, base: "main", ...over });
        test("merges the commit that was looked at", async () => {
            answer = (s) => (s.query ? pr() : undefined);
            expect(await merge()).toEqual({ merged: true });
            expect(sent[1]).toMatchObject({ method: "PUT", path: "pulls/7/merge", body: { sha: HEAD, merge_method: "squash" } });
            expect(sent).toHaveLength(2);
        });
        test("refuses one that moved on, is a draft, or is merged already", async () => {
            for (const [over, want] of [[{ headRefOid: "b".repeat(40) }, "stale"], [{ baseRefName: "release" }, "stale"], [{ isDraft: true }, "refused"], [{ state: "MERGED" }, "refused"]] as const) {
                answer = () => pr(over);
                expect(await code(merge())).toBe(want);
            }
            expect(sent.every((s) => s.query)).toBe(true);
        });
        const at = (sha = HEAD) => ({ out: { object: { sha } } });
        const tip = (s: Sent) => s.path!.startsWith("git/ref/");
        test("what's stacked on it moves to its base before the branch goes", async () => {
            answer = (s) => (s.query?.startsWith("query") ? pr() : s.method === "GET" ? (tip(s) ? at() : { out: [{ number: 8 }, { number: 9 }] }) : undefined);
            expect(await merge({ deleteBranch: true })).toEqual({ merged: true, moved: [8, 9] });
            expect(sent.slice(2).map((s) => `${s.method} ${s.path}`)).toEqual(["GET pulls?state=open&base=feat%2Fx&per_page=100&page=1", "PATCH pulls/8", "PATCH pulls/9", "GET git/ref/heads/feat/x", "undefined undefined"]);
            // Deleted only from the commit that was merged.
            expect(sent.at(-1)!.vars).toMatchObject({ repo: "R_1", name: "refs/heads/feat/x", head: HEAD, none: "0".repeat(40) });
            expect(sent[3]!.body).toEqual({ base: "main" });
        });
        test("all of them, past GitHub's first hundred", async () => {
            answer = (s) => (s.query ? pr() : s.method === "GET" ? (tip(s) ? at() : { out: s.path!.endsWith("page=1") ? Array.from({ length: 100 }, (_, i) => ({ number: 100 + i })) : [{ number: 300 }] }) : undefined);
            expect((await merge({ deleteBranch: true })).moved).toHaveLength(101);
        });
        test("a branch pushed to since is kept", async () => {
            answer = (s) => (s.query ? pr() : s.method === "GET" ? (tip(s) ? at("c".repeat(40)) : { out: [] }) : undefined);
            expect(await merge({ deleteBranch: true })).toEqual({ merged: true, note: "Kept the branch feat/x: it has new commits." });
            expect(sent.some((s) => s.query?.includes("updateRefs"))).toBe(false);
        });
        test("one that can't be moved keeps the branch, or GitHub would close it", async () => {
            answer = (s) => (s.query ? pr() : s.method === "GET" ? { out: [{ number: 8 }] } : s.method === "PATCH" ? { code: 1, err: "HTTP 422" } : undefined);
            expect(await merge({ deleteBranch: true })).toEqual({ merged: true, note: "#8 still merges into feat/x." });
            expect(sent.some((s) => s.query?.includes("updateRefs"))).toBe(false);
            answer = (s) => (s.query ? pr() : s.method === "GET" ? { code: 1, err: "HTTP 500" } : undefined);
            expect((await merge({ deleteBranch: true })).note).toContain("Kept the branch");
            expect(sent.some((s) => s.query?.includes("updateRefs"))).toBe(false);
        });
        test("a branch GitHub deleted by itself isn't an error; a fork's is never touched", async () => {
            answer = (s) => (s.query ? pr() : s.method === "GET" ? (tip(s) ? { code: 1, err: "HTTP 404" } : { out: [] }) : undefined);
            expect(await merge({ deleteBranch: true })).toEqual({ merged: true });
            answer = (s) => (s.query?.startsWith("query") ? pr() : s.query ? { code: 1, out: { errors: [{ message: "Something went wrong" }] } } : s.method === "GET" ? (tip(s) ? at() : { out: [] }) : undefined);
            expect((await merge({ deleteBranch: true })).note).toBe("Couldn't delete the branch feat/x.");
            sent = [];
            answer = (s) => (s.query ? pr({ isCrossRepository: true }) : undefined);
            expect(await merge({ deleteBranch: true })).toEqual({ merged: true });
            expect(sent).toHaveLength(2);
        });
        test("with a merge queue it joins the queue", async () => {
            answer = (s) => (s.query!.startsWith("query") ? pr({ isMergeQueueEnabled: true }) : undefined);
            expect(await merge()).toEqual({ queued: true });
            expect(sent[1]!.vars).toMatchObject({ id: "PR_1", head: HEAD });
            expect((await merge({ deleteBranch: true })).note).toContain("stays");
        });
        test("auto-merge waits for that commit, and turns off", async () => {
            answer = headIs();
            expect(await code(act({ do: "auto-merge", method: "rebase", head: HEAD, base: "release" }))).toBe("stale");
            sent = [];
            await act({ do: "auto-merge", method: "rebase", head: HEAD, base: "main" });
            expect(sent[1]!.vars).toMatchObject({ id: "PR_1", method: "REBASE", head: HEAD });
            await act({ do: "auto-merge", head: HEAD, base: "main" });
            expect(sent[3]!.query).toContain("disablePullRequestAutoMerge");
        });
    });
});

describe("review guides", () => {
    test("waiting joins one request and cannot start a second one if the guide is already done", async () => {
        const guides = new ReviewGuides();
        const repo = "o/wait", n = 9;
        const saved: GhGuide = { headOid: HEAD, base: "main", model: "m", at: 42, summary: "Review", steps: [] };
        let starts = 0;
        let finish!: () => void;
        const pending = new Promise<void>((done) => { finish = done; });
        const start = async () => { starts++; await pending; keepGuide(repo, n, saved); return saved; };
        expect(await guides.get(repo, n, "wait", start)).toEqual({ guide: undefined });
        const first = guides.get(repo, n, "write", start);
        expect(await guides.get(repo, n, "read", start)).toEqual({ guide: undefined, writing: true });
        const second = guides.get("O/WAIT", n, "wait", start);
        const third = guides.get(repo, n, "write", start);
        expect(await guides.get("o/other", n, "wait", start)).toEqual({ guide: undefined });
        finish();
        for (const result of [first, second, third]) expect(await result).toEqual({ guide: saved });
        expect(await guides.get(repo, n, "wait", start)).toEqual({ guide: saved });
        expect(starts).toBe(1);
    });

    test("a failed rewrite tells each waiting reader and leaves the saved guide for the next visit", async () => {
        const guides = new ReviewGuides();
        const saved: GhGuide = { headOid: HEAD, base: "main", model: "m", at: 1, summary: "First", steps: [] };
        keepGuide("o/retry", 3, saved);
        let starts = 0;
        const start = async () => { starts++; throw new Error("Provider unavailable"); };
        const failed = await Promise.allSettled([
            guides.get("o/retry", 3, "write", start), guides.get("o/retry", 3, "wait", start),
        ]);
        expect(failed.map((r) => r.status === "rejected" && r.reason.message)).toEqual(["Provider unavailable", "Provider unavailable"]);
        expect(await guides.get("o/retry", 3, "wait", start)).toEqual({ guide: saved });
        expect(starts).toBe(1);
    });


    const file = (path: string, hunks: number, lines = 1): GhFile => ({ path, status: "modified", added: lines, removed: 0, hunks: Array.from({ length: hunks }, (_, i) => ({ oldStart: i * 10 + 1, oldLines: 0, newStart: i * 10 + 1, newLines: lines, lines: Array.from({ length: lines }, (_, n) => ({ t: "add" as const, text: `line ${n}`, b: i * 10 + 1 + n })) })) });
    const files = [file("a.ts", 2), file("b.ts", 1), file("logo.png", 0)];
    test("every change is in one step, and what the model left out comes last", () => {
        const g = parseGuide('Here:\n{"summary":"S","steps":[{"title":"Core","text":"T","check":"C","parts":["F1.2","F9","nonsense"]},{"title":"Again","text":"","parts":["F1.2"]},{"title":"Rest of a","text":"","parts":["F1"]}]}', files)!;
        expect(g.steps).toEqual([
            { title: "Core", text: "T", check: "C", parts: [{ path: "a.ts", hunks: [1] }] },
            { title: "Rest of a", text: "", parts: [{ path: "a.ts", hunks: [0] }] },
            { title: "Everything else", text: "", parts: [{ path: "b.ts" }, { path: "logo.png" }], rest: true },
        ]);
    });
    test("a reply with no guide in it is none", () => {
        for (const r of ["I can't", "{}", '{"steps":[]}', '{"steps":[{"title":"x","parts":["F40"]}]}', '{"steps":[{"ti']) expect(parseGuide(r, files)).toBeUndefined();
    });
    test("a huge change is cut to the budget, and every file is still named", () => {
        const many = Array.from({ length: 200 }, (_, i) => file(`src/f${i}.ts`, 1, 400));
        const p = guidePrompt({ title: "T", body: "", head: "h", base: "main" }, many);
        expect(p.length).toBeLessThan(120_000);
        expect(p).toContain("F200 src/f199.ts");
        expect(p).toContain("… (cut)");
    });
    test("nor do thousands of small changes go past it", () => {
        const p = guidePrompt({ title: "T", body: "", head: "h", base: "main" }, Array.from({ length: 200 }, (_, i) => file(`src/f${i}.ts`, 40, 3)));
        expect(p.length).toBeLessThan(120_000);
        expect(p).toMatch(/\nF200\.\d+ to F200\.40 \(cut\)/);
    });
});

describe("what's kept", () => {
    test("views are per repository, saved over by id and removed without a name", () => {
        expect(saveGithubView("O/R", { id: "v1", name: " Bugs ", kind: "pr", query: "is:open label:bug" })).toHaveLength(1);
        saveGithubView("o/r", { id: "v1", name: "Bugs 2", kind: "pr", query: "is:open" });
        expect(githubViews("o/R")).toEqual([{ id: "v1", name: "Bugs 2", kind: "pr", query: "is:open" }]);
        expect(githubViews("o/other")).toEqual([]);
        expect(() => saveGithubView("o/r", { id: "v2", name: " ", kind: "pr", query: "" })).toThrow("name");
        expect(saveGithubView("o/r", { id: "v1" })).toEqual([]);
    });
    test("a list that can't be kept isn't a failure", () => {
        const list = { repo: "o/full", base: "main", me: "me", total: 1, pulls: [{ number: 7 }] } as any;
        keepList("o/full", "pr", list);
        const at = join(process.env.CAVVY_HOME!, "github", "lists.json");
        chmodSync(at, 0o400);
        try {
            expect(() => keepList("o/full", "pr", list)).not.toThrow();
            expect(() => dropKept("o/full", 7)).not.toThrow();
        } finally {
            chmodSync(at, 0o600);
        }
    });
    test("a views file that can't be read is said, never written over", () => {
        saveGithubView("o/r", { id: "v1", name: "Bugs", kind: "pr", query: "" });
        const at = join(process.env.CAVVY_HOME!, "github", "views.json");
        expect(existsSync(at)).toBe(true);
        writeFileSync(at, "{oops");
        expect(() => githubViews("o/r")).toThrow("saved views");
        expect(() => saveGithubView("o/r", { id: "v2", name: "x", kind: "pr", query: "" })).toThrow();
        expect(readFileSync(at, "utf-8")).toBe("{oops");
    });
    test("what was open is kept for next time, without what was merged since, for the thirty looked at last", () => {
        const list = { repo: "o/r", base: "main", me: "me", total: 2, next: "CUR", pulls: [pullRow({ number: 1 }), pullRow({ number: 2 })] };
        expect(keptList("o/r", "pr")).toBeUndefined();
        keepList("O/R", "pr", list);
        expect(keptList("o/r", "pr")).toMatchObject({ total: 2, pulls: [{ number: 1 }, { number: 2 }] });
        expect(keptList("o/r", "pr")!.next).toBeUndefined();
        expect(keptList("o/r", "issue")).toBeUndefined();
        dropKept("o/r", 1);
        expect(keptList("o/r", "pr")!.pulls!.map((p) => p.number)).toEqual([2]);
        for (let i = 0; i < 30; i++) keepList(`o/r${i}`, "issue", { repo: "", base: "", me: "", total: 0, issues: [] });
        expect(keptList("o/r", "pr")).toBeUndefined();
        expect(keptList("o/r0", "issue")).toBeDefined();
        writeFileSync(join(process.env.CAVVY_HOME!, "github", "lists.json"), "{oops");
        expect(keptList("o/r0", "issue")).toBeUndefined();
    });
    test("a guide is kept for its pull request", () => {
        const g: GhGuide = { headOid: HEAD, base: "main", model: "m", at: 1, summary: "", steps: [] };
        keepGuide("O/R", 7, g);
        expect(readGuide("o/r", 7)).toEqual(g);
        expect(readGuide("o/r", 8)).toBeUndefined();
    });
});
