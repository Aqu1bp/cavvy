// GitHub's GraphQL answers (src/github/queries.ts) as the shapes the window and the tools share (src/github/types.ts).
// Pure functions over parsed JSON: tested on recorded, scrubbed answers (test/fixtures/github).

import type {
    GhActor,
    GhCheck,
    GhChecks,
    GhComment,
    GhDiffSide,
    GhIssueDetail,
    GhIssueReason,
    GhIssueSummary,
    GhLabel,
    GhMergeBlocker,
    GhMergeMethod,
    GhMergeState,
    GhMilestone,
    GhPermission,
    GhPrDetail,
    GhPrState,
    GhPrSummary,
    GhReaction,
    GhReactionContent,
    GhReviewDecision,
    GhReviewer,
    GhRollup,
    GhStack,
    GhThread,
    GhTimelineItem,
} from "./types";
import { rateOf } from "./gh";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const time = (v: unknown): number => {
    const t = Date.parse(str(v));
    return Number.isFinite(t) ? t : 0;
};
const optTime = (v: unknown): number | undefined => {
    const t = time(v);
    return t || undefined;
};
const nodes = (v: any): any[] => (Array.isArray(v?.nodes) ? v.nodes.filter(Boolean) : []);
const login = (v: any): string => str(v?.login) || "ghost";

export function labelsOf(v: any): GhLabel[] {
    return nodes(v).map((l) => ({ name: str(l.name), color: str(l.color) || "ededed", ...(str(l.description) ? { description: str(l.description) } : {}) }));
}

export function milestoneOf(v: any): GhMilestone | undefined {
    if (!v || !Number.isSafeInteger(v.number)) return undefined;
    return { number: v.number, title: str(v.title), ...(optTime(v.dueOn) ? { dueOn: optTime(v.dueOn) } : {}), state: str(v.state).toUpperCase() === "CLOSED" ? "closed" : "open" };
}

const REACTIONS: Record<string, GhReactionContent> = {
    THUMBS_UP: "thumbs_up",
    THUMBS_DOWN: "thumbs_down",
    LAUGH: "laugh",
    HOORAY: "hooray",
    CONFUSED: "confused",
    HEART: "heart",
    ROCKET: "rocket",
    EYES: "eyes",
};
export const REACTION_WIRE: Record<GhReactionContent, string> = Object.fromEntries(Object.entries(REACTIONS).map(([k, v]) => [v, k])) as Record<GhReactionContent, string>;

export function reactionsOf(v: unknown): GhReaction[] {
    if (!Array.isArray(v)) return [];
    return v
        .map((g) => ({ content: REACTIONS[str(g?.content)], count: num(g?.reactors?.totalCount), viewer: g?.viewerHasReacted === true }))
        .filter((r): r is GhReaction => Boolean(r.content) && (r.count > 0 || r.viewer));
}

export function actorOf(v: any): GhActor | undefined {
    if (!v) return undefined;
    const t = str(v.__typename);
    if (t === "Team") return { login: `${str(v.organization?.login)}/${str(v.slug)}`, kind: "team", ...(str(v.name) ? { name: str(v.name) } : {}) };
    if (!str(v.login)) return undefined;
    return { login: str(v.login), kind: t === "Bot" ? "bot" : t === "Mannequin" ? "mannequin" : "user", ...(str(v.name) ? { name: str(v.name) } : {}) };
}

export function permissionOf(v: unknown): GhPermission {
    const p = str(v).toLowerCase();
    return p === "admin" || p === "maintain" || p === "write" || p === "triage" || p === "read" ? p : "none";
}
export const canWrite = (p: GhPermission) => p === "admin" || p === "maintain" || p === "write";

export function commentOf(c: any): GhComment {
    return {
        id: str(c.id),
        author: login(c.author),
        body: str(c.body),
        at: time(c.createdAt),
        ...(str(c.url) ? { url: str(c.url) } : {}),
        ...(c.lastEditedAt ? { edited: true } : {}),
        canEdit: c.viewerCanUpdate === true,
        canDelete: c.viewerCanDelete === true,
        reactions: reactionsOf(c.reactionGroups),
    };
}

/** Why the viewer can't change it (viewerCannotUpdateReasons), each as the line the window shows; GitHub's others are left out. */
const CANNOT_UPDATE: Record<string, string> = {
    ARCHIVED: "This repository is archived.",
    INSUFFICIENT_ACCESS: "Only its author or people with write access can change this.",
    LOCKED: "This conversation is locked.",
    LOGIN_REQUIRED: "Sign in to GitHub to change this.",
    MAINTENANCE: "GitHub is under maintenance. Try again later.",
    VERIFIED_EMAIL_REQUIRED: "Your GitHub account needs a verified email first.",
    DENIED: "GitHub doesn't let you change this.",
};
export function cannotUpdateOf(v: unknown): { cannotUpdate?: string[] } {
    const lines = Array.isArray(v) ? [...new Set(v.map((r) => CANNOT_UPDATE[str(r).toUpperCase()]).filter((x): x is string => Boolean(x)))] : [];
    return lines.length ? { cannotUpdate: lines } : {};
}

export function prStateOf(v: any): GhPrState {
    const s = str(v?.state).toUpperCase();
    return s === "MERGED" ? "merged" : s === "CLOSED" ? "closed" : v?.isDraft ? "draft" : "open";
}

export function rollupOf(v: unknown): GhRollup {
    const s = str(v).toUpperCase();
    return s === "SUCCESS" ? "passing" : s === "FAILURE" || s === "ERROR" ? "failing" : s === "PENDING" || s === "EXPECTED" ? "pending" : "none";
}

export function reviewDecisionOf(v: unknown): GhReviewDecision | undefined {
    const s = str(v).toUpperCase();
    return s === "APPROVED" ? "approved" : s === "CHANGES_REQUESTED" ? "changes_requested" : s === "REVIEW_REQUIRED" ? "review_required" : undefined;
}

// ---------------------------------------------------------------------------
// Lists

export function prSummaryOf(n: any, wanted: Set<number>): GhPrSummary | undefined {
    if (!n || !Number.isSafeInteger(n.number)) return undefined;
    const review = reviewDecisionOf(n.reviewDecision);
    const entry = n.stackEntry;
    return {
        number: n.number,
        title: str(n.title),
        url: str(n.url),
        state: prStateOf(n),
        author: login(n.author),
        head: str(n.headRefName),
        base: str(n.baseRefName),
        fork: n.isCrossRepository === true,
        createdAt: time(n.createdAt),
        updatedAt: time(n.updatedAt),
        additions: num(n.additions),
        deletions: num(n.deletions),
        changedFiles: num(n.changedFiles),
        comments: num(n.totalCommentsCount),
        labels: labelsOf(n.labels),
        ...(review ? { review } : {}),
        checks: rollupOf(nodes(n.commits)[0]?.commit?.statusCheckRollup?.state),
        ...(wanted.has(n.number) ? { reviewRequested: true } : {}),
        ...(n.autoMergeRequest ? { autoMerge: true } : {}),
        ...(n.isInMergeQueue ? { inMergeQueue: true } : {}),
        ...(entry && Number.isSafeInteger(entry.position) && Number.isSafeInteger(entry.stack?.size) && entry.stack.size > 1 ? { stack: { position: entry.position, size: entry.stack.size } } : {}),
    };
}

export function issueReasonOf(v: unknown): GhIssueReason | undefined {
    const s = str(v).toUpperCase();
    return s === "COMPLETED" ? "completed" : s === "NOT_PLANNED" ? "not_planned" : s === "DUPLICATE" ? "duplicate" : undefined;
}

export function issueSummaryOf(n: any): GhIssueSummary | undefined {
    if (!n || !Number.isSafeInteger(n.number)) return undefined;
    const closed = str(n.state).toUpperCase() === "CLOSED";
    const reason = closed ? issueReasonOf(n.stateReason) : undefined;
    return {
        number: n.number,
        title: str(n.title),
        url: str(n.url),
        state: closed ? "closed" : "open",
        ...(reason ? { reason } : {}),
        author: login(n.author),
        labels: labelsOf(n.labels),
        assignees: nodes(n.assignees).map((a) => str(a.login)).filter(Boolean),
        comments: num(n.comments?.totalCount),
        createdAt: time(n.createdAt),
        updatedAt: time(n.updatedAt),
        linkedPrs: num(n.closedByPullRequestsReferences?.totalCount),
    };
}

// ---------------------------------------------------------------------------
// Checks: the latest run of each, as src/agent/pr-watch.ts keeps them

interface Run {
    check: GhCheck;
    group?: string;
    suite?: string;
    suiteOrder: number;
    order: number;
    open: boolean;
}

const FAILED = new Set<GhCheck["status"]>(["failure", "cancelled", "timed-out", "action-required"]);
export const checkFailed = (c: GhCheck) => FAILED.has(c.status);

function checkOf(n: any, canRerun: boolean): Run | undefined {
    if (n?.__typename === "CheckRun") {
        const conclusion = str(n.conclusion).toUpperCase();
        const status: GhCheck["status"] =
            str(n.status).toUpperCase() !== "COMPLETED"
                ? "pending"
                : conclusion === "SUCCESS"
                  ? "success"
                  : conclusion === "FAILURE" || conclusion === "STARTUP_FAILURE"
                    ? "failure"
                    : conclusion === "CANCELLED"
                      ? "cancelled"
                      : conclusion === "TIMED_OUT"
                        ? "timed-out"
                        : conclusion === "ACTION_REQUIRED"
                          ? "action-required"
                          : conclusion === "SKIPPED"
                            ? "skipped"
                            : "neutral";
        const s = n.checkSuite;
        const run = s?.workflowRun;
        const workflow = run?.workflow?.databaseId;
        const app = str(s?.app?.slug);
        const group = workflow != null ? `workflow:${workflow}:${str(run?.event)}` : app ? `app:${app}` : undefined;
        const actions = run?.databaseId != null;
        const check: GhCheck = {
            id: `run:${num(n.databaseId)}`,
            name: str(n.name) || "check",
            status,
            required: n.isRequired === true,
            ...(str(n.detailsUrl) ? { url: str(n.detailsUrl) } : {}),
            ...(str(run?.workflow?.name) ? { workflow: str(run.workflow.name) } : {}),
            ...(str(s?.app?.name) ? { app: str(s.app.name) } : {}),
            ...(optTime(n.startedAt) ? { startedAt: optTime(n.startedAt) } : {}),
            ...(optTime(n.completedAt) ? { completedAt: optTime(n.completedAt) } : {}),
            ...(actions ? { hasLog: true, runId: String(run.databaseId) } : {}),
            ...(actions && canRerun && (FAILED.has(status) || status === "cancelled") ? { canRerun: true } : {}),
        };
        return {
            check,
            group,
            suite: workflow != null && s?.databaseId != null ? String(s.databaseId) : group,
            suiteOrder: workflow != null ? num(s?.databaseId) : 0,
            order: num(n.databaseId),
            open: workflow != null && Boolean(str(s?.status)) && str(s.status).toUpperCase() !== "COMPLETED",
        };
    }
    if (n?.__typename === "StatusContext") {
        const state = str(n.state).toUpperCase();
        const status: GhCheck["status"] = state === "SUCCESS" ? "success" : state === "FAILURE" || state === "ERROR" ? "failure" : "pending";
        const check: GhCheck = {
            id: `status:${str(n.context)}`,
            name: str(n.context) || "status",
            status,
            required: n.isRequired === true,
            ...(str(n.targetUrl) ? { url: str(n.targetUrl) } : {}),
            ...(optTime(n.createdAt) ? { startedAt: optTime(n.createdAt) } : {}),
        };
        return { check, suiteOrder: 0, order: 0, open: false };
    }
    return undefined;
}

/** The checks and approvals the base branch requires, from its protection, the viewer's rule and its rulesets. */
export function baseRulesOf(ref: any): { checks: string[]; approvals: number } {
    const checks = new Set<string>();
    let approvals = 0;
    for (const rule of [ref?.branchProtectionRule, ref?.refUpdateRule]) {
        for (const c of Array.isArray(rule?.requiredStatusCheckContexts) ? rule.requiredStatusCheckContexts : []) if (str(c)) checks.add(str(c));
        approvals = Math.max(approvals, num(rule?.requiredApprovingReviewCount));
    }
    for (const r of nodes(ref?.rules)) {
        for (const c of Array.isArray(r.parameters?.requiredStatusChecks) ? r.parameters.requiredStatusChecks : []) if (str(c?.context)) checks.add(str(c.context));
        approvals = Math.max(approvals, num(r.parameters?.requiredApprovingReviewCount));
    }
    return { checks: [...checks], approvals };
}

/** `required`: the checks the base branch requires; those that haven't reported are listed as expected. */
export function checksOf(rollup: any, contexts: any[], o: { canRerun: boolean; more?: boolean; required?: string[] }): GhChecks {
    const runs = contexts.map((n) => checkOf(n, o.canRerun)).filter((r): r is Run => Boolean(r));
    const newest = new Map<string, Run>();
    for (const r of runs) {
        if (!r.group) continue;
        const had = newest.get(r.group);
        if (!had || r.suiteOrder > had.suiteOrder) newest.set(r.group, r);
    }
    const kept = new Map<string, Run>();
    const out: GhCheck[] = [];
    for (const r of runs) {
        if (!r.group) {
            out.push(r.check);
            continue;
        }
        if (newest.get(r.group)!.suite !== r.suite) continue;
        const key = `${r.group}\0${r.check.name}`;
        const had = kept.get(key);
        if (!had || r.order > had.order) kept.set(key, r);
    }
    const current = [...kept.values()];
    const requiring = new Set(runs.filter((r) => r.check.required && r.group).map((r) => r.group));
    const requiredOpen = current.some((r) => r.open && requiring.has(r.group));
    const items = [...out, ...current.map((r) => r.check)];
    // Whether a reported check is required is GitHub's to say (isRequired: it knows which app a rule names).
    for (const name of o.required ?? []) if (!items.some((c) => c.name === name)) items.push({ id: `expected:${name}`, name, status: "pending", required: true, expected: true });
    const rank = (c: GhCheck) => (checkFailed(c) ? 0 : c.status === "pending" ? 1 : 2);
    items.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    let rollupState = rollupOf(rollup?.state);
    if (rollupState === "none" && items.length) rollupState = items.some(checkFailed) ? "failing" : items.some((c) => c.status === "pending") ? "pending" : "passing";
    // GitHub's "passing" doesn't count a required check that hasn't reported.
    if (rollupState === "passing" && items.some((c) => c.expected)) rollupState = "pending";
    return { rollup: rollupState, items, ...(o.more ? { more: true } : {}), ...(requiredOpen ? { requiredOpen: true } : {}) };
}

// ---------------------------------------------------------------------------
// The merge box

const METHOD: Record<string, GhMergeMethod> = { MERGE: "merge", SQUASH: "squash", REBASE: "rebase" };
export const METHOD_WIRE: Record<GhMergeMethod, string> = { merge: "MERGE", squash: "SQUASH", rebase: "REBASE" };

/** `approvals`: how many approving reviews the base branch requires (0: unknown or none). */
export function mergeStateOf(repo: any, pr: any, checks: GhChecks, permission: GhPermission, approvals = 0): GhMergeState {
    const methods: GhMergeMethod[] = [];
    if (repo.mergeCommitAllowed) methods.push("merge");
    if (repo.squashMergeAllowed) methods.push("squash");
    if (repo.rebaseMergeAllowed) methods.push("rebase");
    const def = METHOD[str(repo.viewerDefaultMergeMethod)];
    const status = (str(pr.mergeStateStatus).toLowerCase() || "unknown") as GhMergeState["status"];
    const mergeable = (str(pr.mergeable).toLowerCase() || "unknown") as GhMergeState["mergeable"];
    const message: GhMergeState["message"] = {};
    if (methods.includes("merge")) message.merge = { subject: str(pr.mergeHeadline), body: str(pr.mergeBody) };
    if (methods.includes("squash")) message.squash = { subject: str(pr.squashHeadline), body: str(pr.squashBody) };
    const blockers: GhMergeBlocker[] = [];
    const open = str(pr.state).toUpperCase() === "OPEN";
    if (open) {
        const review = reviewDecisionOf(pr.reviewDecision);
        const required = checks.items.filter((c) => c.required);
        if (pr.isDraft) blockers.push("draft");
        if (mergeable === "conflicting" || status === "dirty") blockers.push("conflicts");
        if (status === "behind") blockers.push("behind");
        if (review === "changes_requested") blockers.push("changes_requested");
        else if (review === "review_required") blockers.push("review_required");
        if (required.some(checkFailed)) blockers.push("checks_failing");
        else if (required.some((c) => c.status === "pending") || checks.requiredOpen || (status === "blocked" && checks.rollup === "pending")) blockers.push("checks_pending");
        if (!canWrite(permission)) blockers.push("no_permission");
        if (mergeable === "unknown" || status === "unknown") blockers.push("checking");
        if (status === "blocked" && !blockers.some((b) => b !== "no_permission")) blockers.push("blocked");
    }
    const auto = pr.autoMergeRequest;
    const entry = pr.mergeQueueEntry;
    return {
        status,
        mergeable,
        methods,
        ...(def && methods.includes(def) ? { defaultMethod: def } : {}),
        message,
        blockers,
        autoMergeAllowed: repo.autoMergeAllowed === true,
        ...(auto ? { autoMerge: { method: METHOD[str(auto.mergeMethod)] ?? "merge", by: login(auto.enabledBy), ...(optTime(auto.enabledAt) ? { at: optTime(auto.enabledAt) } : {}) } } : {}),
        ...(pr.isMergeQueueEnabled || pr.isInMergeQueue || entry
            ? { queue: { ...(Number.isSafeInteger(entry?.position) ? { position: entry.position } : {}), ...(str(entry?.state) ? { state: str(entry.state).toLowerCase() } : {}) } }
            : {}),
        deleteBranchOnMerge: repo.deleteBranchOnMerge === true,
        updateBranchAllowed: repo.allowUpdateBranch === true,
        ...(blockers.includes("review_required") && approvals > 0 ? { reviewsNeeded: Math.max(1, approvals - nodes(pr.latestOpinionatedReviews).filter((r) => str(r.state) === "APPROVED").length) } : {}),
    };
}

// ---------------------------------------------------------------------------
// Reviewers, timeline, threads

const REVIEW_STATE: Record<string, Exclude<GhReviewer["state"], undefined>> = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented", DISMISSED: "dismissed" };

export function reviewersOf(pr: any): GhReviewer[] {
    const by = new Map<string, GhReviewer>();
    const key = (s: string) => s.toLowerCase();
    // Commented first, then opinionated reviews over them: "the latest that counts".
    for (const list of [nodes(pr.latestReviews), nodes(pr.latestOpinionatedReviews)]) {
        for (const r of list) {
            const state = REVIEW_STATE[str(r.state)];
            const who = str(r.author?.login);
            if (!state || !who) continue;
            const had = by.get(key(who));
            by.set(key(who), { actor: { login: who, kind: str(r.author?.__typename) === "Bot" ? "bot" : "user" }, requested: had?.requested ?? false, state, ...(optTime(r.submittedAt) ? { at: optTime(r.submittedAt) } : {}) });
        }
    }
    for (const r of nodes(pr.reviewRequests)) {
        const actor = actorOf(r.requestedReviewer);
        if (!actor) continue;
        const had = by.get(key(actor.login));
        by.set(key(actor.login), { ...(had ?? { actor }), requested: true, ...(r.asCodeOwner ? { codeOwner: true } : {}) });
    }
    return [...by.values()];
}

function eventDetailActor(v: any): string | undefined {
    const a = actorOf(v);
    return a?.login;
}

/** Timeline items as GitHub gave them (oldest first), as the window shows them. `threadsByReview`: a review's threads. */
export function timelineOf(items: any[], repo: string, threadsByReview: Map<string, string[]>): GhTimelineItem[] {
    const out: GhTimelineItem[] = [];
    const event = (n: any, e: Extract<GhTimelineItem, { kind: "event" }>["event"], detail?: string) =>
        out.push({ kind: "event", event: e, actor: login(n.actor), at: time(n.createdAt), ...(detail ? { detail } : {}) });
    for (const n of items) {
        switch (str(n?.__typename)) {
            case "IssueComment":
                out.push({ kind: "comment", ...commentOf(n) });
                break;
            case "PullRequestReview": {
                const state = REVIEW_STATE[str(n.state)];
                if (!state) break; // a pending review is only the viewer's draft
                out.push({ kind: "review", id: str(n.id), author: login(n.author), state, body: str(n.body), at: time(n.submittedAt || n.createdAt), ...(str(n.url) ? { url: str(n.url) } : {}), threads: threadsByReview.get(str(n.id)) ?? [], canEdit: n.viewerCanUpdate === true });
                break;
            }
            case "PullRequestCommit": {
                const c = n.commit;
                const commit = { sha: str(c?.oid), subject: str(c?.messageHeadline), author: str(c?.author?.user?.login) || str(c?.author?.name) || "ghost", at: time(c?.committedDate) };
                const last = out[out.length - 1];
                if (last?.kind === "commits") last.commits.push(commit);
                else out.push({ kind: "commits", commits: [commit] });
                break;
            }
            case "HeadRefForcePushedEvent":
                out.push({ kind: "force_push", actor: login(n.actor), at: time(n.createdAt), ...(str(n.beforeCommit?.oid) ? { before: str(n.beforeCommit.oid) } : {}), ...(str(n.afterCommit?.oid) ? { after: str(n.afterCommit.oid) } : {}) });
                break;
            case "MergedEvent":
                event(n, "merged", str(n.mergeRefName) || undefined);
                break;
            case "ClosedEvent":
                event(n, "closed");
                break;
            case "ReopenedEvent":
                event(n, "reopened");
                break;
            case "ReadyForReviewEvent":
                event(n, "ready");
                break;
            case "ConvertToDraftEvent":
                event(n, "draft");
                break;
            case "ReviewRequestedEvent":
                event(n, "review_requested", eventDetailActor(n.requestedReviewer));
                break;
            case "ReviewRequestRemovedEvent":
                event(n, "review_request_removed", eventDetailActor(n.requestedReviewer));
                break;
            case "BaseRefChangedEvent":
                event(n, "base_changed", str(n.currentRefName) || undefined);
                break;
            case "HeadRefDeletedEvent":
                event(n, "head_deleted", str(n.headRefName) || undefined);
                break;
            case "LabeledEvent":
                event(n, "labeled", str(n.label?.name) || undefined);
                break;
            case "UnlabeledEvent":
                event(n, "unlabeled", str(n.label?.name) || undefined);
                break;
            case "AssignedEvent":
                event(n, "assigned", str(n.assignee?.login) || undefined);
                break;
            case "UnassignedEvent":
                event(n, "unassigned", str(n.assignee?.login) || undefined);
                break;
            case "CrossReferencedEvent":
            case "ConnectedEvent": {
                const s = n.source ?? n.subject;
                if (!Number.isSafeInteger(s?.number)) break;
                const other = str(s.repository?.nameWithOwner);
                event(n, "referenced", other && other.toLowerCase() !== repo.toLowerCase() ? `${other}#${s.number}` : `#${s.number}`);
                break;
            }
            case "AutoMergeEnabledEvent":
                event(n, "auto_merge_enabled");
                break;
            case "AutoMergeDisabledEvent":
                event(n, "auto_merge_disabled");
                break;
            case "RenamedTitleEvent":
                event(n, "renamed", str(n.currentTitle) || undefined);
                break;
            case "MilestonedEvent":
                event(n, "milestoned", str(n.milestoneTitle) || undefined);
                break;
            case "DemilestonedEvent":
                event(n, "demilestoned", str(n.milestoneTitle) || undefined);
                break;
            case "LockedEvent":
                event(n, "locked");
                break;
            case "UnlockedEvent":
                event(n, "unlocked");
                break;
        }
    }
    return out;
}

const sideOf = (v: unknown): GhDiffSide => (str(v).toUpperCase() === "LEFT" ? "old" : "new");

export function threadOf(t: any): GhThread {
    const comments = nodes(t.comments);
    const first = comments[0];
    const outdated = t.isOutdated === true;
    const line = Number.isSafeInteger(t.line) ? t.line : undefined;
    const startLine = Number.isSafeInteger(t.startLine) && t.startLine !== line ? t.startLine : undefined;
    const originalLine = Number.isSafeInteger(t.originalLine) ? t.originalLine : undefined;
    const originalStartLine = Number.isSafeInteger(t.originalStartLine) && t.originalStartLine !== originalLine ? t.originalStartLine : undefined;
    const total = num(t.comments?.totalCount);
    return {
        id: str(t.id),
        path: str(t.path),
        subject: str(t.subjectType).toUpperCase() === "FILE" ? "file" : "line",
        ...(line !== undefined && !outdated ? { line } : {}),
        ...(startLine !== undefined && !outdated ? { startLine, startSide: sideOf(t.startDiffSide ?? t.diffSide) } : {}),
        side: sideOf(t.diffSide),
        ...(originalLine !== undefined ? { originalLine } : {}),
        ...(originalStartLine !== undefined ? { originalStartLine } : {}),
        diffHunk: str(first?.diffHunk),
        resolved: t.isResolved === true,
        ...(t.resolvedBy?.login ? { resolvedBy: str(t.resolvedBy.login) } : {}),
        outdated,
        canResolve: t.viewerCanResolve === true,
        canUnresolve: t.viewerCanUnresolve === true,
        canReply: t.viewerCanReply === true,
        comments: comments.map((c) => ({ ...commentOf(c), ...(str(c.state).toUpperCase() === "PENDING" ? { pending: true } : {}) })),
        ...(total > comments.length ? { more: total - comments.length } : {}),
    };
}

export function githubStackOf(s: any): GhStack | undefined {
    const entries = nodes(s?.entries)
        .filter((e) => Number.isSafeInteger(e.pullRequest?.number))
        .map((e) => ({ number: e.pullRequest.number, title: str(e.pullRequest.title), state: prStateOf(e.pullRequest), head: str(e.pullRequest.headRefName), base: str(e.pullRequest.baseRefName), position: num(e.position) }))
        .sort((a, b) => a.position - b.position);
    if (entries.length < 2) return undefined;
    return { source: "github", base: str(s.baseRefName) || entries[0]!.base, entries };
}

/**
 * A pull request's detail from PR_DETAIL's answer, its extra pages already merged in (`timeline` oldest first,
 * `threads`, `contexts`). `more`: what wasn't read.
 */
export function prDetailOf(
    repoName: string,
    data: any,
    extra: { timeline: any[]; threads: any[]; contexts: any[]; timelineMore?: boolean; threadsMore?: boolean; checksMore?: boolean },
): GhPrDetail {
    const repo = data.repository;
    const pr = repo.pullRequest;
    const permission = permissionOf(repo.viewerPermission);
    const archived = repo.isArchived === true;
    const threads = extra.threads.map(threadOf);
    const byReview = new Map<string, string[]>();
    for (const t of extra.threads) {
        const review = str(nodes(t.comments)[0]?.pullRequestReview?.id);
        if (!review) continue;
        byReview.set(review, [...(byReview.get(review) ?? []), str(t.id)]);
    }
    const head = nodes(pr.commits_)[0]?.commit;
    const rules = baseRulesOf(pr.baseRef);
    const checks = checksOf(head?.statusCheckRollup, extra.contexts, { canRerun: canWrite(permission) && !archived, more: extra.checksMore, ...(str(pr.state).toUpperCase() === "OPEN" ? { required: rules.checks } : {}) });
    const pending = nodes(pr.pending)[0];
    const latest = pr.viewerLatestReview;
    const review = reviewDecisionOf(pr.reviewDecision);
    const locked = pr.locked === true;
    const viewerLogin = str(data.viewer?.login);
    const headRepo = str(pr.headRepository?.nameWithOwner);
    const fork = pr.isCrossRepository === true;
    const stack = githubStackOf(pr.stack);
    return {
        id: str(pr.id),
        repo: repoName,
        number: pr.number,
        url: str(pr.url),
        title: str(pr.title),
        body: str(pr.body),
        state: prStateOf(pr),
        author: login(pr.author),
        createdAt: time(pr.createdAt),
        updatedAt: time(pr.updatedAt),
        ...(optTime(pr.mergedAt) ? { mergedAt: optTime(pr.mergedAt) } : {}),
        ...(pr.mergedBy ? { mergedBy: login(pr.mergedBy) } : {}),
        ...(optTime(pr.closedAt) ? { closedAt: optTime(pr.closedAt) } : {}),
        head: {
            ref: str(pr.headRefName),
            sha: str(pr.headRefOid),
            ...(headRepo ? { repo: headRepo } : {}),
            fork,
            ...(!pr.headRef ? { deleted: true } : {}),
            ...(fork ? { maintainerCanModify: pr.maintainerCanModify === true } : {}),
        },
        base: { ref: str(pr.baseRefName), sha: str(pr.baseRefOid) },
        additions: num(pr.additions),
        deletions: num(pr.deletions),
        changedFiles: num(pr.changedFiles),
        commits: num(pr.commits?.totalCount),
        labels: labelsOf(pr.labels),
        assignees: nodes(pr.assignees).map((a) => ({ login: str(a.login), kind: "user" as const, ...(str(a.name) ? { name: str(a.name) } : {}) })),
        ...(milestoneOf(pr.milestone) ? { milestone: milestoneOf(pr.milestone) } : {}),
        reactions: reactionsOf(pr.reactionGroups),
        ...(locked ? { locked } : {}),
        closes: nodes(pr.closingIssuesReferences).map((i) => ({ number: i.number, title: str(i.title), state: str(i.state).toUpperCase() === "CLOSED" ? ("closed" as const) : ("open" as const), url: str(i.url) })),
        reviewers: reviewersOf(pr),
        ...(review ? { review } : {}),
        viewer: {
            login: viewerLogin,
            permission,
            isAuthor: pr.viewerDidAuthor === true,
            canComment: !archived && (!locked || canWrite(permission)),
            canUpdate: !archived && pr.viewerCanUpdate === true,
            ...cannotUpdateOf(pr.viewerCannotUpdateReasons),
            canMergeAsAdmin: !archived && pr.viewerCanMergeAsAdmin === true,
            canEnableAutoMerge: !archived && pr.viewerCanEnableAutoMerge === true,
            canDisableAutoMerge: !archived && pr.viewerCanDisableAutoMerge === true,
            canUpdateBranch: !archived && pr.viewerCanUpdateBranch === true,
            canDeleteHeadRef: !archived && pr.viewerCanDeleteHeadRef === true,
            ...(latest && str(latest.state).toUpperCase() !== "PENDING" && str(latest.commit?.oid) ? { reviewedSha: str(latest.commit.oid) } : {}),
        },
        merge: mergeStateOf(repo, pr, checks, archived ? "read" : permission, rules.approvals),
        checks,
        timeline: timelineOf(extra.timeline, repoName, byReview),
        ...(extra.timelineMore ? { timelineMore: true } : {}),
        threads,
        ...(extra.threadsMore ? { threadsMore: true } : {}),
        ...(pending ? { pendingReview: { id: str(pending.id), comments: num(pending.comments?.totalCount), ...(optTime(pending.createdAt) ? { at: optTime(pending.createdAt) } : {}), ...(str(pending.commit?.oid) ? { sha: str(pending.commit.oid) } : {}) } } : {}),
        ...(stack ? { stack } : {}),
        fetchedAt: Date.now(),
        ...(rateOf(data.rateLimit) ? { rate: rateOf(data.rateLimit) } : {}),
    };
}

export function issueDetailOf(repoName: string, data: any, extra: { timeline: any[]; timelineMore?: boolean }): GhIssueDetail {
    const repo = data.repository;
    const i = repo.issue;
    const archived = repo.isArchived === true;
    const permission = permissionOf(repo.viewerPermission);
    const closed = str(i.state).toUpperCase() === "CLOSED";
    const reason = closed ? issueReasonOf(i.stateReason) : undefined;
    const locked = i.locked === true;
    const dup = i.duplicateOf;
    const can = (v: unknown) => !archived && v === true;
    return {
        id: str(i.id),
        repo: repoName,
        number: i.number,
        url: str(i.url),
        title: str(i.title),
        body: str(i.body),
        state: closed ? "closed" : "open",
        ...(reason ? { reason } : {}),
        author: login(i.author),
        createdAt: time(i.createdAt),
        updatedAt: time(i.updatedAt),
        ...(optTime(i.closedAt) ? { closedAt: optTime(i.closedAt) } : {}),
        labels: labelsOf(i.labels),
        assignees: nodes(i.assignees).map((a) => ({ login: str(a.login), kind: "user" as const, ...(str(a.name) ? { name: str(a.name) } : {}) })),
        ...(milestoneOf(i.milestone) ? { milestone: milestoneOf(i.milestone) } : {}),
        reactions: reactionsOf(i.reactionGroups),
        ...(locked ? { locked } : {}),
        ...(dup && Number.isSafeInteger(dup.number) ? { duplicateOf: { number: dup.number, title: str(dup.title), state: str(dup.state).toUpperCase() === "CLOSED" ? "closed" : "open", url: str(dup.url) } } : {}),
        linkedPrs: linkedPrsOf(i, extra.timeline, repoName),
        timeline: timelineOf(extra.timeline, repoName, new Map()),
        ...(extra.timelineMore ? { timelineMore: true } : {}),
        viewer: {
            canUpdate: can(i.viewerCanUpdate),
            canClose: can(i.viewerCanClose),
            canReopen: can(i.viewerCanReopen),
            canLabel: can(i.viewerCanLabel),
            canAssign: can(i.viewerCanAssign),
            canComment: !archived && (!locked || canWrite(permission)),
            canSetMilestone: can(i.viewerCanSetMilestone),
            ...cannotUpdateOf(i.viewerCannotUpdateReasons),
        },
        fetchedAt: Date.now(),
        ...(rateOf(data.rateLimit) ? { rate: rateOf(data.rateLimit) } : {}),
    };
}

/** Pull requests that close the issue, then those that mention it (cross-references from this repository's pull requests). */
function linkedPrsOf(i: any, timeline: any[], repoName: string): GhIssueDetail["linkedPrs"] {
    const out: GhIssueDetail["linkedPrs"] = [];
    const seen = new Set<number>();
    for (const p of nodes(i.closedByPullRequestsReferences)) {
        if (!Number.isSafeInteger(p.number) || seen.has(p.number)) continue;
        seen.add(p.number);
        out.push({ number: p.number, title: str(p.title), state: prStateOf(p), url: str(p.url), closes: true });
    }
    for (const n of timeline) {
        if (str(n?.__typename) !== "CrossReferencedEvent") continue;
        const s = n.source;
        if (str(s?.__typename) !== "PullRequest" || !Number.isSafeInteger(s.number) || seen.has(s.number)) continue;
        if (str(s.repository?.nameWithOwner).toLowerCase() !== repoName.toLowerCase()) continue;
        seen.add(s.number);
        out.push({ number: s.number, title: str(s.title), state: prStateOf(s), url: str(s.url) || `https://github.com/${repoName}/pull/${s.number}`, closes: false });
    }
    return out;
}
