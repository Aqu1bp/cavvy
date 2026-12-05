// The real GitHubApi (src/github/api.ts) with a fake gh: what each action sends GitHub, what it refuses before
// sending, how gh's failures become GhErrorCodes, and the folder's repositories.
import { afterAll, expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, readFileSync, realpathSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";
setDefaultTimeout(30_000);

const iso = isolate();
afterAll(() => iso.cleanup());

const { githubApi } = await import("../src/github/api");
const { classify, ghClient } = await import("../src/github/gh");
const { registerSecret } = await import("../src/util/redact");

const T = { cwd: "/nowhere", repo: "octo/sandbox" };
const HEAD = "a".repeat(40);
const ok = (data: unknown) => ({ code: 0, err: "", out: JSON.stringify({ data: { rateLimit: { remaining: 4321, resetAt: "2026-12-03T18:00:00Z" }, ...(data as object) } }) });
const detailFixture = () => JSON.parse(readFileSync(join(import.meta.dir, "fixtures/github/pr-1.json"), "utf-8"));

interface Call {
    args: string[];
    query: string;
    variables: any;
    mutation?: string;
}

/**
 * A gh that answers by what's asked: `ids` for PR_IDS (the pull request's head, pending review, auto-delete),
 * mutations by name (`mutations`), REST by path (`rest`), and the detail from a recorded answer.
 */
function fake(o: { head?: string; pending?: { id: string; sha?: string }; autoDelete?: boolean; fork?: boolean; based?: string[]; stillBased?: boolean; mutations?: Record<string, (input: any) => unknown>; rest?: Record<string, (body: any, args: string[]) => { code: number; out: string; err?: string }> } = {}) {
    const calls: Call[] = [];
    let basedAsked = 0;
    const run = async (_cwd: string, args: string[], _signal?: AbortSignal, stdin?: string) => {
        const body = stdin ? JSON.parse(stdin) : undefined;
        const q: string = body?.query ?? "";
        const mutation = /^mutation\(\$input: \w+!\) \{ (\w+)\(/.exec(q)?.[1];
        calls.push({ args, query: q, variables: body?.variables, ...(mutation ? { mutation } : {}) });
        if (mutation) {
            const answer = o.mutations?.[mutation]?.(body.variables.input);
            if (answer && typeof answer === "object" && "code" in (answer as any)) return answer as any;
            return ok({ [mutation]: answer ?? { clientMutationId: null } });
        }
        if (args[0] === "api" && args[1] === "--method") {
            const path = args[3]!;
            const handler = Object.entries(o.rest ?? {}).find(([p]) => path.startsWith(p))?.[1];
            if (handler) return { err: "", ...handler(body, args) };
            return { code: 0, err: "", out: "" };
        }
        if (q.includes("deleteBranchOnMerge pullRequest(number")) {
            return ok({ repository: { deleteBranchOnMerge: o.autoDelete === true, pullRequest: { id: "PR_1", headRefOid: o.head ?? HEAD, headRefName: "feature", headRef: { id: "REF_1" }, baseRefName: "main", isCrossRepository: o.fork === true, pending: { nodes: o.pending ? [{ id: o.pending.id, commit: { oid: o.pending.sha ?? HEAD } }] : [] } } } });
        }
        if (q.includes("pullRequests(baseRefName: $branch")) {
            // Moved off the branch by the first round, unless one stays on it.
            const now = basedAsked++ === 0 || o.stillBased ? (o.based ?? []) : [];
            return ok({ repository: { pullRequests: { nodes: now.map((id, i) => ({ id, number: 100 + i })) } } });
        }
        if (q.includes("issue(number: $number) { id }")) return ok({ repository: { issue: { id: `I_${body.variables.number}` } } });
        if (q.includes("  viewer { login }") && q.includes("pullRequest(number: $number)")) return { code: 0, err: "", out: JSON.stringify(detailFixture()) };
        if (q.includes("pullRequests(states: OPEN")) return ok({ repository: { pullRequests: { nodes: [] } } });
        return { code: 1, err: `fake gh: nothing for ${args.join(" ")} ${q.slice(0, 80)}`, out: "" };
    };
    return { run, calls, api: githubApi({ gh: run }), mutations: () => calls.filter((c) => c.mutation).map((c) => [c.mutation, c.variables.input]) };
}

test("a draft: refused for lines of an older version; a pending review started on the head; GitHub dropping the line is said", async () => {
    let f = fake({ head: HEAD });
    let e = await f.api.prAction(T, 1, { kind: "draft", path: "a.ts", subject: "line", line: 3, body: "x", head: "b".repeat(40) }).catch((x) => x);
    expect(e.code).toBe("stale");
    expect(f.mutations()).toEqual([]);

    f = fake({ mutations: { addPullRequestReview: () => ({ pullRequestReview: { id: "PRR_new" } }), addPullRequestReviewThread: () => ({ thread: { id: "PRRT_1" } }) } });
    await f.api.prAction(T, 1, { kind: "draft", path: "a.ts", subject: "line", startLine: 3, line: 5, side: "old", body: "range", head: HEAD });
    expect(f.mutations()).toEqual([
        ["addPullRequestReview", { pullRequestId: "PR_1", commitOID: HEAD }],
        ["addPullRequestReviewThread", { pullRequestReviewId: "PRR_new", path: "a.ts", body: "range", subjectType: "LINE", line: 5, side: "LEFT", startLine: 3, startSide: "LEFT" }],
    ]);

    // Into the review already pending; a file comment.
    f = fake({ pending: { id: "PRR_have" }, mutations: { addPullRequestReviewThread: () => ({ thread: { id: "PRRT_2" } }) } });
    await f.api.prAction(T, 1, { kind: "draft", path: "a.ts", subject: "file", body: "file", head: HEAD });
    expect(f.mutations()).toEqual([["addPullRequestReviewThread", { pullRequestReviewId: "PRR_have", path: "a.ts", body: "file", subjectType: "FILE" }]]);

    // Pushed to between the check and the comment: GitHub put it on the newer head; it's taken back.
    f = fake({ pending: { id: "PRR_have" }, mutations: { addPullRequestReviewThread: () => ({ thread: { id: "T", comments: { nodes: [{ id: "PRRC_9", commit: { oid: "d".repeat(40) } }] } } }) } });
    e = await f.api.prAction(T, 1, { kind: "draft", path: "a.ts", subject: "line", line: 3, body: "x", head: HEAD }).catch((x) => x);
    expect(e.code).toBe("stale");
    expect(f.mutations().map((m) => m[0])).toEqual(["addPullRequestReviewThread", "deletePullRequestReviewComment"]);

    // GitHub answers no thread for a line outside its hunks.
    f = fake({ pending: { id: "PRR_have" }, mutations: { addPullRequestReviewThread: () => ({ thread: null }) } });
    e = await f.api.prAction(T, 1, { kind: "draft", path: "a.ts", subject: "line", line: 80, body: "x", head: HEAD }).catch((x) => x);
    expect(e).toMatchObject({ code: "invalid", message: "GitHub takes comments only on lines in its diff." });
});

test("a line comment now: one request, a review of one, so nothing can join it; refused beside a pending review", async () => {
    let f = fake();
    await f.api.prAction(T, 1, { kind: "lineComment", path: "a.ts", subject: "line", startLine: 1, line: 2, side: "old", body: "now", head: HEAD });
    expect(f.mutations()).toEqual([
        ["addPullRequestReview", { pullRequestId: "PR_1", commitOID: HEAD, event: "COMMENT", threads: [{ path: "a.ts", line: 2, side: "LEFT", body: "now", startLine: 1, startSide: "LEFT" }] }],
    ]);

    f = fake({ pending: { id: "PRR_have" } });
    const e = await f.api.prAction(T, 1, { kind: "lineComment", path: "a.ts", subject: "line", line: 2, body: "now", head: HEAD }).catch((x) => x);
    expect(e.code).toBe("conflict");
    expect(f.mutations()).toEqual([]);
    // Beside a pending review on a moved head too: the review in progress is what's in the way.
    f = fake({ pending: { id: "PRR_have" }, head: "c".repeat(40) });
    expect((await f.api.prAction(T, 1, { kind: "lineComment", path: "a.ts", subject: "line", line: 2, body: "now", head: HEAD }).catch((x) => x)).code).toBe("conflict");
    f = fake({ head: "c".repeat(40) });
    expect((await f.api.prAction(T, 1, { kind: "lineComment", path: "a.ts", subject: "line", line: 2, body: "now", head: HEAD }).catch((x) => x)).code).toBe("stale");
    expect(f.mutations()).toEqual([]);

    // A line outside GitHub's diff refuses the request: nothing lands, nothing to take back.
    f = fake({ mutations: { addPullRequestReview: () => ({ code: 1, err: "", out: JSON.stringify({ data: { addPullRequestReview: null }, errors: [{ type: "UNPROCESSABLE", message: "Line could not be resolved" }] }) }) } });
    expect((await f.api.prAction(T, 1, { kind: "lineComment", path: "a.ts", subject: "line", line: 99, body: "x", head: HEAD }).catch((x) => x)).code).toBe("invalid");
    expect(f.mutations().map((m) => m[0])).toEqual(["addPullRequestReview"]);
});

test("a file comment now: GitHub takes none in one request, so a review of one is started, filled and submitted", async () => {
    let f = fake({ mutations: { addPullRequestReview: () => ({ pullRequestReview: { id: "PRR_1" } }), addPullRequestReviewThread: () => ({ thread: { id: "T" } }) } });
    await f.api.prAction(T, 1, { kind: "lineComment", path: "a.ts", subject: "file", body: "the file", head: HEAD });
    expect(f.mutations().map((m) => m[0])).toEqual(["addPullRequestReview", "addPullRequestReviewThread", "submitPullRequestReview"]);
    expect(f.mutations()[2]![1]).toEqual({ pullRequestReviewId: "PRR_1", event: "COMMENT" });
    f = fake({ mutations: { addPullRequestReview: () => ({ pullRequestReview: { id: "PRR_1" } }), addPullRequestReviewThread: () => ({ thread: null }) } });
    expect((await f.api.prAction(T, 1, { kind: "lineComment", path: "a.ts", subject: "file", body: "x", head: HEAD }).catch((x) => x)).code).toBe("invalid");
    expect(f.mutations().map((m) => m[0])).toEqual(["addPullRequestReview", "addPullRequestReviewThread", "deletePullRequestReview"]);
});

test("a reply: at once, or into the review; at once beside a pending review is refused", async () => {
    let f = fake();
    await f.api.prAction(T, 1, { kind: "reply", thread: "PRRT_1", body: "now" });
    expect(f.mutations()).toEqual([["addPullRequestReviewThreadReply", { pullRequestReviewThreadId: "PRRT_1", body: "now" }]]);
    f = fake({ pending: { id: "PRR_have" } });
    expect((await f.api.prAction(T, 1, { kind: "reply", thread: "PRRT_1", body: "now" }).catch((x) => x)).code).toBe("conflict");
    await f.api.prAction(T, 1, { kind: "reply", thread: "PRRT_1", body: "later", review: true });
    expect(f.mutations()).toEqual([["addPullRequestReviewThreadReply", { pullRequestReviewThreadId: "PRRT_1", pullRequestReviewId: "PRR_have", body: "later" }]]);
});

test("submitting: the pending review, or a new one on the head; discarding", async () => {
    let f = fake({ pending: { id: "PRR_have" } });
    await f.api.prAction(T, 1, { kind: "submitReview", event: "request_changes", body: "Fix it.", head: HEAD });
    await f.api.prAction(T, 1, { kind: "discardReview" });
    expect(f.mutations()).toEqual([
        ["submitPullRequestReview", { pullRequestReviewId: "PRR_have", event: "REQUEST_CHANGES", body: "Fix it." }],
        ["deletePullRequestReview", { pullRequestReviewId: "PRR_have" }],
    ]);
    f = fake();
    await f.api.prAction(T, 1, { kind: "submitReview", event: "approve", head: HEAD });
    expect(f.mutations()).toEqual([["addPullRequestReview", { pullRequestId: "PR_1", commitOID: HEAD, event: "APPROVE" }]]);
});

test("merging: refused for a moved head; Delete branch moves the stacked ones onto the base first", async () => {
    let f = fake({ head: "c".repeat(40) });
    expect((await f.api.prAction(T, 1, { kind: "merge", method: "squash", head: HEAD }).catch((x) => x)).code).toBe("stale");
    expect(f.mutations()).toEqual([]);

    f = fake({ based: ["PR_above"] });
    await f.api.prAction(T, 1, { kind: "merge", method: "squash", head: HEAD, subject: "Subject", body: "Body", deleteBranch: true });
    expect(f.mutations()).toEqual([
        ["mergePullRequest", { pullRequestId: "PR_1", mergeMethod: "SQUASH", expectedHeadOid: HEAD, commitHeadline: "Subject", commitBody: "Body" }],
        ["updatePullRequest", { pullRequestId: "PR_above", baseRefName: "main" }],
        ["deleteRef", { refId: "REF_1" }],
    ]);
    // One still on the branch after moving them (opened meanwhile): the branch stays, or GitHub would close it.
    f = fake({ based: ["PR_above"], stillBased: true });
    await f.api.prAction(T, 1, { kind: "merge", method: "squash", head: HEAD, deleteBranch: true });
    expect(f.mutations().map((m) => m[0])).toEqual(["mergePullRequest", "updatePullRequest"]);
    // The repository deletes it itself (and moves the others); a fork's isn't ours to delete.
    for (const o of [{ autoDelete: true }, { fork: true }]) {
        f = fake(o);
        await f.api.prAction(T, 1, { kind: "merge", method: "rebase", head: HEAD, subject: "ignored for a rebase", deleteBranch: true });
        expect(f.mutations()).toEqual([["mergePullRequest", { pullRequestId: "PR_1", mergeMethod: "REBASE", expectedHeadOid: HEAD }]]);
    }
});

test("a merge whose branch couldn't be deleted says so in its reply", async () => {
    const f = fake({ mutations: { deleteRef: () => ({ code: 1, err: "", out: JSON.stringify({ errors: [{ type: "FORBIDDEN", message: "Cannot delete protected branch" }] }) }) } });
    const d = await f.api.prAction(T, 1, { kind: "merge", method: "squash", head: HEAD, deleteBranch: true });
    expect(d.branchKept).toBe(true);
    const ok2 = await fake().api.prAction(T, 1, { kind: "merge", method: "squash", head: HEAD, deleteBranch: true });
    expect(ok2.branchKept).toBeUndefined();
});

test("auto-merge, the queue, updating the branch", async () => {
    const f = fake({ mutations: { updatePullRequestBranch: () => ({ code: 1, err: "", out: JSON.stringify({ errors: [{ type: "UNPROCESSABLE", message: "merge conflict between base and head" }] }) }) } });
    await f.api.prAction(T, 1, { kind: "autoMerge", on: true, method: "squash", head: HEAD, includeStack: true });
    await f.api.prAction(T, 1, { kind: "autoMerge", on: false });
    await f.api.prAction(T, 1, { kind: "queue", on: true, head: HEAD });
    await f.api.prAction(T, 1, { kind: "queue", on: false });
    expect(f.mutations()).toEqual([
        ["enablePullRequestAutoMerge", { pullRequestId: "PR_1", mergeMethod: "SQUASH", expectedHeadOid: HEAD, includeStack: true }],
        ["disablePullRequestAutoMerge", { pullRequestId: "PR_1" }],
        ["enqueuePullRequest", { pullRequestId: "PR_1", expectedHeadOid: HEAD }],
        ["dequeuePullRequest", { id: "PR_1" }],
    ]);
    const e = await f.api.prAction(T, 1, { kind: "updateBranch", method: "rebase", head: HEAD }).catch((x) => x);
    expect(e).toMatchObject({ code: "conflict", message: "Can't update: conflicts with main." });
});

test("reviewers, labels, assignees, milestone: GraphQL by login, REST by name", async () => {
    const rest: { path: string; method: string; body: any }[] = [];
    const record = (body: any, args: string[]) => (rest.push({ method: args[2]!, path: args[3]!, body }), { code: 0, out: "" });
    const f = fake({ rest: { "repos/octo/sandbox/": record } });
    await f.api.prAction(T, 1, { kind: "reviewers", add: ["kim", "renovate[bot]"], rerequest: ["lee"], remove: ["acme/core", "max"] });
    expect(f.mutations()).toEqual([["requestReviewsByLogin", { pullRequestId: "PR_1", union: true, userLogins: ["kim", "lee"], botLogins: ["renovate[bot]"] }]]);
    await f.api.prAction(T, 1, { kind: "labels", add: ["bug"], remove: ["good first issue"] });
    await f.api.prAction(T, 1, { kind: "assignees", add: ["kim"], remove: ["lee"] });
    await f.api.prAction(T, 1, { kind: "milestone", number: null });
    expect(rest).toEqual([
        { method: "DELETE", path: "repos/octo/sandbox/pulls/1/requested_reviewers", body: { reviewers: ["max"], team_reviewers: ["core"] } },
        { method: "POST", path: "repos/octo/sandbox/issues/1/labels", body: { labels: ["bug"] } },
        { method: "DELETE", path: "repos/octo/sandbox/issues/1/labels/good%20first%20issue", body: undefined },
        { method: "POST", path: "repos/octo/sandbox/issues/1/assignees", body: { assignees: ["kim"] } },
        { method: "DELETE", path: "repos/octo/sandbox/issues/1/assignees", body: { assignees: ["lee"] } },
        { method: "PATCH", path: "repos/octo/sandbox/issues/1", body: { milestone: null } },
    ]);
    expect((await f.api.prAction(T, 1, { kind: "reviewers", add: ["bad login;rm"] }).catch((x) => x)).code).toBe("invalid");
});

test("comments by their kind of id; reactions; what goes out is redacted", async () => {
    registerSecret("sk-test-0123456789abcdefghij", "test key");
    const f = fake();
    await f.api.prAction(T, 1, { kind: "comment", body: "the key is sk-test-0123456789abcdefghij" });
    await f.api.prAction(T, 1, { kind: "editComment", id: "IC_1", body: "x" });
    await f.api.prAction(T, 1, { kind: "editComment", id: "PRRC_1", body: "y" });
    await f.api.prAction(T, 1, { kind: "editComment", id: "PRR_1", body: "z" });
    await f.api.prAction(T, 1, { kind: "deleteComment", id: "PRRC_1" });
    await f.api.prAction(T, 1, { kind: "react", subject: "IC_1", content: "thumbs_up", on: true });
    const m = f.mutations();
    expect(m[0]![0]).toBe("addComment");
    expect(m[0]![1].body).not.toContain("sk-test-0123456789abcdefghij");
    expect(m.slice(1)).toEqual([
        ["updateIssueComment", { id: "IC_1", body: "x" }],
        ["updatePullRequestReviewComment", { pullRequestReviewCommentId: "PRRC_1", body: "y" }],
        ["updatePullRequestReview", { pullRequestReviewId: "PRR_1", body: "z" }],
        ["deletePullRequestReviewComment", { id: "PRRC_1" }],
        ["addReaction", { subjectId: "IC_1", content: "THUMBS_UP" }],
    ]);
    expect((await f.api.prAction(T, 1, { kind: "deleteComment", id: "PRR_1" }).catch((x) => x)).code).toBe("invalid");
    expect((await f.api.prAction(T, 1, { kind: "comment", body: "x".repeat(70_000) }).catch((x) => x)).code).toBe("invalid");
});

test("issues: closed as a duplicate of another, opened by name", async () => {
    const f = fake({ rest: { "repos/octo/sandbox/issues": () => ({ code: 0, out: JSON.stringify({ number: 77 }) }) } });
    // The read after: answered as "not found" by the fake, which is fine for what's checked here.
    await f.api.issueAction(T, 5, { kind: "state", open: false, reason: "duplicate", duplicateOf: 9 }).catch(() => undefined);
    expect(f.mutations()).toEqual([["closeIssue", { issueId: "I_5", stateReason: "DUPLICATE", duplicateIssueId: "I_9" }]]);
    expect((await f.api.issueAction(T, 5, { kind: "state", open: false, reason: "duplicate" }).catch((x) => x)).code).toBe("invalid");
    await f.api.createIssue(T, { title: "New", body: "Body", labels: ["bug"], assignees: ["kim"], milestone: 2 }).catch(() => undefined);
    const post = f.calls.find((c) => c.args[3] === "repos/octo/sandbox/issues");
    expect(post).toBeDefined();
    expect((await f.api.createIssue(T, { title: " " }).catch((x) => x)).code).toBe("invalid");
});

test("a job's log: escape codes out, the last lines, an expired one said so; a status has none", async () => {
    const log = Array.from({ length: 30 }, (_, i) => `\x1b[32mline ${i + 1}\x1b[0m`).join("\r\n") + "\n";
    let f = fake({ rest: { "repos/octo/sandbox/actions/jobs/42/logs": () => ({ code: 0, out: log }) } });
    const l = await f.api.checkLog(T, "run:42", 5);
    expect(l).toEqual({ check: "run:42", text: "line 26\nline 27\nline 28\nline 29\nline 30", cut: 25 });
    expect(f.calls[0]!.args).toContain("--allow-escape-sequences");
    f = fake({ rest: { "repos/octo/sandbox/actions/jobs/42/logs": () => ({ code: 1, out: "", err: "gh: Not Found (HTTP 410)" }) } });
    expect(await f.api.checkLog(T, "run:42").catch((x) => x)).toMatchObject({ code: "not_found", message: "The log has expired." });
    expect((await f.api.checkLog(T, "status:lint").catch((x) => x)).code).toBe("invalid");
});

test("the API's own refusals are GitHub failures the watch and the diff act on", async () => {
    const { isGhError } = await import("../src/github/gh");
    const f = fake();
    const bad = await f.api.pr({ cwd: "/x", repo: "not a repo" }, 1).catch((x) => x);
    expect(isGhError(bad) && bad.code).toBe("invalid");
    for (const repo of ["../sandbox", "octo/..", "./x"]) expect((await f.api.pr({ cwd: "/x", repo }, 1).catch((x) => x)).code).toBe("invalid");
    const gone = await githubApi({ gh: async () => ok({ repository: { pullRequest: null } }) }).probe(T, 9).catch((x) => x);
    expect(isGhError(gone) && gone.code).toBe("not_found");
});

test("a read that stalls is asked once more, as a new call; a write isn't, and says it took too long", async () => {
    const { ghTiming } = await import("../src/github/gh");
    const was = { ...ghTiming };
    Object.assign(ghTiming, { readMs: 30, commandMs: 60 });
    try {
        let calls = 0;
        // The first call hangs until it's stopped, as a stalled connection does; the next answers.
        const run = (stall: number) => async (_c: string, _a: string[], signal?: AbortSignal) => {
            calls++;
            if (calls <= stall) return new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("stopped"))));
            return ok({ viewer: { login: "octo" } });
        };
        expect(await ghClient(run(1), "/x").graphql("query { viewer { login } }", {})).toMatchObject({ viewer: { login: "octo" } });
        expect(calls).toBe(2);
        calls = 0;
        const e = await ghClient(run(2), "/x").graphql("query { viewer { login } }", {}).catch((x) => x);
        expect(e).toMatchObject({ code: "network", message: "GitHub took too long to answer." });
        expect(calls).toBe(2);
        calls = 0;
        const w = await ghClient(run(1), "/x").graphql("mutation($input: X!) { addComment(input: $input) { clientMutationId } }", { input: {} }).catch((x) => x);
        expect(w.code).toBe("network");
        expect(calls).toBe(1);
        // A caller's own stop isn't a stall: no second call.
        calls = 0;
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 5);
        await ghClient(run(5), "/x").graphql("query { viewer { login } }", {}, { signal: stop.signal }).catch(() => undefined);
        expect(calls).toBe(1);
    } finally {
        Object.assign(ghTiming, was);
    }
});

test("gh's failures as codes the window acts on", () => {
    expect(classify("To get started with GitHub CLI, please run:  gh auth login").code).toBe("sign_in");
    expect(classify("gh: API rate limit exceeded for user (HTTP 403)").code).toBe("rate_limited");
    // Asked without a token (gh couldn't read it): GitHub limits by address and says to sign in.
    expect(classify("gh: API rate limit exceeded for 192.0.2.1. (But here's the good news: Authenticated requests get a higher rate limit. Check out the documentation for more details.) (HTTP 403)").code).toBe("sign_in");
    expect(classify("Could not resolve to a PullRequest with the number of 9.", { notFound: "#9 isn't there." })).toMatchObject({ code: "not_found", message: "#9 isn't there." });
    expect(classify('error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com').code).toBe("network");
    expect(classify("Head branch was modified. Review and try the merge again.").code).toBe("stale");
    expect(classify("Pull Request is not mergeable").code).toBe("conflict");
    expect(classify("Auto merge is not allowed for this repository").code).toBe("not_allowed");
    expect(classify("User can only have one pending review per pull request").code).toBe("conflict");
    expect(classify("Resource not accessible by integration (HTTP 403)").code).toBe("no_access");
    const sso = classify("Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization 'acme'. https://github.com/orgs/acme/sso?authorization_request=abc");
    expect(sso).toMatchObject({ code: "sso", url: "https://github.com/orgs/acme/sso?authorization_request=abc" });
    expect(classify("something odd").code).toBe("gh");
});

test("a rate limit says when it refills; every read notes what's left", async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    const run = async (_c: string, args: string[]) => {
        if (args[1] === "rate_limit") return { code: 0, err: "", out: JSON.stringify({ resources: { graphql: { remaining: 0, reset } } }) };
        return { code: 1, err: "", out: JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }) };
    };
    const e = await ghClient(run, "/x").graphql("query { viewer { login } }", {}).catch((x) => x);
    expect(e).toMatchObject({ code: "rate_limited", retryAt: reset * 1000 });
    const c = ghClient(async () => ok({ viewer: { login: "octo" } }), "/x");
    await c.graphql("query { viewer { login } }", {});
    expect(c.rate()).toEqual({ remaining: 4321, resetAt: Date.parse("2026-12-03T18:00:00Z") });
});

test("the folder's repositories: upstream first, one that can't be seen left out", async () => {
    const realGit = Bun.which("git")!;
    const dir = join(realpathSync(iso.home), "ctx");
    mkdirSync(dir);
    const git = (...a: string[]) => Bun.spawnSync([realGit, ...a], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", "git@github.com:me/fork.git");
    git("remote", "add", "upstream", "https://github.com/octo/sandbox.git");
    git("remote", "add", "gone", "https://github.com/someone/deleted.git");
    git("remote", "add", "elsewhere", "https://gitlab.com/x/y.git");
    const run = async (_c: string, _a: string[], _s?: AbortSignal, stdin?: string) => {
        const v = JSON.parse(stdin!).variables;
        const repo = (i: number) => ({ nameWithOwner: `${v[`o${i}`]}/${v[`n${i}`]}`, isFork: v[`n${i}`] === "fork", parent: v[`n${i}`] === "fork" ? { nameWithOwner: "octo/sandbox" } : null, isPrivate: false, isArchived: false, hasIssuesEnabled: true, viewerPermission: v[`n${i}`] === "fork" ? "ADMIN" : "READ", defaultBranchRef: { name: "main" } });
        return { code: 1, err: "", out: JSON.stringify({ data: { viewer: { login: "me" }, rateLimit: { remaining: 10 }, r0: repo(0), r1: repo(1), r2: null }, errors: [{ type: "NOT_FOUND", path: ["r2"], message: "Could not resolve to a Repository" }] }) };
    };
    const ctx = await githubApi({ gh: run }).context(dir);
    expect(ctx.repos.map((r) => [r.repo, r.remote, r.fork ?? false, r.permission, r.defaultBranch])).toEqual([
        ["octo/sandbox", "upstream", false, "read", "main"],
        ["me/fork", "origin", true, "admin", "main"],
    ]);
    expect(ctx).toMatchObject({ repo: "octo/sandbox", viewer: "me", permission: "read", rate: { remaining: 10 } });
});

test("a whole review in one request: its verdict and line comments; refused beside a pending review or for a moved head", async () => {
    let f = fake();
    await f.api.submitReview(T, 1, { event: "request_changes", body: "See inline.", head: HEAD, comments: [{ path: "a.ts", line: 4, body: "one" }, { path: "a.ts", startLine: 8, line: 9, side: "old", body: "range" }] });
    expect(f.mutations()).toEqual([
        ["addPullRequestReview", { pullRequestId: "PR_1", commitOID: HEAD, event: "REQUEST_CHANGES", body: "See inline.", threads: [{ path: "a.ts", line: 4, side: "RIGHT", body: "one" }, { path: "a.ts", line: 9, side: "LEFT", body: "range", startLine: 8, startSide: "LEFT" }] }],
    ]);
    f = fake({ pending: { id: "PRR_user" } });
    expect((await f.api.submitReview(T, 1, { event: "comment", head: HEAD, comments: [{ path: "a.ts", line: 1, body: "x" }] }).catch((x) => x)).code).toBe("conflict");
    f = fake({ head: "c".repeat(40) });
    expect((await f.api.submitReview(T, 1, { event: "approve", head: HEAD }).catch((x) => x)).code).toBe("stale");
    expect(f.mutations()).toEqual([]);
    // GitHub refuses the whole review for one line outside its diff.
    f = fake({ mutations: { addPullRequestReview: () => ({ code: 1, err: "", out: JSON.stringify({ data: { addPullRequestReview: null }, errors: [{ type: "UNPROCESSABLE", message: "Line could not be resolved" }] }) }) } });
    expect(await f.api.submitReview(T, 1, { event: "comment", head: HEAD, comments: [{ path: "a.ts", line: 50, body: "x" }] }).catch((x) => x)).toMatchObject({ code: "invalid", message: "GitHub takes comments only on lines in its diff." });
    expect((await f.api.submitReview(T, 1, { event: "comment", head: HEAD, comments: [{ path: "a.ts", line: 0, body: "x" }] }).catch((x) => x)).code).toBe("invalid");
});
