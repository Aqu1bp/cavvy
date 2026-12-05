// GitHub's answers as the window's shapes (src/github/parse.ts), on answers recorded from a throwaway repository
// (scripts/probes/github.ts, scrubbed) and variations of them for each state of the merge box.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { checksOf, issueDetailOf, issueSummaryOf, mergeStateOf, prDetailOf, prSummaryOf, reviewersOf, threadOf } from "../src/github/parse";
import { branchStack } from "../src/github/stack";
import { scopedQuery, words } from "../src/github/search";

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, "fixtures/github", name), "utf-8")).data;
function detail(name: string, edit?: (pr: any, repo: any) => void) {
    const d = fixture(name);
    edit?.(d.repository.pullRequest, d.repository);
    const pr = d.repository.pullRequest;
    return prDetailOf("octo/sandbox", d, { timeline: pr.timelineItems.nodes, threads: pr.reviewThreads.nodes, contexts: pr.commits_.nodes[0].commit.statusCheckRollup?.contexts?.nodes ?? [] });
}

test("a pull request with statuses, a review and its threads", () => {
    const d = detail("pr-1.json");
    expect(d).toMatchObject({ repo: "octo/sandbox", number: 1, state: "open", author: "octo", head: { ref: "small", fork: false }, base: { ref: "main" } });
    expect(d.labels.map((l) => l.name)).toEqual(["enhancement"]);
    expect(d.milestone?.title).toBe("v1.0");
    expect(d.closes.map((i) => i.number)).toEqual([9]);
    // Failing first, then pending, then the rest.
    expect(d.checks.items.map((c) => [c.id, c.status, c.required])).toEqual([
        ["status:lint", "failure", false],
        ["status:slow", "pending", false],
        ["status:check", "success", false],
    ]);
    expect(d.checks.rollup).toBe("failing");
    // Non-required checks failing: it can still merge ("Ready to merge" and "1 check failed").
    expect(d.merge).toMatchObject({ status: "unstable", mergeable: "mergeable", methods: ["merge", "squash", "rebase"], defaultMethod: "squash", blockers: [] });
    expect(d.merge.message.squash?.subject).toContain("(#1)");
    expect(d.merge.message.rebase).toBeUndefined();
    // A one-line thread has no start line; a range has one.
    expect(d.threads.map((t) => [t.path, t.startLine, t.line, t.side, t.subject, t.outdated])).toEqual([
        ["src/mod1.ts", undefined, 3, "new", "line", false],
        ["docs/long.md", 99, 101, "new", "line", false],
    ]);
    expect(d.threads[0]!.diffHunk.startsWith("@@")).toBe(true);
    const review = d.timeline.find((i) => i.kind === "review");
    expect(review).toMatchObject({ kind: "review", state: "commented", threads: d.threads.map((t) => t.id) });
    expect(d.timeline.map((i) => (i.kind === "event" ? i.event : i.kind))).toEqual(["commits", "milestoned", "labeled", "assigned", "comment", "review"]);
    expect(d.viewer).toMatchObject({ login: "octo", permission: "admin", isAuthor: true, canComment: true, canUpdate: true });
    expect(d.viewer.reviewedSha).toBe(d.head.sha);
    expect(d.pendingReview).toBeUndefined();
});

test("the merge box: draft, conflicts, and each other state, most pressing first", () => {
    expect(detail("pr-2.json").merge.blockers).toEqual(["draft"]);
    expect(detail("pr-3.json").merge).toMatchObject({ status: "dirty", mergeable: "conflicting", blockers: ["conflicts"] });
    const variant = (edit: (pr: any, repo: any) => void) => detail("pr-6.json", edit).merge;
    expect(variant((pr) => (pr.mergeStateStatus = "BEHIND")).blockers).toEqual(["behind"]);
    expect(variant((pr) => ((pr.mergeStateStatus = "BLOCKED"), (pr.reviewDecision = "CHANGES_REQUESTED"))).blockers).toEqual(["changes_requested"]);
    expect(variant((pr) => ((pr.mergeStateStatus = "BLOCKED"), (pr.reviewDecision = "REVIEW_REQUIRED"))).blockers).toEqual(["review_required"]);
    expect(variant((pr) => ((pr.mergeStateStatus = "UNKNOWN"), (pr.mergeable = "UNKNOWN"))).blockers).toEqual(["checking"]);
    expect(variant((pr) => (pr.mergeStateStatus = "BLOCKED")).blockers).toEqual(["blocked"]);
    expect(variant((_pr, repo) => (repo.viewerPermission = "READ")).blockers).toEqual(["no_permission"]);
    // Required checks: failing and pending.
    const withChecks = (state: string) =>
        variant((pr) => {
            pr.mergeStateStatus = "BLOCKED";
            pr.commits_.nodes[0].commit.statusCheckRollup = { state, contexts: { pageInfo: {}, nodes: [{ __typename: "StatusContext", context: "check", state, isRequired: true }, { __typename: "StatusContext", context: "other", state: "FAILURE", isRequired: false }] } };
        }).blockers;
    expect(withChecks("FAILURE")).toEqual(["checks_failing"]);
    expect(withChecks("PENDING")).toEqual(["checks_pending"]);
    // Auto-merge on, a merge queue, a repository that deletes branches and allows updating them.
    const m = variant((pr, repo) => {
        pr.autoMergeRequest = { mergeMethod: "SQUASH", enabledAt: "2026-12-01T00:00:00Z", enabledBy: { login: "kim" } };
        pr.isMergeQueueEnabled = true;
        pr.mergeQueueEntry = { position: 3, state: "QUEUED" };
        repo.autoMergeAllowed = true;
        repo.deleteBranchOnMerge = true;
        repo.allowUpdateBranch = true;
        repo.squashMergeAllowed = false;
    });
    expect(m).toMatchObject({ autoMergeAllowed: true, autoMerge: { method: "squash", by: "kim" }, queue: { position: 3, state: "queued" }, deleteBranchOnMerge: true, updateBranchAllowed: true, methods: ["merge", "rebase"] });
    expect(m.message.squash).toBeUndefined();
    // Merged or closed: nothing blocks.
    expect(variant((pr) => ((pr.state = "MERGED"), (pr.mergeStateStatus = "UNKNOWN"))).blockers).toEqual([]);
});

test("the base branch's required checks that haven't reported are expected; approvals still needed are counted", () => {
    const rules = (pr: any) => {
        pr.baseRef = {
            branchProtectionRule: { requiredStatusCheckContexts: ["build"], requiredApprovingReviewCount: 1 },
            refUpdateRule: null,
            rules: { nodes: [{ type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: [{ context: "lint" }, { context: "deploy" }] } }, { type: "PULL_REQUEST", parameters: { requiredApprovingReviewCount: 2 } }] },
        };
        pr.mergeStateStatus = "BLOCKED";
        pr.reviewDecision = "REVIEW_REQUIRED";
        pr.latestOpinionatedReviews = { nodes: [{ author: { login: "kim" }, state: "APPROVED" }] };
    };
    const d = detail("pr-1.json", rules);
    // build and deploy haven't reported; lint has, and whether it's required stays GitHub's to say.
    expect(d.checks.items.map((c) => [c.name, c.status, c.required, c.expected ?? false])).toEqual([
        ["lint", "failure", false, false],
        ["build", "pending", true, true],
        ["deploy", "pending", true, true],
        ["slow", "pending", false, false],
        ["check", "success", false, false],
    ]);
    expect(d.merge.blockers).toEqual(["review_required", "checks_pending"]);
    // Two required, one given.
    expect(d.merge.reviewsNeeded).toBe(1);
    // Only an open pull request expects anything.
    expect(detail("pr-1.json", (pr) => (rules(pr), (pr.state = "MERGED"))).checks.items.some((c) => c.expected)).toBe(false);
    // A passing rollup with one still expected is pending.
    const passing = detail("pr-6.json", (pr) => {
        pr.baseRef = { refUpdateRule: { requiredStatusCheckContexts: ["build"] } };
        pr.commits_.nodes[0].commit.statusCheckRollup = { state: "SUCCESS", contexts: { pageInfo: {}, nodes: [{ __typename: "StatusContext", context: "other", state: "SUCCESS" }] } };
    });
    expect(passing.checks.rollup).toBe("pending");
});

test("why the viewer can't change it, in words, GitHub's unknown reasons left out", () => {
    const d = detail("pr-1.json", (pr) => (pr.viewerCannotUpdateReasons = ["INSUFFICIENT_ACCESS", "SOMETHING_NEW", "LOCKED"]));
    expect(d.viewer.cannotUpdate).toEqual(["Only its author or people with write access can change this.", "This conversation is locked."]);
    expect(detail("pr-1.json", (pr) => (pr.viewerCannotUpdateReasons = ["SOMETHING_NEW"])).viewer.cannotUpdate).toBeUndefined();
});

test("an archived repository: nothing offers to change it", () => {
    const d = detail("pr-1.json", (_pr, repo) => (repo.isArchived = true));
    expect(d.viewer).toMatchObject({ canComment: false, canUpdate: false, canMergeAsAdmin: false, canUpdateBranch: false });
    expect(d.merge.blockers).toContain("no_permission");
    expect(d.checks.items.some((c) => c.canRerun)).toBe(false);
});

test("a locked conversation: only those with write access can comment", () => {
    expect(detail("pr-1.json", (pr) => (pr.locked = true)).viewer.canComment).toBe(true);
    expect(detail("pr-1.json", (pr, repo) => ((pr.locked = true), (repo.viewerPermission = "TRIAGE"))).viewer.canComment).toBe(false);
});

test("a fork's pull request whose fork is gone, a deleted branch, a pending review", () => {
    const d = detail("pr-1.json", (pr) => {
        pr.isCrossRepository = true;
        pr.headRepository = null;
        pr.maintainerCanModify = false;
        pr.pending = { nodes: [{ id: "PRR_9", createdAt: "2026-12-01T00:00:00Z", commit: { oid: "a".repeat(40) }, comments: { totalCount: 3 } }] };
    });
    expect(d.head).toMatchObject({ fork: true, maintainerCanModify: false });
    expect(d.head.repo).toBeUndefined();
    expect(d.pendingReview).toEqual({ id: "PRR_9", comments: 3, at: Date.parse("2026-12-01T00:00:00Z"), sha: "a".repeat(40) });
    expect(detail("pr-1.json", (pr) => (pr.headRef = null)).head.deleted).toBe(true);
});

test("threads: outdated keeps where it was written; resolved says by whom; pending comments", () => {
    const t = threadOf({
        id: "T",
        path: "a.ts",
        line: null,
        startLine: null,
        originalLine: 12,
        originalStartLine: 10,
        diffSide: "LEFT",
        isOutdated: true,
        isResolved: true,
        resolvedBy: { login: "kim" },
        subjectType: "LINE",
        comments: { totalCount: 60, nodes: [{ id: "C", author: null, body: "x", createdAt: "2026-12-01T00:00:00Z", state: "PENDING", diffHunk: "@@ -1 +1 @@" }] },
    });
    expect(t).toMatchObject({ outdated: true, resolved: true, resolvedBy: "kim", side: "old", originalLine: 12, originalStartLine: 10, more: 59 });
    expect(t.line).toBeUndefined();
    expect(t.comments[0]).toMatchObject({ author: "ghost", pending: true });
    expect(threadOf({ id: "F", path: "a.ts", subjectType: "FILE", diffSide: "RIGHT", comments: { nodes: [] } }).subject).toBe("file");
});

test("checks: only the latest run of each workflow, its newest attempt; Actions jobs have logs and re-runs", () => {
    const run = (id: number, suite: number, name: string, conclusion: string | null, required = false) => ({
        __typename: "CheckRun",
        databaseId: id,
        name,
        status: conclusion ? "COMPLETED" : "IN_PROGRESS",
        conclusion,
        isRequired: required,
        detailsUrl: `https://github.com/o/r/actions/runs/1/job/${id}`,
        checkSuite: { databaseId: suite, status: conclusion ? "COMPLETED" : "IN_PROGRESS", app: { slug: "github-actions", name: "GitHub Actions" }, workflowRun: { databaseId: 500 + suite, event: "pull_request", workflow: { databaseId: 7, name: "CI" } } },
    });
    const c = checksOf({ state: "FAILURE" }, [run(1, 1, "build", "FAILURE", true), run(2, 2, "build", "SUCCESS", true), run(3, 2, "test", "FAILURE"), run(4, 2, "test", "SUCCESS"), run(5, 2, "lint", "FAILURE")], { canRerun: true });
    expect(c.items.map((x) => [x.id, x.name, x.status])).toEqual([
        ["run:5", "lint", "failure"],
        ["run:2", "build", "success"],
        ["run:4", "test", "success"],
    ]);
    expect(c.items[0]).toMatchObject({ hasLog: true, runId: "502", canRerun: true, workflow: "CI", app: "GitHub Actions" });
    expect(c.items[1]!.canRerun).toBeUndefined();
    expect(checksOf(null, [], { canRerun: true })).toEqual({ rollup: "none", items: [] });
    expect(checksOf(null, [run(9, 9, "slow", null, true)], { canRerun: true })).toMatchObject({ rollup: "pending", requiredOpen: true });
});

test("reviewers: requests, the latest review that counts, code owners, teams", () => {
    const r = reviewersOf({
        latestReviews: { nodes: [{ author: { __typename: "User", login: "kim" }, state: "COMMENTED", submittedAt: "2026-12-01T00:00:00Z" }, { author: { __typename: "User", login: "lee" }, state: "COMMENTED" }] },
        latestOpinionatedReviews: { nodes: [{ author: { __typename: "User", login: "kim" }, state: "APPROVED", submittedAt: "2026-12-02T00:00:00Z" }] },
        reviewRequests: { nodes: [{ asCodeOwner: true, requestedReviewer: { __typename: "Team", slug: "core", organization: { login: "acme" } } }, { asCodeOwner: false, requestedReviewer: { __typename: "User", login: "lee" } }] },
    });
    expect(r.map((x) => [x.actor.login, x.actor.kind, x.requested, x.state, x.codeOwner])).toEqual([
        ["kim", "user", false, "approved", undefined],
        ["lee", "user", true, "commented", undefined],
        ["acme/core", "team", true, undefined, true],
    ]);
});

test("lists: rows of pull requests and issues", () => {
    const list = fixture("pr-list.json");
    const rows = list.search.nodes.map((n: any) => prSummaryOf(n, new Set([3])));
    const one = rows.find((r: any) => r.number === 1);
    expect(one).toMatchObject({ number: 1, state: "open", checks: "failing", head: "small", base: "main", fork: false });
    expect(rows.find((r: any) => r.number === 2).state).toBe("draft");
    expect(rows.find((r: any) => r.number === 3).reviewRequested).toBe(true);
    const issues = fixture("issue-list.json").search.nodes.map(issueSummaryOf);
    const nine = issues.find((i: any) => i.number === 9);
    expect(nine).toMatchObject({ state: "open", labels: [{ name: "bug" }, { name: "area-core" }], assignees: ["octo"], linkedPrs: 1 });
    expect(issues.find((i: any) => i.number === 12)).toMatchObject({ state: "closed", reason: "not_planned" });
});

test("an issue: its events, the pull requests linked to it", () => {
    const d = fixture("issue-9.json");
    const i = issueDetailOf("octo/sandbox", d, { timeline: d.repository.issue.timelineItems.nodes });
    expect(i).toMatchObject({ number: 9, state: "open", milestone: { title: "v1.0" } });
    expect(i.linkedPrs).toEqual([{ number: 1, title: "Small change", state: "open", url: "https://github.com/octo/sandbox/pull/1", closes: true }]);
    expect(i.timeline.map((x) => (x.kind === "event" ? `${x.event}:${x.detail}` : x.kind))).toEqual(["milestoned:v1.0", "assigned:octo", "labeled:bug", "labeled:area-core", "referenced:#1"]);
    expect(i.viewer).toMatchObject({ canUpdate: true, canClose: true, canComment: true });
});

test("a stack from branches: below and above, a fork's left out, at most 10", () => {
    const pr = (number: number, head: string, base: string, more: object = {}) => ({ number, title: `#${number}`, state: "OPEN", headRefName: head, baseRefName: base, ...more });
    const open = [pr(5, "a", "main"), pr(6, "b", "a"), pr(7, "c", "b"), pr(8, "x", "main"), pr(9, "d", "c", { isCrossRepository: true })];
    expect(branchStack(6, open)?.entries.map((e) => [e.number, e.position])).toEqual([[5, 1], [6, 2], [7, 3]]);
    expect(branchStack(6, open)?.base).toBe("main");
    expect(branchStack(8, open)).toBeUndefined();
    // The bottom merged with its branch kept: still in the stack, merged, so the next can be retargeted.
    const kept = branchStack(7, [pr(5, "a", "main", { state: "MERGED" }), pr(6, "b", "a", { state: "MERGED" }), pr(7, "c", "b")]);
    expect(kept?.entries.map((e) => [e.number, e.state, e.base])).toEqual([[6, "merged", "a"], [7, "open", "b"]]);
    expect(kept?.base).toBe("a");
    // Its branch deleted, GitHub moved the next onto main: alone again.
    expect(branchStack(7, [pr(6, "b", "main", { state: "MERGED" }), pr(7, "c", "main")])).toBeUndefined();
    const deep = Array.from({ length: 14 }, (_, i) => pr(i + 1, `s${i + 1}`, i ? `s${i}` : "main"));
    expect(branchStack(1, deep)?.entries).toHaveLength(10);
});

test("a search is kept to the page's repository and kind", () => {
    expect(words('label:"good first issue" -author:app/dependabot is:open')).toEqual(['label:"good first issue"', "-author:app/dependabot", "is:open"]);
    expect(scopedQuery("o/r", "pr", "repo:cli/cli org:x user:y is:issue is:open is:merged")).toBe("repo:o/r is:pr is:open is:merged sort:updated-desc");
    expect(scopedQuery("o/r", "issue", "is:pr sort:created-asc label:bug")).toBe("repo:o/r is:issue sort:created-asc label:bug");
});
