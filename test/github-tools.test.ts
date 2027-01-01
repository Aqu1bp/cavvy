// ReadPullRequest, CommentOnPullRequest, UpdatePullRequest and MergePullRequest: what the prompt shows is what's done,
// and who may run them in which permission mode. GitHub is a stand-in: no network.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { githubToolDeps, ReadPullRequestTool, CommentOnPullRequestTool, UpdatePullRequestTool, MergePullRequestTool, githubServerTools, nativeGithubCall, servedGithubName } = await import("../src/tools/github-tools");
const { ghFail } = await import("../src/server/github/api");
const { PermissionChecker } = await import("../src/permissions/checker");
import type { Github } from "../src/server/github/api";
import type { Tool, ToolContext } from "../src/tools/types";
import type { PermissionMode } from "../src/permissions/modes";

const realDeps = { ...githubToolDeps };
afterAll(() => {
    Object.assign(githubToolDeps, realDeps);
    iso.cleanup();
});

const A = "a".repeat(40);
const B = "b".repeat(40);
let head = A;
const url = (n: number) => `https://github.com/example/project/pull/${n}`;
let branchPr: string | undefined = url(7);
let base = "main";
let repo = "example/project";
let did: string[] = [];
let refuse: string | undefined;
const pull = (number: number) => ({
    viewer: { login: "me" },
    repository: {
        nameWithOwner: repo, viewerPermission: "WRITE", squashMergeAllowed: true, viewerDefaultMergeMethod: "SQUASH", defaultBranchRef: { name: "main" }, deleteBranchOnMerge: false, open: { nodes: [] },
        issueOrPullRequest: { __typename: "PullRequest", id: "PR_1", headRefOid: head, baseRefName: base },
        pullRequest: number === 99 ? null : {
            id: "PR_1", number, title: "Retry uploads", state: "OPEN", isDraft: false, headRefName: "retry", baseRefName: base, headRefOid: head, baseRefOid: B, additions: 5, deletions: 1, changedFiles: 1, body: "Closes #3", author: { login: "ann" }, mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE",
            runs: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 1, nodes: [{ __typename: "CheckRun", databaseId: 44, name: "test", status: "COMPLETED", conclusion: "FAILURE", checkSuite: { app: { slug: "github-actions" }, workflowRun: { databaseId: 1, workflow: { name: "CI" } } } }] } } } }] },
            threads: { totalCount: 2, nodes: [
                { id: "THREAD_1", path: "a.ts", line: 3, diffSide: "RIGHT", isResolved: false, comments: { nodes: [{ id: "C1", databaseId: 501, body: "Off by one?", author: { login: "bob" } }] } },
                { id: "THREAD_2", path: "a.ts", line: 9, diffSide: "RIGHT", isResolved: true, comments: { nodes: [{ id: "C2", databaseId: 502, body: "Settled", author: { login: "bob" } }] } },
            ] },
        },
    },
});
const fake = (): Github => ({
    cwd: "/repo", repo, owner: "example", name: "project",
    run: async () => ({ out: "", err: "", code: 0 }),
    query: (async (q: string, vars: any = {}) => {
        if (!q.startsWith("mutation")) return pull(vars.number);
        did.push(/\{(\w+)\(/.exec(q)![1]!);
        return {};
    }) as Github["query"],
    rest: (async (method: string, path: string, body?: any) => {
        if (refuse && path.includes(refuse)) throw ghFail("GitHub said no.");
        did.push(`${method} ${path}${body ? ` ${JSON.stringify(body)}` : ""}`);
        return {};
    }) as Github["rest"],
});
beforeEach(() => {
    [head, branchPr, repo, did, refuse] = [A, url(7), "example/project", [], undefined];
    base = "main";
    githubToolDeps.open = async () => fake();
    githubToolDeps.trusted = () => true;
    githubToolDeps.current = async () => branchPr;
});
const ctx = (ui: any = {}) => ({ state: { cwd: "/repo", projectRoot: "/repo" }, signal: new AbortController().signal, ui }) as unknown as ToolContext;
const run = <I,>(tool: Tool<I>, input: I, c = ctx()) => tool.run(input, c);

describe("reading", () => {
    test("says how it stands, how to read a failed log, and what's open to answer, with the ids that do", async () => {
        const r = await run(ReadPullRequestTool, {});
        expect(r.isError).toBeUndefined();
        const s = String(r.content);
        expect(s).toContain("#7 Retry uploads (open)");
        expect(s).toContain("Merge: ready, though checks failed");
        expect(s).toContain("gh run view --job 44 --log-failed");
        expect(s).toContain("[thread THREAD_1, reply_to 501]");
        expect(s).not.toContain("Settled");
    });
    test("by number or address in this repository; anything else is said, not guessed", async () => {
        for (const pr of [12, "12", "#12", "https://github.com/Example/Project/pull/12"]) expect(String((await run(ReadPullRequestTool, { pr })).content)).toContain("#12 ");
        expect(String((await run(ReadPullRequestTool, { pr: "https://github.com/other/thing/pull/1" })).content)).toContain("is in other/thing");
        expect((await run(ReadPullRequestTool, { pr: "the upload one" })).isError).toBe(true);
        branchPr = undefined;
        expect(String((await run(ReadPullRequestTool, {})).content)).toContain("no pull request");
        githubToolDeps.trusted = () => false;
        expect(String((await run(ReadPullRequestTool, { pr: 1 })).content)).toContain("Trust this folder");
    });
    test("signed out: the user is asked, and it goes on once they have; put off, it says so", async () => {
        let signedIn = false;
        githubToolDeps.open = async () => { if (!signedIn) throw ghFail("GitHub isn't signed in.", "sign_in"); return fake(); };
        const later = await run(ReadPullRequestTool, {}, ctx({ requestSignIn: async () => ({ signedIn: false, text: "The user chose Later." }) }));
        expect(String(later.content)).toContain("chose Later");
        const ok = await run(ReadPullRequestTool, {}, ctx({ requestSignIn: async () => { signedIn = true; return { signedIn: true, text: "" }; } }));
        expect(ok.isError).toBeUndefined();
    });
});

describe("commenting", () => {
    test("on the conversation, on lines at the latest commit, or in a thread", async () => {
        await run(CommentOnPullRequestTool, { body: "Hi" });
        await run(CommentOnPullRequestTool, { body: "Here", path: "a.ts", line: 4, start_line: 2 });
        await run(CommentOnPullRequestTool, { body: "Fixed", reply_to: 501 });
        expect(did[0]).toBe('POST issues/7/comments {"body":"Hi"}');
        expect(did[1]).toStartWith("POST pulls/7/reviews");
        expect(did[1]).toContain(`"commit_id":"${A}"`);
        expect(did[1]).toContain('"start_line":2');
        expect(did[2]).toBe('POST pulls/7/comments/501/replies {"body":"Fixed"}');
    });
    test("a call that says too little or too much is refused before anyone is asked", () => {
        const v = (i: any) => CommentOnPullRequestTool.validate!(i, ctx());
        expect(v({ body: " " })).toBeTruthy();
        expect(v({ body: "x", path: "a.ts" })).toBeTruthy();
        expect(v({ body: "x", path: "a.ts", line: 1, reply_to: 2 })).toBeTruthy();
        expect(v({ body: "x" })).toBeUndefined();
    });
    test("it goes to the pull request the prompt showed, though the branch has changed since", async () => {
        const input = { body: "Hi" };
        const shown: any = await CommentOnPullRequestTool.preview!(input, ctx());
        expect(shown).toEqual({ summary: "example/project#7 Retry uploads", body: "Hi" });
        branchPr = url(8);
        await run(CommentOnPullRequestTool, input);
        expect(did[0]).toStartWith("POST issues/7/");
        repo = "example/elsewhere";
        expect(String((await run(CommentOnPullRequestTool, input)).content)).toContain("repository changed");
        expect(did).toHaveLength(1);
    });
});

test("an issue's number, and a branch whose pull request is in another repository, are refused", async () => {
    for (const r of [await run(CommentOnPullRequestTool, { pr: 99, body: "x" }), await run(UpdatePullRequestTool, { pr: 99, title: "x" })]) expect(String(r.content)).toContain("No pull request #99");
    branchPr = "https://github.com/fork/project/pull/7";
    expect(String((await run(CommentOnPullRequestTool, { body: "x" })).content)).toContain("is in fork/project");
    expect(did).toEqual([]);
});
test("a comment on lines, and a branch update, are for the commit there was when asked", async () => {
    const [comment, update] = [{ body: "x", path: "a.ts", line: 4 }, { update_branch: true }];
    await CommentOnPullRequestTool.preview!(comment, ctx());
    await UpdatePullRequestTool.preview!(update, ctx());
    head = B;
    expect(String((await run(CommentOnPullRequestTool, comment)).content)).toContain("New commits");
    await run(UpdatePullRequestTool, update);
    expect(did).toEqual([`PUT pulls/7/update-branch {"expected_head_sha":"${A}"}`]);
    // From the base it had then too.
    const again = { update_branch: true };
    await UpdatePullRequestTool.preview!(again, ctx());
    base = "release";
    expect(String((await run(UpdatePullRequestTool, again)).content)).toContain("It merges into release now, not main");
    expect(did).toHaveLength(1);
});

describe("updating", () => {
    test("a thread of another pull request isn't resolved, nor anything else in that call done", async () => {
        const r = await run(UpdatePullRequestTool, { title: "New", resolve_threads: ["THREAD_9"] });
        expect(String(r.content)).toContain("no review thread THREAD_9");
        expect(did).toEqual([]);
    });
    test("the prompt lists every change, and each is made", async () => {
        const input = { title: "New", add_reviewers: ["ann"], remove_labels: ["wip"], resolve_threads: ["THREAD_1", "THREAD_2"], draft: false, update_branch: true };
        const shown: any = await UpdatePullRequestTool.preview!(input, ctx());
        expect(shown.body.split("\n")).toEqual(["Title: New", "Ask ann for a review", "Remove labels: wip", "Resolve 2 review threads: a.ts:3 (bob), a.ts:9 (bob)", "Update its branch from the base", "Mark it ready for review"]);
        expect((await run(UpdatePullRequestTool, input)).isError).toBeUndefined();
        expect(did.map((d) => d.split(" {")[0])).toEqual(["PATCH pulls/7", "POST pulls/7/requested_reviewers", "DELETE issues/7/labels/wip", "resolveReviewThread", "resolveReviewThread", "PUT pulls/7/update-branch", "markPullRequestReadyForReview"]);
    });
    test("one that fails half way says what was done", async () => {
        refuse = "requested_reviewers";
        const r = await run(UpdatePullRequestTool, { title: "New", add_reviewers: ["nobody"] });
        expect(r.isError).toBe(true);
        expect(String(r.content)).toContain("Done before that:\n- Title: New");
        did = [];
        const half = fake();
        githubToolDeps.open = async () => ({ ...half, query: (async (q: string, v: any) => { if (v?.id === "THREAD_2") throw ghFail("GitHub said no."); return half.query(q, v); }) as Github["query"] });
        expect(String((await run(UpdatePullRequestTool, { resolve_threads: ["THREAD_1", "THREAD_2"] })).content)).toEndWith("Done before that:\n- Resolved a.ts:3 (bob)");
        githubToolDeps.open = async () => fake();
        refuse = "labels/wip";
        expect(String((await run(UpdatePullRequestTool, { add_labels: ["bug"], remove_labels: ["old", "wip"] })).content)).toEndWith("Done before that:\n- Add labels: bug\n- Removed the label old");
    });
    test("nothing to change, or a list that isn't one, is refused", () => {
        expect(UpdatePullRequestTool.validate!({}, ctx())).toBe("Say what to change.");
        expect(UpdatePullRequestTool.validate!({ resolve_threads: Array.from({ length: 21 }, (_, i) => `T${i}`) }, ctx())).toContain("at most");
        expect(UpdatePullRequestTool.validate!({ add_labels: "bug" } as any, ctx())).toContain("add_labels");
        // Refused before the first is taken off.
        expect(UpdatePullRequestTool.validate!({ remove_labels: ["bug", "x".repeat(201)] }, ctx())).toContain("remove_labels");
    });
});

describe("merging", () => {
    test("the prompt shows the commit, checks and method, and that commit is merged", async () => {
        const input = { delete_branch: true };
        const shown: any = await MergePullRequestTool.preview!(input, ctx());
        expect(shown.summary).toBe("example/project#7 into main");
        expect(shown.body).toContain("retry at aaaaaaa");
        expect(shown.body).toContain("Squash and merge, then delete retry");
        expect(shown.body).toContain("1 failed");
        const r = await run(MergePullRequestTool, input);
        expect(String(r.content)).toStartWith("Merged example/project#7 into main (squash).");
        expect(did[0]).toBe(`PUT pulls/7/merge {"sha":"${A}","merge_method":"squash"}`);
    });
    test("a commit pushed while the prompt was open isn't merged", async () => {
        const input = {};
        await MergePullRequestTool.preview!(input, ctx());
        head = B;
        const r = await run(MergePullRequestTool, input);
        expect(r.isError).toBe(true);
        expect(String(r.content)).toContain("New commits");
        expect(did).toEqual([]);
    });
    test("one sent to another branch while the prompt was open isn't merged", async () => {
        const input = {};
        await MergePullRequestTool.preview!(input, ctx());
        base = "release";
        expect(String((await run(MergePullRequestTool, input)).content)).toContain("merges into release now");
        expect(did).toEqual([]);
        expect(MergePullRequestTool.validate!({ when_ready: true, delete_branch: true }, ctx())).toBeTruthy();
    });
    test("when_ready turns on auto-merge instead", async () => {
        const r = await run(MergePullRequestTool, { when_ready: true });
        expect(String(r.content)).toContain("Auto-merge is on");
        expect(did).toEqual(["enablePullRequestAutoMerge"]);
    });
    test("a prompt that couldn't read it approves no merge", async () => {
        const input = {};
        githubToolDeps.open = async () => { throw ghFail("Can't reach GitHub.", "offline"); };
        await MergePullRequestTool.preview!(input, ctx());
        githubToolDeps.open = async () => fake();
        const r = await run(MergePullRequestTool, input);
        expect(r.isError).toBe(true);
        expect(did).toEqual([]);
    });
});

describe("permissions", () => {
    const check = (tool: Tool<any>, mode: PermissionMode, settings: any = {}) => new PermissionChecker(() => settings, "/repo").check(tool, { body: "x" }, mode, "/repo");
    test("reading never asks", () => {
        for (const m of ["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const) expect(check(ReadPullRequestTool, m).behavior).toBe("allow");
    });
    test("commenting and updating ask, can be allowed for good, and are refused in plan mode; in auto they go to the reviewer", () => {
        for (const t of [CommentOnPullRequestTool, UpdatePullRequestTool]) {
            expect(check(t, "default")).toMatchObject({ behavior: "ask", suggestions: [t.name] });
            expect(check(t, "auto")).toMatchObject({ behavior: "ask", needsClassifier: true });
            expect(check(t, "plan").behavior).toBe("deny");
            expect(check(t, "bypassPermissions").behavior).toBe("allow");
            expect(check(t, "default", { permissions: { allow: [t.name] } }).behavior).toBe("allow");
        }
    });
    test("merging asks every time and offers no 'don't ask again'; in auto it goes to the reviewer", () => {
        for (const m of ["default", "acceptEdits", "auto"] as const) {
            expect(check(MergePullRequestTool, m)).toMatchObject({ behavior: "ask", everyTime: true });
            expect(check(MergePullRequestTool, m).suggestions).toBeUndefined();
            expect(Boolean(check(MergePullRequestTool, m).needsClassifier)).toBe(m === "auto");
        }
        expect(check(MergePullRequestTool, "plan").behavior).toBe("deny");
        expect(check(MergePullRequestTool, "bypassPermissions").behavior).toBe("allow");
        expect(check(MergePullRequestTool, "bypassPermissions", { permissions: { deny: ["MergePullRequest"] } }).behavior).toBe("deny");
    });
});

test("agent CLIs get them under served names, described by those; what people wrote is left as it is", async () => {
    const seen: any[] = [];
    const tools = githubServerTools(async (tool, input) => { seen.push([tool.name, input]); return { text: "Rename MergePullRequest" }; });
    expect(tools.map((t) => t.name)).toEqual(["read_pull_request", "comment_on_pull_request", "update_pull_request", "merge_pull_request"]);
    expect(tools[0]!.description).toContain("comment_on_pull_request");
    expect(tools.map((t) => t.description).join()).not.toMatch(/(Read|CommentOn|Update|Merge)PullRequest/);
    expect((await tools[3]!.call({ pr: 1 }, { signal: new AbortController().signal, meta: {} } as any)).text).toBe("Rename MergePullRequest");
    expect(seen).toEqual([["MergePullRequest", { pr: 1 }]]);
    expect(servedGithubName("MergePullRequest")).toBe("merge_pull_request");
    expect(nativeGithubCall("merge_pull_request", { pr: 1 })).toEqual({ name: "MergePullRequest", input: { pr: 1 } });
    expect(nativeGithubCall("bash", {})).toBeUndefined();
});

describe("in the terminal app", () => {
    test("each prompt shows what it does, and only a yes does it", async () => {
        const [{ App }, { KeyParser }, { stripAnsi }] = await Promise.all([import("../src/ui/app"), import("../src/ui/keys"), import("../src/ui/ansi")]);
        const app: any = new App({ cwd: iso.home, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
        Object.assign(app, { screen: { print: () => ({}), replace() {}, redraw() {}, setLive() {}, settle() {} }, renderLive() {} });
        app.notifier.notify = async () => {};
        /** Asked as a turn asks it, then answered with a key. */
        const prompt = async (tool: Tool<any>, input: any, answer: string) => {
            const said = app.askPermission({ tool, input, title: tool.name, preview: await tool.preview!(input, ctx()), decision: { behavior: "ask" } });
            for (let i = 0; i < 100 && !app.dialogs.length; i++) await Bun.sleep(5);
            const shows = stripAnsi(app.dialogs.at(-1).render(100, 40).join("\n"));
            const keys = new KeyParser();
            for (const k of [...keys.feed(answer), ...keys.flushEscape()]) app.dialogs.at(-1).onKey(k);
            const { allow } = await said;
            if (allow) await run(tool, input);
            return { shows, allow };
        };
        const merge = await prompt(MergePullRequestTool, { delete_branch: true }, "\x1b");
        for (const words of ["Merge a pull request", "example/project#7 into main", "Retry uploads", "retry at aaaaaaa, +5 -1", "Squash and merge, then delete retry", "1 failed", "1. Yes", "2. No, and tell"]) expect(merge.shows).toContain(words);
        expect([merge.allow, did]).toEqual([false, []]);
        expect((await prompt(MergePullRequestTool, {}, "\r")).allow).toBe(true);
        expect(did[0]).toBe(`PUT pulls/7/merge {"sha":"${A}","merge_method":"squash"}`);
        const comment = await prompt(CommentOnPullRequestTool, { body: "Looks right to me." }, "\x1b");
        for (const words of ["Comment on a pull request", "Looks right to me."]) expect(comment.shows).toContain(words);
        const update = await prompt(UpdatePullRequestTool, { add_labels: ["bug"], resolve_threads: ["THREAD_1"] }, "\x1b");
        for (const words of ["Update a pull request", "Add labels: bug", "Resolve 1 review thread: a.ts:3 (bob)"]) expect(update.shows).toContain(words);
    });
});
