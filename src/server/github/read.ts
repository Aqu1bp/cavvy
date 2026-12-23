// The app's Pull requests and Issues screens' reads: lists by GitHub's own search, one pull request or issue whole, a
// pull request's files, a failed check's log, and who and what there is to pick from. One GraphQL call each where one
// will do, and at once where GitHub would do its parts one after another; its text is redacted on its way in.
import { redact } from "../../util/redact";
import { ghError, ghFail, type Github } from "./api";
import { parsePatch } from "./patch";
import { stackOf } from "./stack";
import type { GhActor, GhCheck, GhCheckCounts, GhChoices, GhComment, GhEvent, GhFile, GhFiles, GhIssue, GhIssueRow, GhLabel, GhList, GhMergeMethod, GhMergeState, GhPull, GhPullRow, GhPullState, GhRepo, GhReviewer, GhReviewState, GhStackItem, GhThread } from "./types";

const text = (v: unknown, max = 500) => (typeof v === "string" ? redact(v).slice(0, max) : "");
/** GitHub takes 65,536 characters in a description or comment. */
const body = (v: unknown) => text(v, 70_000);
const time = (v: unknown) => (typeof v === "string" ? Date.parse(v) || 0 : 0);
const nodes = (v: any): any[] => (Array.isArray(v?.nodes) ? v.nodes.filter(Boolean) : []);

/** GitHub names a deleted account's work "ghost". */
export const actor = (v: any): GhActor => {
    const login = text(v?.login, 100) || "ghost";
    return v?.__typename === "Bot" || login.endsWith("[bot]") ? { login: login.replace(/\[bot\]$/, ""), bot: true } : { login };
};
const labelsOf = (v: any): GhLabel[] => nodes(v).map((l) => ({ name: text(l.name, 100), color: /^[0-9a-f]{6}$/i.test(l.color) ? l.color : "888888" }));

export function pullState(v: any): GhPullState {
    if (v?.state === "MERGED") return "merged";
    if (v?.state === "CLOSED") return "closed";
    return v?.isDraft ? "draft" : "open";
}
const issueState = (v: any): GhIssueRow["state"] => (v?.state !== "CLOSED" ? "open" : v.stateReason === "NOT_PLANNED" || v.stateReason === "DUPLICATE" ? "dropped" : "done");
const decision = (v: unknown): GhPullRow["decision"] => (v === "APPROVED" ? "approved" : v === "CHANGES_REQUESTED" ? "changes" : v === "REVIEW_REQUIRED" ? "required" : undefined);

/** A check run's or a commit status's state, as one of the three a count has. */
const bucket = (state: string): keyof GhCheckCounts =>
    /^(SUCCESS|NEUTRAL|SKIPPED|COMPLETED)$/.test(state) ? "passed" : /^(FAILURE|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED|STARTUP_FAILURE|STALE)$/.test(state) ? "failed" : "pending";

export function counts(rollup: any): GhCheckCounts | undefined {
    const by = [...(rollup?.contexts?.checkRunCountsByState ?? []), ...(rollup?.contexts?.statusContextCountsByState ?? [])];
    if (!by.length) return undefined;
    const out: GhCheckCounts = { passed: 0, failed: 0, pending: 0 };
    for (const c of by) out[bucket(c.state)] += c.count;
    // GitHub's own verdict: runs a later one replaced (cancelled by a new push, say) are in the counts, not in it.
    if (rollup.state === "SUCCESS") return { passed: out.passed + out.failed + out.pending, failed: 0, pending: 0 };
    return out.passed + out.failed + out.pending ? out : undefined;
}

const COUNTS = "statusCheckRollup{state contexts(first:1){checkRunCountsByState{state count} statusContextCountsByState{state count}}}";
const ACTOR = "__typename login";
const ROW = `number title state isDraft isCrossRepository headRefName baseRefName additions deletions changedFiles updatedAt mergeable reviewDecision
 author{${ACTOR}} labels(first:12){nodes{name color}} comments{totalCount} reviewThreads{totalCount} autoMergeRequest{enabledAt}
 commits(last:1){nodes{commit{${COUNTS}}}}`;
const ISSUE_ROW = `number title state stateReason createdAt updatedAt author{${ACTOR}} labels(first:12){nodes{name color}} assignees(first:8){nodes{${ACTOR}}} comments{totalCount}
 closedByPullRequestsReferences(first:5,includeClosedPrs:true){nodes{number state isDraft repository{nameWithOwner}}} repository{nameWithOwner}`;

export function pullRow(v: any, asked = false): GhPullRow {
    const checks = counts(nodes(v.commits)[0]?.commit?.statusCheckRollup);
    const state = pullState(v);
    const d = decision(v.reviewDecision);
    return {
        number: v.number, title: text(v.title, 400), state, author: actor(v.author), head: text(v.headRefName, 300), base: text(v.baseRefName, 300),
        ...(v.isCrossRepository ? { fork: true as const } : {}),
        labels: labelsOf(v.labels), added: v.additions ?? 0, removed: v.deletions ?? 0, files: v.changedFiles ?? 0,
        comments: (v.comments?.totalCount ?? 0) + (v.reviewThreads?.totalCount ?? 0), updatedAt: time(v.updatedAt),
        ...(d ? { decision: d } : {}), ...(checks ? { checks } : {}), ...(asked ? { reviewAsked: true as const } : {}), ...(v.autoMergeRequest ? { autoMerge: true as const } : {}),
        ...((state === "open" || state === "draft") && v.mergeable === "CONFLICTING" ? { conflicts: true as const } : {}),
    };
}
export function issueRow(v: any): GhIssueRow {
    return {
        number: v.number, title: text(v.title, 400), state: issueState(v), author: actor(v.author), labels: labelsOf(v.labels), assignees: nodes(v.assignees).map(actor),
        comments: v.comments?.totalCount ?? 0, createdAt: time(v.createdAt), updatedAt: time(v.updatedAt),
        pulls: nodes(v.closedByPullRequestsReferences).map((p) => ({ number: p.number, state: pullState(p), ...(p.repository?.nameWithOwner && p.repository.nameWithOwner !== v.repository?.nameWithOwner ? { repo: p.repository.nameWithOwner } : {}) })),
    };
}

/** The person's words, in this repository only: a repo:, org: or user: of their own would bring in another's. */
export function searchQuery(repo: string, kind: "pr" | "issue", query: string): string {
    const own = query.replace(/[\r\n]+/g, " ").match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? [];
    const kept = own.filter((w) => !/^-?(?:(?:repo|org|user|enterprise):|(?:is|type):(?:pr|issue|pull-request)$)/i.test(w));
    return [`repo:${repo}`, `is:${kind}`, ...(kept.some((w) => /^sort:/i.test(w)) ? [] : ["sort:updated-desc"]), ...kept].join(" ").slice(0, 900);
}

/** The view everyone starts on: what's open. It's read with what waits on them, however long ago that moved. */
export const OPEN = "is:open";
const PAGE = 50;

export async function listGithub(gh: Github, kind: "pr" | "issue", query: string, after?: string): Promise<GhList> {
    const pr = kind === "pr";
    const page = `pageInfo{hasNextPage endCursor} nodes{... on ${pr ? `PullRequest{${ROW}}` : `Issue{${ISSUE_ROW}}`}}`;
    const inbox = pr && query.trim() === OPEN && !after;
    const q = (words: string) => searchQuery(gh.repo, kind, words);
    // Three searches in one question are done in a row, twice as long as asked side by side.
    const waiting = async (words: string) => (inbox ? (await gh.query(`query($q:String!){found:search(type:ISSUE,query:$q,first:${PAGE}){${page}}}`, { q: q(words) })).found : undefined);
    const [d, forMe, mine] = await Promise.all([
        gh.query(`query($owner:String!,$name:String!,$q:String!,$after:String){viewer{login} repository(owner:$owner,name:$name){defaultBranchRef{name}} all:search(type:ISSUE,query:$q,first:${PAGE},after:$after){issueCount ${page}}}`, { q: q(query), after: after ?? null }),
        waiting("is:open review-requested:@me"),
        waiting("is:open author:@me"),
    ]);
    // GitHub's search lags its own record by some seconds: one just merged or closed is still found as open, saying it isn't.
    const open = /(?:^|\s)(?:is|state):open(?=\s|$)/i.test(query);
    const found = (v: any) => nodes(v).filter((x) => x.number && (!open || x.state === "OPEN"));
    const next = d.all?.pageInfo?.hasNextPage ? (d.all.pageInfo.endCursor as string) : undefined;
    const base = { repo: gh.repo, base: text(d.repository?.defaultBranchRef?.name, 300), me: text(d.viewer?.login, 100), total: d.all?.issueCount ?? 0, ...(next ? { next } : {}) };
    if (!pr) return { ...base, issues: found(d.all).map(issueRow) };
    const asked = new Set(nodes(forMe).map((v) => v.number));
    const rows = new Map<number, GhPullRow>();
    for (const v of [...found(forMe), ...found(mine), ...found(d.all)]) if (!rows.has(v.number)) rows.set(v.number, pullRow(v, asked.has(v.number)));
    return { ...base, pulls: [...rows.values()].sort((a, b) => b.updatedAt - a.updatedAt) };
}

// ---------------------------------------------------------------------------
// One, whole

const REPO = "nameWithOwner viewerPermission mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed deleteBranchOnMerge viewerDefaultMergeMethod defaultBranchRef{name}";
const METHOD: Record<string, GhMergeMethod> = { SQUASH: "squash", MERGE: "merge", REBASE: "rebase" };
export function repoOf(gh: Pick<Github, "repo">, me: unknown, r: any): GhRepo {
    const methods = ([["squash", r.squashMergeAllowed], ["merge", r.mergeCommitAllowed], ["rebase", r.rebaseMergeAllowed]] as const).filter(([, on]) => on).map(([m]) => m);
    const first = METHOD[r.viewerDefaultMergeMethod];
    return {
        repo: gh.repo, me: text(me, 100), defaultBranch: text(r.defaultBranchRef?.name, 300), canWrite: ["ADMIN", "MAINTAIN", "WRITE"].includes(r.viewerPermission),
        methods, method: first && methods.includes(first) ? first : (methods[0] ?? "merge"), autoMerge: r.autoMergeAllowed === true, deletesBranch: r.deleteBranchOnMerge === true,
    };
}

const COMMENT = `id databaseId body createdAt lastEditedAt url viewerDidAuthor author{${ACTOR}}`;
const comment = (v: any): GhComment => ({
    id: v.id, ...(v.databaseId ? { databaseId: v.databaseId } : {}), author: actor(v.author), body: body(v.body), at: time(v.createdAt),
    ...(v.lastEditedAt ? { edited: true as const } : {}), ...(typeof v.url === "string" ? { url: v.url } : {}), ...(v.viewerDidAuthor ? { mine: true as const } : {}),
});
const REVIEW: Record<string, GhReviewState> = { APPROVED: "approved", CHANGES_REQUESTED: "changes", COMMENTED: "commented", DISMISSED: "dismissed", PENDING: "pending" };

const ISSUE_EVENTS = `... on ClosedEvent{id createdAt actor{${ACTOR}}} ... on ReopenedEvent{id createdAt actor{${ACTOR}}} ... on RenamedTitleEvent{id createdAt actor{${ACTOR}} currentTitle}`;
const EVENT: Record<string, Extract<GhEvent, { t: "event" }>["what"]> = {
    MergedEvent: "merged", ClosedEvent: "closed", ReopenedEvent: "reopened", ReadyForReviewEvent: "ready", ConvertToDraftEvent: "draft", HeadRefForcePushedEvent: "pushed",
    RenamedTitleEvent: "renamed", AutoMergeEnabledEvent: "auto-merge", AutoMergeDisabledEvent: "auto-merge-off", ReviewRequestedEvent: "asked",
};

export function events(items: any[]): GhEvent[] {
    const out: GhEvent[] = [];
    for (const v of items) {
        const kind = v.__typename;
        if (kind === "IssueComment") out.push({ t: "comment", ...comment(v) });
        else if (kind === "PullRequestReview") {
            // One without words of its own shows by its threads; its verdict still counts.
            const state = REVIEW[v.state] ?? "commented";
            if (state === "pending" || (state === "commented" && !v.body && !v.comments?.totalCount)) continue;
            out.push({ t: "review", id: v.id, author: actor(v.author), state, body: body(v.body), at: time(v.submittedAt ?? v.createdAt), ...(typeof v.url === "string" ? { url: v.url } : {}) });
        } else if (kind === "PullRequestCommit") {
            const c = v.commit ?? {};
            out.push({ t: "commit", id: v.id, oid: text(c.oid, 64), subject: text(c.messageHeadline, 300), author: c.author?.user ? actor(c.author.user) : { login: text(c.author?.name, 100) || "ghost" }, at: time(c.committedDate) });
        } else if (EVENT[kind]) {
            const detail = kind === "RenamedTitleEvent" ? text(v.currentTitle, 300) : kind === "ReviewRequestedEvent" ? text(v.requestedReviewer?.login ?? v.requestedReviewer?.name, 100) : kind === "MergedEvent" ? text(v.mergeRefName, 300) : "";
            out.push({ t: "event", id: v.id, what: EVENT[kind]!, author: actor(v.actor), at: time(v.createdAt), ...(detail ? { detail } : {}) });
        }
    }
    // Merging closes: said once.
    const merged = out.some((e) => e.t === "event" && e.what === "merged");
    return out.filter((e) => !(merged && e.t === "event" && e.what === "closed"));
}

const words = (v: string) => (v ? v[0] + v.slice(1).toLowerCase().replaceAll("_", " ") : "");
export function check(v: any): GhCheck | undefined {
    if (v.__typename === "StatusContext") {
        const b = bucket(v.state);
        return {
            id: `s:${text(v.context, 200)}`, name: text(v.context, 200), group: "Statuses", status: b, ...(v.description ? { note: text(v.description, 200) } : {}), ...(v.isRequired ? { required: true as const } : {}),
            ...(/^https?:/.test(v.targetUrl ?? "") ? { url: v.targetUrl } : {}), startedAt: time(v.createdAt),
        };
    }
    if (v.__typename !== "CheckRun") return undefined;
    const done = v.status === "COMPLETED";
    const c = String(v.conclusion ?? "");
    const status = !done ? "pending" : c === "SKIPPED" || c === "NEUTRAL" ? "skipped" : c === "CANCELLED" ? "cancelled" : bucket(c);
    const suite = v.checkSuite;
    const actions = suite?.app?.slug === "github-actions";
    const note = !done ? (v.status === "IN_PROGRESS" ? "" : words(v.status)) : /^(SUCCESS|FAILURE|SKIPPED|CANCELLED)$/.test(c) ? "" : words(c);
    return {
        id: String(v.databaseId), name: text(v.name, 200), group: text(suite?.workflowRun?.workflow?.name ?? suite?.app?.name, 200) || "Checks", status, ...(note ? { note } : {}), ...(v.isRequired ? { required: true as const } : {}),
        ...(/^https?:/.test(v.detailsUrl ?? "") ? { url: v.detailsUrl } : {}), ...(v.startedAt ? { startedAt: time(v.startedAt) } : {}), ...(done && v.completedAt ? { endedAt: time(v.completedAt) } : {}),
        ...(actions ? { job: String(v.databaseId), ...(suite.workflowRun?.databaseId ? { run: String(suite.workflowRun.databaseId) } : {}) } : {}),
    };
}
/** A job run again leaves its earlier runs in the list: the newest of each name counts. What needs looking at comes first. */
export function checksOf(items: any[]): GhCheck[] {
    const newest = new Map<string, GhCheck>();
    for (const v of items) {
        const c = check(v);
        if (!c) continue;
        // By the workflow itself: two can have the same name.
        const key = `${v.checkSuite?.workflowRun?.workflow?.id ?? c.group}\0${c.name}`;
        const was = newest.get(key);
        // One skipped by a later event of the same workflow (a label, a merge) doesn't stand for the one that ran.
        const newer = !was || (c.status === "skipped") === (was.status === "skipped") ? (c.startedAt ?? 0) >= (was?.startedAt ?? 0) : was.status === "skipped";
        if (newer) newest.set(key, c);
    }
    const rank = { failed: 0, cancelled: 1, pending: 2, passed: 3, skipped: 4 };
    return [...newest.values()].sort((a, b) => rank[a.status] - rank[b.status] || a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

/** Who was asked and who answered: each once, with their latest verdict. */
export function reviewersOf(v: any): GhReviewer[] {
    const out = new Map<string, GhReviewer>();
    for (const r of nodes(v.latestReviews)) {
        const a = actor(r.author);
        const state = REVIEW[r.state];
        if (!state || state === "pending" || a.login === v.author?.login) continue;
        out.set(a.login, { ...a, state, at: time(r.submittedAt) });
    }
    // A later comment doesn't take back an approval, or a request for changes.
    for (const r of nodes(v.latestOpinionatedReviews)) {
        const a = actor(r.author);
        const state = REVIEW[r.state];
        if (state === "approved" || state === "changes" || state === "dismissed") out.set(a.login, { ...a, state, at: time(r.submittedAt) });
    }
    for (const q of nodes(v.reviewRequests)) {
        const r = q.requestedReviewer;
        if (!r) continue;
        const team = r.__typename === "Team";
        const who = team ? { login: text(r.slug, 100), team: true as const } : actor(r);
        out.set(who.login, { ...out.get(who.login), ...who, asked: true });
    }
    return [...out.values()];
}

export function mergeOf(v: any, about: GhRepo): GhMergeState {
    const s = v.mergeStateStatus;
    const status: GhMergeState["status"] = v.isInMergeQueue ? "queued" : v.isDraft ? "draft" : v.mergeable === "CONFLICTING" || s === "DIRTY" ? "conflicts" : v.mergeable === "UNKNOWN" || s === "UNKNOWN" ? "checking" : s === "BEHIND" ? "behind" : s === "BLOCKED" ? "blocked" : "ready";
    const auto = v.autoMergeRequest;
    const contexts = nodes(v.runs)[0]?.commit?.statusCheckRollup?.contexts;
    const told = new Set(nodes(contexts).map((c) => c.name ?? c.context));
    // Past the first hundred, one that isn't among them may only not have been read.
    const missing = status === "blocked" && !contexts?.pageInfo?.hasNextPage ? ((v.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? []) as string[]).filter((c) => !told.has(c)).map((c) => text(c, 200)) : [];
    return {
        status, ...(missing.length ? { missing } : {}), ...(v.viewerCanMergeAsAdmin && status === "blocked" ? { admin: true as const } : {}), ...(v.isMergeQueueEnabled ? { queue: true as const } : {}), ...(v.viewerCanUpdateBranch ? { canUpdate: true as const } : {}),
        ...(auto ? { auto: { by: actor(auto.enabledBy).login, method: METHOD[auto.mergeMethod] ?? "merge" } } : {}), ...(v.viewerCanEnableAutoMerge && about.autoMerge ? { canAuto: true as const } : {}),
    };
}

const thread = (v: any): GhThread => {
    const first = nodes(v.comments)[0];
    const more = Math.max(0, (v.comments?.totalCount ?? 0) - nodes(v.comments).length);
    return {
        id: v.id, path: text(v.path, 1000), ...(v.line && !v.isOutdated ? { line: v.line, ...(v.startLine && v.startLine !== v.line ? { startLine: v.startLine } : {}) } : {}),
        side: v.diffSide === "LEFT" ? "old" : "new", resolved: v.isResolved === true, outdated: v.isOutdated === true, canResolve: v.isResolved ? v.viewerCanUnresolve === true : v.viewerCanResolve === true,
        comments: nodes(v.comments).filter((c) => c.state !== "PENDING").map(comment), ...(first?.pullRequestReview?.id ? { review: first.pullRequestReview.id } : {}), ...(v.isOutdated && first?.diffHunk ? { hunk: body(first.diffHunk) } : {}), ...(more ? { more } : {}),
    };
};

/** What its stack is found in: only names, as with their checks it takes seconds in a busy repository. */
const OPEN_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){open:pullRequests(states:OPEN,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title state isDraft headRefName baseRefName isCrossRepository}}}}`;
const PULL_QUERY = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){${REPO}
 pullRequest(number:$number){${ROW} id url body createdAt mergedAt closedAt mergedBy{${ACTOR}} headRefOid baseRefOid viewerDidAuthor viewerCanUpdate
  mergeStateStatus isInMergeQueue isMergeQueueEnabled viewerCanEnableAutoMerge viewerCanMergeAsAdmin viewerCanUpdateBranch
  auto:autoMergeRequest{mergeMethod enabledBy{${ACTOR}}} baseRef{refUpdateRule{requiredStatusCheckContexts}}
  assignees(first:20){nodes{${ACTOR}}}
  reviewRequests(first:40){nodes{requestedReviewer{__typename ... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Team{name slug}}}}
  latestReviews(first:60){nodes{state submittedAt author{${ACTOR}}}} latestOpinionatedReviews(first:60){nodes{state submittedAt author{${ACTOR}}}}
  pending:reviews(states:PENDING,first:1){totalCount}
  closingIssuesReferences(first:10){nodes{number title state stateReason repository{nameWithOwner}}}
  runs:commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){totalCount pageInfo{hasNextPage endCursor} nodes{__typename
   ... on CheckRun{databaseId name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber:$number) checkSuite{app{name slug} workflowRun{databaseId workflow{id name}}}}
   ... on StatusContext{context state targetUrl description createdAt isRequired(pullRequestNumber:$number)}}}}}}}
  threads:reviewThreads(last:100){totalCount nodes{id isResolved isOutdated path line startLine diffSide viewerCanResolve viewerCanUnresolve comments(first:100){totalCount nodes{${COMMENT} state diffHunk pullRequestReview{id}}}}}
  timelineItems(last:150,itemTypes:[ISSUE_COMMENT,PULL_REQUEST_REVIEW,PULL_REQUEST_COMMIT,MERGED_EVENT,CLOSED_EVENT,REOPENED_EVENT,READY_FOR_REVIEW_EVENT,CONVERT_TO_DRAFT_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,RENAMED_TITLE_EVENT,AUTO_MERGE_ENABLED_EVENT,AUTO_MERGE_DISABLED_EVENT,REVIEW_REQUESTED_EVENT]){filteredCount nodes{__typename
   ... on IssueComment{${COMMENT}} ... on PullRequestReview{id state body createdAt submittedAt url author{${ACTOR}} comments{totalCount}}
   ... on PullRequestCommit{id commit{oid messageHeadline committedDate author{name user{${ACTOR}}}}}
   ... on MergedEvent{id createdAt actor{${ACTOR}} mergeRefName} ... on ReadyForReviewEvent{id createdAt actor{${ACTOR}}} ... on ConvertToDraftEvent{id createdAt actor{${ACTOR}}}
   ... on HeadRefForcePushedEvent{id createdAt actor{${ACTOR}}} ... on AutoMergeEnabledEvent{id createdAt actor{${ACTOR}}} ... on AutoMergeDisabledEvent{id createdAt actor{${ACTOR}}}
   ... on ReviewRequestedEvent{id createdAt actor{${ACTOR}} requestedReviewer{... on User{login} ... on Bot{login} ... on Team{name}}} ${ISSUE_EVENTS}}}
 }}}`;

type InStack = Omit<GhStackItem, "depth"> & { fork?: true };
const stackItem = (p: any): InStack => ({ number: p.number, title: text(p.title, 400), state: pullState(p), head: text(p.headRefName, 300), base: text(p.baseRefName, 300), ...(p.isCrossRepository ? { fork: true as const } : {}) });
/** A stack with how each one stands: its checks and its reviews. */
async function standing(gh: Github, stack: (GhStackItem & { fork?: true })[]): Promise<GhStackItem[]> {
    if (!stack.length) return [];
    const d = await gh.query(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${stack.map((s) => `p${s.number}:pullRequest(number:${s.number}){reviewDecision commits(last:1){nodes{commit{${COUNTS}}}}}`).join(" ")}}}`);
    return stack.map(({ fork: _, ...s }) => {
        const p = d.repository?.[`p${s.number}`];
        const [dec, checks] = [decision(p?.reviewDecision), counts(nodes(p?.commits)[0]?.commit?.statusCheckRollup)];
        return { ...s, ...(dec ? { decision: dec } : {}), ...(checks ? { checks } : {}) };
    });
}

export async function readPull(gh: Github, number: number): Promise<GhPull> {
    const listed = async () => {
        const open = nodes((await gh.query(OPEN_QUERY)).repository?.open).map(stackItem);
        return { open, stack: open.some((p) => p.number === number) ? await standing(gh, stackOf(open, number)) : undefined };
    };
    const [d, others] = await Promise.all([gh.query(PULL_QUERY, { number }), listed()]);
    const v = d.repository?.pullRequest;
    if (!v) throw ghFail(`No pull request #${number} in ${gh.repo}.`, "not_found");
    const about = repoOf(gh, d.viewer?.login, d.repository);
    v.autoMergeRequest = v.auto;
    // One merged or closed has no place in what's open; one not among the newest hundred is added to them.
    const stack = pullState(v) === "open" || pullState(v) === "draft" ? (others.stack ?? (await standing(gh, stackOf([...others.open, stackItem(v)], number)))) : [];
    const contexts = nodes(v.runs)[0]?.commit?.statusCheckRollup?.contexts;
    const checkRuns = checksOf(nodes(contexts));
    const row = pullRow(v, nodes(v.reviewRequests).some((r) => r.requestedReviewer?.login === about.me));
    // The counts agree with the list under them (runs replaced by later ones aren't counted), when it has them all.
    if (checkRuns.length && (contexts?.totalCount ?? 0) <= nodes(contexts).length) row.checks = { passed: checkRuns.filter((c) => c.status === "passed" || c.status === "skipped").length, failed: checkRuns.filter((c) => c.status === "failed" || c.status === "cancelled").length, pending: checkRuns.filter((c) => c.status === "pending").length };
    const items = nodes(v.timelineItems);
    const threads = nodes(v.threads).map(thread).filter((t) => t.comments.length);
    const earlier = Math.max(0, (v.timelineItems?.filteredCount ?? 0) - items.length) + Math.max(0, (v.threads?.totalCount ?? 0) - nodes(v.threads).length);
    const moreChecks = Math.max(0, (contexts?.totalCount ?? 0) - nodes(contexts).length);
    const ended = time(v.mergedAt ?? v.closedAt);
    return {
        ...row, id: v.id, url: `https://github.com/${gh.repo}/pull/${number}`, body: body(v.body), createdAt: time(v.createdAt), ...(ended ? { endedAt: ended } : {}), ...(v.mergedBy ? { endedBy: actor(v.mergedBy).login } : {}),
        headOid: v.headRefOid, baseOid: v.baseRefOid, mine: v.viewerDidAuthor === true, canEdit: v.viewerCanUpdate === true, merge: mergeOf(v, about), reviewers: reviewersOf(v), assignees: nodes(v.assignees).map(actor),
        checkRuns, ...(moreChecks ? { moreChecks } : {}), threads, events: events(items), ...(earlier ? { earlier } : {}),
        issues: nodes(v.closingIssuesReferences).map((i) => ({ number: i.number, title: text(i.title, 400), state: issueState(i), ...(i.repository?.nameWithOwner && i.repository.nameWithOwner !== d.repository.nameWithOwner ? { repo: i.repository.nameWithOwner } : {}) })),
        stack, ...(v.pending?.totalCount ? { unsubmitted: true as const } : {}), about,
    };
}

/** What's needed to act on a pull request as it was shown: its commit and its base. */
export async function readHead(gh: Github, number: number): Promise<{ title: string; head: string; base: string }> {
    const d = await gh.query(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){title headRefOid baseRefName}}}`, { number });
    const v = d.repository?.pullRequest;
    if (!v) throw ghFail(`No pull request #${number} in ${gh.repo}.`, "not_found");
    return { title: text(v.title, 400), head: v.headRefOid, base: text(v.baseRefName, 300) };
}

export async function readIssue(gh: Github, number: number): Promise<GhIssue> {
    const d = await gh.query(
        `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){${REPO} issue(number:$number){${ISSUE_ROW} id url body viewerDidAuthor viewerCanUpdate
         timelineItems(last:150,itemTypes:[ISSUE_COMMENT,CLOSED_EVENT,REOPENED_EVENT,RENAMED_TITLE_EVENT]){filteredCount nodes{__typename ... on IssueComment{${COMMENT}} ${ISSUE_EVENTS}}}}}}`,
        { number },
    );
    const v = d.repository?.issue;
    if (!v) throw ghFail(`No issue #${number} in ${gh.repo}.`, "not_found");
    const items = nodes(v.timelineItems);
    const earlier = Math.max(0, (v.timelineItems?.filteredCount ?? 0) - items.length);
    return { ...issueRow(v), id: v.id, url: `https://github.com/${gh.repo}/issues/${number}`, body: body(v.body), mine: v.viewerDidAuthor === true, canEdit: v.viewerCanUpdate === true, events: events(items), ...(earlier ? { earlier } : {}), about: repoOf(gh, d.viewer?.login, d.repository) };
}

/** Diff lines of the whole pull request sent to a window at once: past it a file's lines are asked for alone. */
const MAX_FILES = 300;
const STATUS: Record<string, GhFile["status"]> = { added: "added", copied: "added", removed: "deleted" };

export function fileOf(f: any, seen?: string): GhFile {
    const p = typeof f.patch === "string" ? parsePatch(redact(f.patch)) : undefined;
    // No lines: a binary file, a rename alone, or a diff past what GitHub gives.
    const note = p ? undefined : f.status === "renamed" && !f.changes ? "Renamed, nothing else changed." : f.changes ? "Too long to show here." : "No lines to show.";
    return {
        path: text(f.filename, 1000), status: STATUS[f.status] ?? "modified", added: f.additions ?? 0, removed: f.deletions ?? 0, hunks: p?.hunks ?? [], ...(p?.truncated ? { truncated: true } : {}), ...(note ? { note } : {}),
        ...(f.previous_filename ? { from: text(f.previous_filename, 1000) } : {}), ...(seen === "VIEWED" ? { viewed: true as const } : seen === "DISMISSED" ? { changed: true as const } : {}),
    };
}

/** The pull request's files with their changes, and which ones the person has marked as viewed. `count`: how many there were when it was last looked at, to ask for its pages side by side. */
export async function readFiles(gh: Github, number: number, count = 0): Promise<GhFiles> {
    const viewed = async () => {
        const seen = new Map<string, string>();
        let after: string | null = null;
        let head = "";
        let base = "";
        let total = 0;
        let walked = 0;
        do {
            // The last hundred with the first: what's between them is all that's left to ask for.
            const ends = count > 100 && !after;
            const d: any = await gh.query(`query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid baseRefName files(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{path viewerViewedState}}${ends ? " end:files(last:100){nodes{path viewerViewedState}}" : ""}}}}`, { number, after });
            const pr = d.repository?.pullRequest;
            if (!pr) throw ghFail(`No pull request #${number} in ${gh.repo}.`, "not_found");
            head = pr.headRefOid;
            base = text(pr.baseRefName, 300);
            total = pr.files?.totalCount ?? 0;
            for (const f of [...nodes(pr.files), ...nodes(pr.end)]) seen.set(f.path, f.viewerViewedState);
            walked += 100;
            after = pr.files?.pageInfo?.hasNextPage && walked < MAX_FILES && seen.size < total ? pr.files.pageInfo.endCursor : null;
        } while (after);
        return { seen, head, base, total };
    };
    const pages = async (again = true): Promise<{ all: any[]; of?: string }> => {
        const page = async (n: number) => {
            const got = await gh.rest<any[]>("GET", `pulls/${number}/files?per_page=100&page=${n}`);
            if (!Array.isArray(got)) throw ghFail("Couldn't read GitHub's answer. Try again.");
            return got;
        };
        const LAST = MAX_FILES / 100;
        const known = Math.min(LAST, Math.max(1, Math.ceil(count / 100)));
        const got = await Promise.all(Array.from({ length: known }, (_, i) => page(i + 1)));
        // More than there were, or the count wasn't known.
        while (got.length < LAST && got.at(-1)!.length === 100) got.push(await page(got.length + 1));
        const all = got.flat();
        // Each file names the commit it was read at (a deleted one, where it last was): pushed to between two pages, they're of two.
        const oids = new Set(all.filter((f) => f.status !== "removed").flatMap((f) => /[?&]ref=([0-9a-f]{40,64})$/.exec(String(f.contents_url))?.[1] ?? []));
        if (oids.size > 1) {
            if (again) return pages(false);
            throw ghFail("New commits are being pushed. Try again.", "stale");
        }
        return { all, of: [...oids][0] };
    };
    let [v, first] = await Promise.all([viewed(), pages()]);
    let { all: files, of } = first;
    if (!of && files.length) {
        // Only deleted files: none says which commit they're of, so it's asked before and after them.
        const before = (await readHead(gh, number)).head;
        [v, first] = await Promise.all([viewed(), pages()]);
        files = first.all;
        of = (await readHead(gh, number)).head;
        if (of !== before) throw ghFail("New commits are being pushed. Try again.", "stale");
    }
    return { headOid: of ?? v.head, base: v.base, files: files.map((f) => fileOf(f, v.seen.get(f.filename))), more: Math.max(0, v.total - files.length) };
}

/** The lines of a failed job's log that say why: its failed steps' ends, without gh's columns, times and colours (whose escapes gh writes as "^["). */
export function logTail(out: string, max = 160, columns = true): string {
    const lines = out.split("\n").map((l) => {
        const cols = columns ? l.split("\t") : [];
        return (cols.length > 2 ? cols.slice(2).join("\t") : l).replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/(?:\x1b|\^\[)\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
    });
    // What comes after the step's own failure is the runner cleaning up.
    const last = lines.findLastIndex((l) => l.startsWith("##[error]"));
    const kept = (last >= 0 ? lines.slice(0, last + 1) : lines).filter((l) => !/^##\[(group|endgroup|debug)\]/.test(l)).map((l) => l.replace(/^##\[(error|warning|command)\]/, ""));
    while (kept.length && !kept[kept.length - 1]!.trim()) kept.pop();
    return redact(kept.slice(-max).join("\n"));
}
export async function readCheckLog(gh: Github, job: string): Promise<string> {
    if (!/^\d{1,20}$/.test(job)) throw ghFail("That check has no log here.", "invalid");
    const r = await gh.run(["run", "view", "--job", job, "--log-failed", "--repo", `https://github.com/${gh.repo}`]);
    const checkRead = (r: { code: number; out: string; err: string }) => {
        if (!r.code) return;
        if (/log not found|HTTP 410|HTTP 404|expired/i.test(r.err + r.out)) throw ghFail("GitHub no longer has this log.", "not_found");
        throw ghError(r);
    };
    checkRead(r);
    if (r.out.trim()) return logTail(r.out);
    // An older gh (Ubuntu's own, 2.46) finds nothing in the logs GitHub sends now, and says so with a clean exit: the job's whole log has it.
    const whole = await gh.run(["api", `repos/${gh.repo}/actions/jobs/${job}/logs`]);
    // A newer gh won't print a log's colours this way, and it has said what there is: nothing.
    if (whole.code && /escape.sequences/i.test(whole.err)) return "";
    checkRead(whole);
    return logTail(whole.out, undefined, false);
}

export async function readChoices(gh: Github): Promise<GhChoices> {
    const d = await gh.query(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){assignableUsers(first:100){nodes{login}} labels(first:100,orderBy:{field:NAME,direction:ASC}){nodes{name color}}}}`);
    return { repo: gh.repo, people: nodes(d.repository?.assignableUsers).map((u) => text(u.login, 100)), labels: labelsOf(d.repository?.labels) };
}
