// Pull requests: the lists, one read whole, its commits, and everything that changes one (GhPrAction). GraphQL for
// all of it but what only REST has: labels and assignees by name, the milestone, review requests taken back,
// re-running Actions jobs and their logs (docs/pull-requests.md, "Data sources and costs").

import { redact } from "../util/redact";
import { ghError, isGhError, type GhClient } from "./gh";
import { branchStack, type OpenPr } from "./stack";
import { labelsOf, METHOD_WIRE, milestoneOf, prDetailOf, prSummaryOf, REACTION_WIRE } from "./parse";
import {
    ASSIGNEE_CANDIDATES,
    BASED_ON,
    COUNT,
    LABELS_QUERY,
    MILESTONES_QUERY,
    MUTATION,
    OPEN_BRANCHES,
    PR_CHECKS_PAGE,
    PR_COMMITS,
    PR_DETAIL,
    PR_IDS,
    PR_LIST,
    PR_THREADS_PAGE,
    PR_TIMELINE_PAGE,
    REVIEWER_CANDIDATES,
    REVIEWER_CANDIDATES_NO_PR,
    TEAMS,
} from "./queries";
import { scopedQuery } from "./search";
import type { GhNewReview, GhActor, GhCheckLog, GhLabel, GhListOptions, GhMilestone, GhPrAction, GhPrCommit, GhPrDetail, GhPrListPage, GhTarget, GhViewedState } from "./types";

/** Pages read past the first, of timeline items, threads and checks: 500 of each at most, as pr-watch reads. */
const MORE_PAGES = 4;
/** GitHub's search stops at 1,000 results. */
const SEARCH_CAP = 1000;
/** Text GitHub takes in one comment or description. */
const MAX_BODY = 65_536;

const split = (repo: string) => {
    const [owner, name] = repo.split("/");
    return { owner: owner!, name: name! };
};
const notFound = (t: GhTarget, n: number) => `#${n} isn't in ${t.repo}, or you can't see it.`;

/** Outgoing text: what the user (or an agent) wrote, redacted, within GitHub's limit. */
export function outText(s: string, what = "The text"): string {
    if (typeof s !== "string") throw ghError("invalid", `${what} is missing.`);
    if (s.length > MAX_BODY) throw ghError("invalid", `${what} is longer than GitHub takes (65,536 characters).`);
    return redact(s);
}

export async function listPrs(gh: GhClient, t: GhTarget, query: string, o: GhListOptions = {}): Promise<GhPrListPage> {
    const q = scopedQuery(t.repo, "pr", query);
    const limit = Math.max(0, Math.min(100, o.limit ?? 50));
    if (!limit) {
        const d = await gh.graphql(COUNT, { q }, { signal: t.signal });
        return { repo: t.repo, query: q, total: Number(d?.search?.issueCount) || 0, items: [], fetchedAt: Date.now(), ...(gh.rate() ? { rate: gh.rate() } : {}) };
    }
    const want = `repo:${t.repo} is:pr is:open review-requested:@me`;
    const d = await gh.graphql(PR_LIST, { q, first: limit, after: o.after ?? null, want, wantFirst: 100 }, { signal: t.signal });
    const wanted = new Set<number>((d?.want?.nodes ?? []).map((n: any) => n?.number).filter((n: unknown) => Number.isSafeInteger(n)));
    const raw: any[] = (d?.search?.nodes ?? []).filter(Boolean);
    const items = raw.map((n) => prSummaryOf(n, wanted)).filter((x): x is NonNullable<typeof x> => Boolean(x));
    // A stack GitHub doesn't know, among this page's open rows.
    const open: OpenPr[] = raw.filter((n) => n.state === "OPEN" || n.state === "MERGED").map((n) => ({ number: n.number, title: n.title, state: n.state, isDraft: n.isDraft, headRefName: n.headRefName, baseRefName: n.baseRefName, isCrossRepository: n.isCrossRepository }));
    for (const item of items) {
        if (item.stack || (item.state !== "open" && item.state !== "draft")) continue;
        const s = branchStack(item.number, open);
        const at = s?.entries.find((e) => e.number === item.number);
        if (s && at) item.stack = { position: at.position, size: s.entries.length };
    }
    const total = Number(d?.search?.issueCount) || 0;
    const page = d?.search?.pageInfo;
    return {
        repo: t.repo,
        query: q,
        total,
        items,
        ...(page?.hasNextPage && page.endCursor ? { after: String(page.endCursor) } : {}),
        fetchedAt: Date.now(),
        ...(gh.rate() ? { rate: gh.rate() } : {}),
    };
}

/** Open pull requests' branches (and the latest merged ones'), per repository: a branch stack is worked out from them. Kept briefly. */
export class OpenBranches {
    private kept = new Map<string, { at: number; list: Promise<OpenPr[]> }>();
    constructor(private readonly ttlMs = 30_000) {}
    /** `has`: a pull request that's open now; a kept list without it is older than it, and is read again. */
    async get(gh: GhClient, t: GhTarget, has?: number): Promise<OpenPr[]> {
        const key = t.repo.toLowerCase();
        const had = this.kept.get(key);
        if (had && Date.now() - had.at < this.ttlMs) {
            const list = await had.list.catch(() => undefined);
            if (list && (has === undefined || list.some((p) => p.number === has))) return list;
        }
        const list = gh.graphql(OPEN_BRANCHES, split(t.repo), { signal: t.signal }).then((d) => [...(d?.repository?.pullRequests?.nodes ?? []), ...(d?.repository?.merged?.nodes ?? [])].filter(Boolean) as OpenPr[]);
        this.kept.set(key, { at: Date.now(), list });
        list.catch(() => this.kept.delete(key));
        return list;
    }
    forget(repo: string) {
        this.kept.delete(repo.toLowerCase());
    }
}

/** One pull request, whole: one request, more pages past 100 timeline items, threads or checks, and the open branches for a stack. */
export async function readPr(gh: GhClient, t: GhTarget, number: number, branches?: OpenBranches): Promise<GhPrDetail> {
    const vars = { ...split(t.repo), number };
    const opts = { signal: t.signal, notFound: notFound(t, number) };
    // The base's rules are a help (Expected checks, approvals still needed): one this sign-in can't read is left out.
    const d = await gh.graphql(PR_DETAIL, vars, { ...opts, tolerate: (path) => path.includes(".baseRef") });
    const pr = d?.repository?.pullRequest;
    if (!pr) throw ghError("not_found", notFound(t, number));
    const timeline: any[] = [...(pr.timelineItems?.nodes ?? [])];
    const threads: any[] = [...(pr.reviewThreads?.nodes ?? [])];
    const rollup = pr.commits_?.nodes?.[0]?.commit?.statusCheckRollup;
    const contexts: any[] = [...(rollup?.contexts?.nodes ?? [])];
    let tlPage = pr.timelineItems?.pageInfo;
    let thPage = pr.reviewThreads?.pageInfo;
    let ckPage = rollup?.contexts?.pageInfo;
    const pages = [
        (async () => {
            for (let i = 0; i < MORE_PAGES && tlPage?.hasPreviousPage && tlPage.startCursor; i++) {
                const p = (await gh.graphql(PR_TIMELINE_PAGE, { ...vars, before: tlPage.startCursor }, opts))?.repository?.pullRequest?.timelineItems;
                timeline.unshift(...(p?.nodes ?? []));
                tlPage = p?.pageInfo;
            }
        })(),
        (async () => {
            for (let i = 0; i < MORE_PAGES && thPage?.hasNextPage && thPage.endCursor; i++) {
                const p = (await gh.graphql(PR_THREADS_PAGE, { ...vars, after: thPage.endCursor }, opts))?.repository?.pullRequest?.reviewThreads;
                threads.push(...(p?.nodes ?? []));
                thPage = p?.pageInfo;
            }
        })(),
        (async () => {
            for (let i = 0; i < MORE_PAGES && ckPage?.hasNextPage && ckPage.endCursor; i++) {
                const p = (await gh.graphql(PR_CHECKS_PAGE, { ...vars, after: ckPage.endCursor }, opts))?.repository?.pullRequest?.commits_?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
                contexts.push(...(p?.nodes ?? []));
                ckPage = p?.pageInfo;
            }
        })(),
    ];
    await Promise.all(pages);
    const detail = prDetailOf(t.repo, d, {
        timeline: timeline.filter(Boolean),
        threads: threads.filter(Boolean),
        contexts: contexts.filter(Boolean),
        timelineMore: Boolean(tlPage?.hasPreviousPage),
        threadsMore: Boolean(thPage?.hasNextPage),
        checksMore: Boolean(ckPage?.hasNextPage),
    });
    if (!detail.stack && (detail.state === "open" || detail.state === "draft")) {
        const list = await branches?.get(gh, t, number).catch(() => undefined);
        if (list) {
            // This pull request as it is now, whatever the kept list says.
            const me: OpenPr = { number, title: detail.title, state: "OPEN", isDraft: detail.state === "draft", headRefName: detail.head.ref, baseRefName: detail.base.ref, isCrossRepository: detail.head.fork };
            const s = branchStack(number, [me, ...list.filter((p) => p.number !== number)]);
            if (s) detail.stack = s;
        }
    }
    if (gh.rate()) detail.rate = gh.rate();
    return detail;
}

export async function readPrCommits(gh: GhClient, t: GhTarget, number: number): Promise<GhPrCommit[]> {
    const out: GhPrCommit[] = [];
    let after: string | null = null;
    for (let page = 0; page < 3; page++) {
        const d: any = await gh.graphql(PR_COMMITS, { ...split(t.repo), number, after }, { signal: t.signal, notFound: notFound(t, number) });
        const c = d?.repository?.pullRequest?.commits;
        if (!c) throw ghError("not_found", notFound(t, number));
        for (const n of c.nodes ?? []) {
            const x = n?.commit;
            if (!x?.oid) continue;
            out.push({ sha: String(x.oid), subject: String(x.messageHeadline ?? ""), author: String(x.author?.user?.login ?? x.author?.name ?? "ghost"), at: Date.parse(x.committedDate) || 0 });
        }
        if (!c.pageInfo?.hasNextPage) break;
        after = c.pageInfo.endCursor;
    }
    return out;
}

interface PrIds {
    id: string;
    head: string;
    headRef: string;
    headRefId?: string;
    base: string;
    fork: boolean;
    pending?: { id: string; sha?: string };
    /** The repository deletes head branches after a merge by itself. */
    autoDelete: boolean;
}

async function prIds(gh: GhClient, t: GhTarget, number: number): Promise<PrIds> {
    const d = await gh.graphql(PR_IDS, { ...split(t.repo), number }, { signal: t.signal, notFound: notFound(t, number) });
    const pr = d?.repository?.pullRequest;
    if (!pr?.id) throw ghError("not_found", notFound(t, number));
    const pending = pr.pending?.nodes?.[0];
    return {
        id: pr.id,
        head: String(pr.headRefOid),
        headRef: String(pr.headRefName),
        ...(pr.headRef?.id ? { headRefId: pr.headRef.id } : {}),
        base: String(pr.baseRefName),
        fork: pr.isCrossRepository === true,
        autoDelete: d.repository.deleteBranchOnMerge === true,
        ...(pending?.id ? { pending: { id: pending.id, ...(pending.commit?.oid ? { sha: pending.commit.oid } : {}) } } : {}),
    };
}

export function mutate(gh: GhClient, t: GhTarget, name: string, input: Record<string, unknown>, select?: string): Promise<any> {
    const type = `${name[0]!.toUpperCase()}${name.slice(1)}Input`;
    return gh.graphql(MUTATION(name, type, select), { input }, { signal: t.signal });
}

const SIDE = (s?: "old" | "new") => (s === "old" ? "LEFT" : "RIGHT");
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const requireHead = (h: unknown) => {
    if (typeof h !== "string" || !SHA.test(h)) throw ghError("invalid", "The head commit is missing.");
    return h;
};
const stale = () => ghError("stale", "New commits arrived. Review them before merging.");

/** Logins as GitHub takes them: users and bots by login, teams as "org/slug". */
function splitLogins(list: string[] | undefined) {
    const users: string[] = [];
    const teams: string[] = [];
    const bots: string[] = [];
    // GitHub asks bots by login, with "[bot]", apart from people.
    const bot = (l: string) => l.endsWith("[bot]");
    for (const l of list ?? []) {
        if (typeof l !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.\-/[\]]{0,99}$/.test(l)) throw ghError("invalid", `${l} isn't a GitHub login.`);
        (l.includes("/") ? teams : bot(l) ? bots : users).push(l);
    }
    return { users, teams, bots };
}

/**
 * The viewer's pending review, started on `head` when there's none. GitHub places a comment added to a pending review
 * on the pull request's current head, whatever commit the review started on (docs/pull-requests.md, "Open
 * questions"): lines numbered from an older version would land on the wrong ones, so that's refused.
 */
async function pendingReview(gh: GhClient, t: GhTarget, ids: PrIds, head: string): Promise<string> {
    if (ids.head !== head) throw ghError("stale", "New commits arrived. Comment on the latest version.");
    if (ids.pending) return ids.pending.id;
    const r = await mutate(gh, t, "addPullRequestReview", { pullRequestId: ids.id, commitOID: head }, "pullRequestReview { id }");
    const id = r?.addPullRequestReview?.pullRequestReview?.id;
    if (!id) throw ghError("gh", "GitHub didn't start the review.");
    return id;
}

const pendingHolds = () => ghError("conflict", "You have a review in progress. Add this to it, or submit it first.");

/** A line or file comment into review `review`. */
async function addThread(gh: GhClient, t: GhTarget, review: string, head: string, a: { path: string; subject: "line" | "file"; line?: number; side?: "old" | "new"; startLine?: number; startSide?: "old" | "new"; body: string }) {
    if (typeof a.path !== "string" || !a.path) throw ghError("invalid", "The file is missing.");
    const input: Record<string, unknown> = { pullRequestReviewId: review, path: a.path, body: outText(a.body, "The comment") };
    if (a.subject === "file") input.subjectType = "FILE";
    else {
        if (!Number.isSafeInteger(a.line) || a.line! < 1) throw ghError("invalid", "The line is missing.");
        Object.assign(input, { subjectType: "LINE", line: a.line, side: SIDE(a.side) });
        if (a.startLine !== undefined && a.startLine !== a.line) {
            if (!Number.isSafeInteger(a.startLine) || a.startLine < 1) throw ghError("invalid", "That isn't a line.");
            Object.assign(input, { startLine: a.startLine, startSide: SIDE(a.startSide ?? a.side) });
        }
    }
    const r = await mutate(gh, t, "addPullRequestReviewThread", input, "thread { id comments(first: 1) { nodes { id commit { oid } } } }");
    const thread = r?.addPullRequestReviewThread?.thread;
    // GitHub drops a comment on a line outside its diff's hunks without an error: it answers no thread.
    if (!thread?.id) throw ghError("invalid", a.subject === "file" ? "GitHub didn't take a comment on this file." : "GitHub takes comments only on lines in its diff.");
    // GitHub places it on the head it has now: pushed to since it was checked, the lines may not be the ones meant.
    const placed = thread.comments?.nodes?.[0];
    if (placed?.commit?.oid && placed.commit.oid !== head) {
        const gone = await mutate(gh, t, "deletePullRequestReviewComment", { id: placed.id }).then(() => true, () => false);
        throw ghError("stale", gone ? "New commits arrived. Comment on the latest version." : "New commits arrived, and the comment went on the latest version: check where it landed.");
    }
}

/** Labels, assignees and the milestone, by name over REST (pull requests are issues there). */
export async function issueFields(gh: GhClient, t: GhTarget, number: number, a: { kind: "labels" | "assignees"; add?: string[]; remove?: string[] } | { kind: "milestone"; number: number | null }) {
    const path = `repos/${t.repo}/issues/${number}`;
    if (a.kind === "milestone") {
        if (a.number !== null && !(Number.isSafeInteger(a.number) && a.number > 0)) throw ghError("invalid", "That isn't a milestone.");
        await gh.rest("PATCH", path, { body: { milestone: a.number }, signal: t.signal });
        return;
    }
    const names = (l?: string[]) => (l ?? []).map((x) => {
        if (typeof x !== "string" || !x.trim() || x.length > 100) throw ghError("invalid", "That isn't a label or login.");
        return x;
    });
    const add = names(a.add);
    const remove = names(a.remove);
    if (a.kind === "labels") {
        if (add.length) await gh.rest("POST", `${path}/labels`, { body: { labels: add }, signal: t.signal });
        for (const l of remove) {
            try {
                await gh.rest("DELETE", `${path}/labels/${encodeURIComponent(l)}`, { signal: t.signal });
            } catch (e) {
                // Already off.
                if (!(isGhError(e) && e.code === "not_found")) throw e;
            }
        }
        return;
    }
    if (add.length) await gh.rest("POST", `${path}/assignees`, { body: { assignees: add }, signal: t.signal });
    if (remove.length) await gh.rest("DELETE", `${path}/assignees`, { body: { assignees: remove }, signal: t.signal });
}

/** Edits or deletes a comment by its node id: an issue comment (IC_), a review comment (PRRC_) or a review's body (PRR_). */
export async function commentChange(gh: GhClient, t: GhTarget, id: string, body?: string) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{4,100}$/.test(id)) throw ghError("invalid", "That isn't a comment.");
    const kind = id.startsWith("PRRC_") ? "review_comment" : id.startsWith("PRR_") ? "review" : "issue_comment";
    if (body === undefined) {
        if (kind === "review") throw ghError("invalid", "A submitted review can't be deleted.");
        await mutate(gh, t, kind === "review_comment" ? "deletePullRequestReviewComment" : "deleteIssueComment", { id });
        return;
    }
    const text = outText(body, "The comment");
    if (kind === "review") await mutate(gh, t, "updatePullRequestReview", { pullRequestReviewId: id, body: text });
    else if (kind === "review_comment") await mutate(gh, t, "updatePullRequestReviewComment", { pullRequestReviewCommentId: id, body: text });
    else await mutate(gh, t, "updateIssueComment", { id, body: text });
}

export async function react(gh: GhClient, t: GhTarget, subject: string, content: string, on: boolean) {
    const wire = REACTION_WIRE[content as keyof typeof REACTION_WIRE];
    if (!wire) throw ghError("invalid", "That isn't a reaction.");
    if (typeof subject !== "string" || !/^[A-Za-z0-9_-]{4,100}$/.test(subject)) throw ghError("invalid", "That isn't a comment.");
    await mutate(gh, t, on ? "addReaction" : "removeReaction", { subjectId: subject, content: wire });
}

/**
 * What prAction does after merging with Delete branch. Deleted with deleteRef, GitHub closes the pull requests based
 * on the branch rather than moving them (it moves them only when the merge itself deleted it: docs/pull-requests.md,
 * "Open questions"), so they're moved onto the merged one's base first.
 */
/** Whether the branch is gone; false: it's still there (said in the merge's reply). */
async function deleteHead(gh: GhClient, t: GhTarget, ids: PrIds, branches?: OpenBranches, log?: (m: string) => void): Promise<boolean> {
    if (ids.fork || !ids.headRefId) return true;
    try {
        const based = async () => ((await gh.graphql(BASED_ON, { ...split(t.repo), branch: ids.headRef }, { signal: t.signal }))?.repository?.pullRequests?.nodes ?? []).filter((p: any) => p?.id);
        for (const p of await based()) await mutate(gh, t, "updatePullRequest", { pullRequestId: p.id, baseRefName: ids.base });
        // One left on it (past the page, or opened meanwhile) would be closed: the branch stays.
        if ((await based()).length) throw new Error("pull requests are still based on it");
        await mutate(gh, t, "deleteRef", { refId: ids.headRefId });
        branches?.forget(t.repo);
        return true;
    } catch (e) {
        log?.(`Couldn't delete ${ids.headRef} after merging: ${e instanceof Error ? e.message : e}`);
        return false;
    }
}

/** Does `a` to pull request `number`. The caller reads it again after; `branchKept`: a merge's branch couldn't be deleted. */
export async function prAct(gh: GhClient, t: GhTarget, number: number, a: GhPrAction, o: { branches?: OpenBranches; log?: (m: string) => void } = {}): Promise<{ branchKept?: true } | void> {
    if (!a || typeof a !== "object" || typeof (a as { kind?: unknown }).kind !== "string") throw ghError("invalid", "That isn't an action.");
    switch (a.kind) {
        case "comment": {
            const ids = await prIds(gh, t, number);
            await mutate(gh, t, "addComment", { subjectId: ids.id, body: outText(a.body, "The comment") });
            return;
        }
        case "editComment":
            return commentChange(gh, t, a.id, a.body ?? "");
        case "deleteComment":
            return commentChange(gh, t, a.id);
        case "reply": {
            const body = outText(a.body, "The reply");
            if (a.review) {
                const ids = await prIds(gh, t, number);
                const review = await pendingReview(gh, t, ids, ids.head);
                await mutate(gh, t, "addPullRequestReviewThreadReply", { pullRequestReviewThreadId: a.thread, pullRequestReviewId: review, body });
            } else {
                const ids = await prIds(gh, t, number);
                if (ids.pending) throw pendingHolds();
                await mutate(gh, t, "addPullRequestReviewThreadReply", { pullRequestReviewThreadId: a.thread, body });
            }
            return;
        }
        case "resolve":
            await mutate(gh, t, a.resolved ? "resolveReviewThread" : "unresolveReviewThread", { threadId: a.thread });
            return;
        case "draft": {
            const head = requireHead(a.head);
            const ids = await prIds(gh, t, number);
            const review = await pendingReview(gh, t, ids, head);
            await addThread(gh, t, review, head, a);
            return;
        }
        case "lineComment": {
            // A line comment goes out in one request, a review of one: nothing in between can join it (a reply into
            // "the review in progress"), and GitHub places its lines on `head`, the version they were numbered from.
            if (a.subject !== "file") {
                await submitWholeReview(gh, t, number, { event: "comment", head: a.head, comments: [{ path: a.path, line: a.line!, side: a.side, startLine: a.startLine, startSide: a.startSide, body: a.body }] });
                return;
            }
            // GitHub takes no file comment in one request: a review of one, started, filled and submitted.
            const head = requireHead(a.head);
            const ids = await prIds(gh, t, number);
            if (ids.pending) throw pendingHolds();
            const review = await pendingReview(gh, t, ids, head);
            try {
                await addThread(gh, t, review, head, a);
            } catch (e) {
                // The review goes, and with it whatever comment of it landed.
                const gone = await mutate(gh, t, "deletePullRequestReview", { pullRequestReviewId: review }).then(() => true, () => false);
                if (gone && isGhError(e) && e.code === "stale") throw ghError("stale", "New commits arrived. Comment on the latest version.");
                throw e;
            }
            await mutate(gh, t, "submitPullRequestReview", { pullRequestReviewId: review, event: "COMMENT" });
            return;
        }
        case "submitReview": {
            const event = { comment: "COMMENT", approve: "APPROVE", request_changes: "REQUEST_CHANGES" }[a.event];
            if (!event) throw ghError("invalid", "That isn't a review.");
            const body = a.body ? outText(a.body, "The summary") : undefined;
            const ids = await prIds(gh, t, number);
            if (ids.pending) await mutate(gh, t, "submitPullRequestReview", { pullRequestReviewId: ids.pending.id, event, ...(body !== undefined ? { body } : {}) });
            else await mutate(gh, t, "addPullRequestReview", { pullRequestId: ids.id, commitOID: requireHead(a.head), event, ...(body !== undefined ? { body } : {}) });
            return;
        }
        case "discardReview": {
            const ids = await prIds(gh, t, number);
            if (ids.pending) await mutate(gh, t, "deletePullRequestReview", { pullRequestReviewId: ids.pending.id });
            return;
        }
        case "reviewers": {
            const add = splitLogins([...(a.add ?? []), ...(a.rerequest ?? [])]);
            const remove = splitLogins(a.remove);
            const ids = await prIds(gh, t, number);
            if (add.users.length || add.teams.length || add.bots.length) {
                await mutate(gh, t, "requestReviewsByLogin", { pullRequestId: ids.id, union: true, ...(add.users.length ? { userLogins: add.users } : {}), ...(add.bots.length ? { botLogins: add.bots } : {}), ...(add.teams.length ? { teamSlugs: add.teams } : {}) });
            }
            if (remove.users.length || remove.teams.length || remove.bots.length) {
                await gh.rest("DELETE", `repos/${t.repo}/pulls/${number}/requested_reviewers`, { body: { reviewers: [...remove.users, ...remove.bots], team_reviewers: remove.teams.map((x) => x.split("/")[1]) }, signal: t.signal });
            }
            return;
        }
        case "edit": {
            const ids = await prIds(gh, t, number);
            const input: Record<string, unknown> = { pullRequestId: ids.id };
            if (a.title !== undefined) {
                if (!a.title.trim() || a.title.length > 256) throw ghError("invalid", "Enter a title (up to 256 characters).");
                input.title = redact(a.title);
            }
            if (a.body !== undefined) input.body = outText(a.body, "The description");
            if (a.base !== undefined) {
                if (!a.base || a.base.length > 255 || /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(a.base)) throw ghError("invalid", "That isn't a branch.");
                input.baseRefName = a.base;
            }
            await mutate(gh, t, "updatePullRequest", input);
            o.branches?.forget(t.repo);
            return;
        }
        case "draftState": {
            const ids = await prIds(gh, t, number);
            await mutate(gh, t, a.draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview", { pullRequestId: ids.id });
            return;
        }
        case "merge": {
            const head = requireHead(a.head);
            const method = METHOD_WIRE[a.method];
            if (!method) throw ghError("invalid", "That isn't a merge method.");
            const ids = await prIds(gh, t, number);
            if (ids.head !== head) throw stale();
            await mutate(gh, t, "mergePullRequest", {
                pullRequestId: ids.id,
                mergeMethod: method,
                expectedHeadOid: head,
                ...(a.subject !== undefined && a.method !== "rebase" ? { commitHeadline: redact(a.subject) } : {}),
                ...(a.body !== undefined && a.method !== "rebase" ? { commitBody: outText(a.body, "The commit message") } : {}),
            });
            o.branches?.forget(t.repo);
            if (a.deleteBranch && !ids.autoDelete && !(await deleteHead(gh, t, ids, o.branches, o.log))) return { branchKept: true };
            return;
        }
        case "autoMerge": {
            const ids = await prIds(gh, t, number);
            if (!a.on) {
                await mutate(gh, t, "disablePullRequestAutoMerge", { pullRequestId: ids.id });
                return;
            }
            const method = METHOD_WIRE[a.method ?? "merge"];
            if (!method) throw ghError("invalid", "That isn't a merge method.");
            if (a.head !== undefined && ids.head !== requireHead(a.head)) throw stale();
            await mutate(gh, t, "enablePullRequestAutoMerge", {
                pullRequestId: ids.id,
                mergeMethod: method,
                ...(a.head ? { expectedHeadOid: a.head } : {}),
                ...(a.subject !== undefined && a.method !== "rebase" ? { commitHeadline: redact(a.subject) } : {}),
                ...(a.body !== undefined && a.method !== "rebase" ? { commitBody: outText(a.body, "The commit message") } : {}),
                ...(a.includeStack ? { includeStack: true } : {}),
            });
            return;
        }
        case "queue": {
            const ids = await prIds(gh, t, number);
            if (a.on) {
                if (a.head !== undefined && ids.head !== requireHead(a.head)) throw stale();
                await mutate(gh, t, "enqueuePullRequest", { pullRequestId: ids.id, ...(a.head ? { expectedHeadOid: a.head } : {}) });
            } else await mutate(gh, t, "dequeuePullRequest", { id: ids.id });
            return;
        }
        case "updateBranch": {
            const head = requireHead(a.head);
            const ids = await prIds(gh, t, number);
            if (ids.head !== head) throw stale();
            try {
                await mutate(gh, t, "updatePullRequestBranch", { pullRequestId: ids.id, expectedHeadOid: head, updateMethod: a.method === "rebase" ? "REBASE" : "MERGE" });
            } catch (e) {
                if (isGhError(e) && (e.code === "conflict" || /conflict/i.test(e.message))) throw ghError("conflict", `Can't update: conflicts with ${ids.base}.`);
                throw e;
            }
            return;
        }
        case "state": {
            const ids = await prIds(gh, t, number);
            await mutate(gh, t, a.open ? "reopenPullRequest" : "closePullRequest", { pullRequestId: ids.id });
            o.branches?.forget(t.repo);
            return;
        }
        case "labels":
        case "assignees":
            return issueFields(gh, t, number, a);
        case "milestone":
            return issueFields(gh, t, number, a);
        case "rerunCheck": {
            const job = /^run:(\d+)$/.exec(String(a.check))?.[1];
            if (!job) throw ghError("invalid", "Only a GitHub Actions job can be re-run here.");
            await gh.rest("POST", `repos/${t.repo}/actions/jobs/${job}/rerun`, { signal: t.signal });
            return;
        }
        case "rerunFailed": {
            if (!/^\d+$/.test(String(a.run))) throw ghError("invalid", "That isn't a workflow run.");
            await gh.rest("POST", `repos/${t.repo}/actions/runs/${a.run}/rerun-failed-jobs`, { signal: t.signal });
            return;
        }
        case "react":
            return react(gh, t, a.subject, a.content, a.on);
        default:
            throw ghError("invalid", "That isn't an action.");
    }
}

/** A whole review in one request (GitHubApi.submitReview). */
export async function submitWholeReview(gh: GhClient, t: GhTarget, number: number, r: GhNewReview): Promise<void> {
    if (!r || typeof r !== "object") throw ghError("invalid", "That isn't a review.");
    const event = { comment: "COMMENT", approve: "APPROVE", request_changes: "REQUEST_CHANGES" }[r.event];
    if (!event) throw ghError("invalid", "That isn't a review.");
    const head = requireHead(r.head);
    const comments = r.comments ?? [];
    if (!Array.isArray(comments) || comments.length > 100) throw ghError("invalid", "A review takes up to 100 comments.");
    const threads = comments.map((c) => {
        if (!c || typeof c.path !== "string" || !c.path) throw ghError("invalid", "A comment's file is missing.");
        if (!Number.isSafeInteger(c.line) || c.line < 1) throw ghError("invalid", "A comment's line is missing.");
        const thread: Record<string, unknown> = { path: c.path, line: c.line, side: SIDE(c.side), body: outText(c.body, "A comment") };
        if (c.startLine !== undefined && c.startLine !== c.line) {
            if (!Number.isSafeInteger(c.startLine) || c.startLine < 1 || c.startLine > c.line) throw ghError("invalid", "That isn't a range of lines.");
            Object.assign(thread, { startLine: c.startLine, startSide: SIDE(c.startSide ?? c.side) });
        }
        return thread;
    });
    const ids = await prIds(gh, t, number);
    // A review of the user's in progress blocks it whatever the head: that's what they need to deal with first.
    if (ids.pending) throw pendingHolds();
    if (ids.head !== head) throw ghError("stale", "New commits arrived. Review the latest version.");
    await mutate(gh, t, "addPullRequestReview", { pullRequestId: ids.id, commitOID: head, event, ...(r.body ? { body: outText(r.body, "The summary") } : {}), ...(threads.length ? { threads } : {}) });
}

export async function setViewed(gh: GhClient, t: GhTarget, number: number, path: string, viewed: boolean): Promise<GhViewedState> {
    if (typeof path !== "string" || !path || path.length > 4096) throw ghError("invalid", "That isn't a file.");
    const ids = await prIds(gh, t, number);
    await mutate(gh, t, viewed ? "markFileAsViewed" : "unmarkFileAsViewed", { pullRequestId: ids.id, path });
    return viewed ? "viewed" : "unviewed";
}

const ESCAPES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_X][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/** A job's log, its last `tail` lines (2,000 by default), escape codes taken out, redacted. */
export async function readCheckLog(gh: GhClient, t: GhTarget, check: string, tail = 2000): Promise<GhCheckLog> {
    const job = /^run:(\d+)$/.exec(String(check))?.[1];
    if (!job) throw ghError("invalid", "A status has no log.");
    const n = Math.max(1, Math.min(20_000, Math.floor(tail) || 2000));
    let text: string;
    try {
        text = await gh.rest<string>("GET", `repos/${t.repo}/actions/jobs/${job}/logs`, { raw: true, signal: t.signal, accept: "application/vnd.github+json", notFound: "The log has expired." });
    } catch (e) {
        if (isGhError(e) && (e.code === "not_found" || /HTTP 410|gone|expired/i.test(e.message))) throw ghError("not_found", "The log has expired.");
        throw e;
    }
    const lines = text.replace(ESCAPES, "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const cut = Math.max(0, lines.length - n);
    return { check, text: redact(lines.slice(cut).join("\n")), ...(cut ? { cut } : {}) };
}

export async function candidates(gh: GhClient, t: GhTarget, kind: "reviewers" | "assignees", query: string, number?: number): Promise<GhActor[]> {
    const q = typeof query === "string" ? query.trim().slice(0, 100) : "";
    const base = split(t.repo);
    const out: GhActor[] = [];
    const seen = new Set<string>();
    const push = (a: GhActor) => {
        if (seen.has(a.login.toLowerCase())) return;
        seen.add(a.login.toLowerCase());
        out.push(a);
    };
    if (kind === "assignees") {
        const d = await gh.graphql(ASSIGNEE_CANDIDATES, { ...base, q: q || null }, { signal: t.signal });
        for (const u of d?.repository?.assignableUsers?.nodes ?? []) if (u?.login) push({ login: u.login, kind: "user", ...(u.name ? { name: u.name } : {}) });
        return out;
    }
    const d =
        number !== undefined
            ? await gh.graphql(REVIEWER_CANDIDATES, { ...base, number, q: q || null }, { signal: t.signal, tolerate: (p) => p.includes("suggestedReviewerActors") })
            : await gh.graphql(REVIEWER_CANDIDATES_NO_PR, { ...base, q: q || null }, { signal: t.signal });
    // The author can't review their own pull request (GitHub ignores asking them).
    const author = String(d?.repository?.pullRequest?.author?.login ?? "").toLowerCase();
    if (author) seen.add(author);
    for (const s of d?.repository?.pullRequest?.suggestedReviewerActors?.nodes ?? []) {
        const r = s?.reviewer;
        if (r?.login) push({ login: r.login, kind: r.__typename === "Bot" ? "bot" : "user", ...(r.name ? { name: r.name } : {}), suggested: true });
    }
    for (const u of d?.repository?.assignableUsers?.nodes ?? []) if (u?.login) push({ login: u.login, kind: "user", ...(u.name ? { name: u.name } : {}) });
    // Teams, when the owner is an organization whose teams this sign-in can read; else people only.
    try {
        const teams = await gh.graphql(TEAMS, { org: base.owner, q: q || null }, { signal: t.signal });
        for (const x of teams?.organization?.teams?.nodes ?? []) if (x?.slug) push({ login: `${base.owner}/${x.slug}`, kind: "team", ...(x.name ? { name: x.name } : {}) });
    } catch (e) {
        if (isGhError(e) && !["not_found", "no_access", "invalid", "gh"].includes(e.code)) throw e;
    }
    return out;
}

export async function repoLabels(gh: GhClient, t: GhTarget, query?: string): Promise<GhLabel[]> {
    const d = await gh.graphql(LABELS_QUERY, { ...split(t.repo), q: query?.trim().slice(0, 100) || null }, { signal: t.signal });
    return labelsOf(d?.repository?.labels);
}

export async function repoMilestones(gh: GhClient, t: GhTarget): Promise<GhMilestone[]> {
    const d = await gh.graphql(MILESTONES_QUERY, split(t.repo), { signal: t.signal });
    return (d?.repository?.milestones?.nodes ?? []).map(milestoneOf).filter((m: GhMilestone | undefined): m is GhMilestone => Boolean(m));
}
