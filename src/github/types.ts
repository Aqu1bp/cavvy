// GitHub pull requests and issues: the shapes the server, the GUI, the agent's tools and the review guide share
// (docs/pull-requests.md says what the user sees). Types only, and the few constants every side needs: nothing
// here runs `gh`. The server's RPC methods (src/server/protocol.ts, `github.*`) carry these; the agent's tools and
// the review guide reach GitHub through `GitHubApi`, which src/github/api.ts implements.

import type { FileDiff, GitFileDiff } from "../server/protocol";

// ---------------------------------------------------------------------------
// Errors

/**
 * The `code` of an RpcError (and of a GhError from GitHubApi) for what went wrong with GitHub. The message is
 * the user's to read; the code picks what the window offers.
 *
 * - gh_missing: the GitHub CLI isn't installed. sign_in: it's signed out (only a sign-in is missing).
 * - sso: the organization wants this sign-in authorized for SAML single sign-on; `url` (GhError) opens that page.
 * - not_git: the folder isn't a Git repository. not_github: none of its remotes is on github.com.
 * - not_found: no such pull request or issue, or this account can't see it. no_access: it can see it, not change it.
 * - rate_limited: GitHub's hourly limit (or a secondary limit) is spent; `retryAt` (GhError) says when to try again.
 * - network: GitHub couldn't be reached. stale: the pull request moved on (a new head) since the window read it.
 * - conflict: GitHub refused because of the branch (a merge conflict, a protected branch, a pending review already there).
 * - not_allowed: the repository doesn't allow it (a merge method, auto-merge, updating branches).
 * - needs_trust: a local Git step needs the folder trusted (`folder` on the RpcError names it).
 * - no_model: no model can write a review guide. invalid: the request itself is wrong. gh: anything else gh said.
 */
export type GhErrorCode =
    | "gh_missing"
    | "sign_in"
    | "sso"
    | "not_git"
    | "not_github"
    | "not_found"
    | "no_access"
    | "rate_limited"
    | "network"
    | "stale"
    | "conflict"
    | "not_allowed"
    | "needs_trust"
    | "no_model"
    | "invalid"
    | "gh";

/** What's left of the GraphQL hour (5,000 points for a signed-in user). Read with every query. */
export interface GhRate {
    remaining: number;
    /** When it refills, in ms. */
    resetAt?: number;
}

// ---------------------------------------------------------------------------
// Repositories and people

/** A GitHub repository among the folder's remotes. */
export interface GhRepoRef {
    /** "owner/name", as GitHub spells it. */
    repo: string;
    /** The remote that points at it ("origin", "upstream"). */
    remote: string;
    /** It's a fork; `parent` is what it was forked from. */
    fork?: boolean;
    parent?: string;
    private?: boolean;
    /** Archived: read-only on GitHub, so nothing here offers to change it. */
    archived?: boolean;
    hasIssues: boolean;
    /** Its default branch ("main"): a list's row names a pull request's base only when it's another. */
    defaultBranch?: string;
    /** The viewer's permission on it (GhContext.permission is the one of `GhContext.repo`). */
    permission?: GhPermission;
}

export type GhPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** What the GitHub page needs before it lists anything (github.context). */
export interface GhContext {
    /** Every distinct GitHub repository the folder's remotes point at; the page offers them in its repository menu. */
    repos: GhRepoRef[];
    /** The one it opens on: `upstream`'s when there is one on GitHub, else the branch's upstream's, else origin's. */
    repo: string;
    /** The gh account's login. */
    viewer: string;
    /** The viewer's permission on `repo`. */
    permission: GhPermission;
    rate?: GhRate;
}

export interface GhActor {
    /** A user's or bot's login; a team as "org/slug". */
    login: string;
    kind: "user" | "bot" | "team" | "mannequin";
    name?: string;
    /** In a reviewer search: one GitHub suggests for this pull request (suggestedReviewerActors), listed first. */
    suggested?: boolean;
}

/** A reaction's count on a comment or a description, and whether the viewer gave it. */
export interface GhReaction {
    content: GhReactionContent;
    count: number;
    viewer: boolean;
}
export type GhReactionContent = "thumbs_up" | "thumbs_down" | "laugh" | "hooray" | "confused" | "heart" | "rocket" | "eyes";

export interface GhMilestone {
    number: number;
    title: string;
    dueOn?: number;
    state: "open" | "closed";
}

export interface GhLabel {
    name: string;
    /** Six hex digits, no #. */
    color: string;
    description?: string;
}

/** A sign-in started from the GitHub page (github.signIn), without a session. */
export interface GhSignIn {
    signedIn: boolean;
    login?: string;
    /** The device code to enter at `url`, while it waits; a `github.auth` event says when it's done. */
    code?: string;
    url?: string;
}

// ---------------------------------------------------------------------------
// Saved views

/**
 * A list filter: GitHub's search syntax without the repository and kind (`is:open review-requested:@me`). The
 * server adds `repo:<owner/name> is:pr` (or `is:issue`) and drops any repo:, org:, user: or is:pr/is:issue the
 * query has, so a view always lists the repository the page shows. Views are kept by the Cavvy the window is
 * connected to (this computer, or the server a window is on), not by the folder's machine.
 */
export interface GhSavedView {
    id: string;
    kind: "pr" | "issue";
    name: string;
    query: string;
    /** One of BUILTIN_VIEWS: can be hidden, not deleted or renamed. */
    builtin?: boolean;
    hidden?: boolean;
    /** Shown only for this repository ("owner/name"); unset: every repository. */
    repo?: string;
}

export const BUILTIN_VIEWS: readonly GhSavedView[] = [
    { id: "pr:review", kind: "pr", name: "Needs my review", query: "is:open review-requested:@me", builtin: true },
    { id: "pr:mine", kind: "pr", name: "Mine", query: "is:open author:@me", builtin: true },
    { id: "pr:open", kind: "pr", name: "All open", query: "is:open", builtin: true },
    { id: "issue:assigned", kind: "issue", name: "Assigned to me", query: "is:open assignee:@me", builtin: true },
    { id: "issue:mine", kind: "issue", name: "Mine", query: "is:open author:@me", builtin: true },
    { id: "issue:open", kind: "issue", name: "All open", query: "is:open", builtin: true },
];

// ---------------------------------------------------------------------------
// Pull requests: the list

export type GhPrState = "open" | "draft" | "merged" | "closed";
export type GhReviewDecision = "approved" | "changes_requested" | "review_required";
/** The head commit's checks as one word: GitHub's rollup, with "expected" (a required check not reported yet) as pending. */
export type GhRollup = "passing" | "failing" | "pending" | "none";

export interface GhPrSummary {
    number: number;
    title: string;
    url: string;
    state: GhPrState;
    author: string;
    /** The head branch's name; a fork's is in its own repository (`fork`). */
    head: string;
    base: string;
    fork: boolean;
    createdAt: number;
    updatedAt: number;
    additions: number;
    deletions: number;
    changedFiles: number;
    comments: number;
    labels: GhLabel[];
    review?: GhReviewDecision;
    checks: GhRollup;
    /** The viewer's review is requested (directly, or through a team they're in). */
    reviewRequested?: boolean;
    autoMerge?: boolean;
    inMergeQueue?: boolean;
    /** Its place in a stack (GhStack), when GitHub knows it as one: 1 is the bottom. */
    stack?: { position: number; size: number };
}

export interface GhListPage<T> {
    repo: string;
    /** The query as it was run, with what the server added. */
    query: string;
    /** How many match (GitHub's count; the list holds at most 1,000 of them). */
    total: number;
    items: T[];
    /** Pass back as `after` for the next page; unset on the last. */
    after?: string;
    fetchedAt: number;
    rate?: GhRate;
}
export type GhPrListPage = GhListPage<GhPrSummary>;

// ---------------------------------------------------------------------------
// Pull requests: one

export type GhMergeMethod = "merge" | "squash" | "rebase";
export type GhReviewState = "approved" | "changes_requested" | "commented" | "dismissed" | "pending";

export interface GhReviewer {
    actor: GhActor;
    /** Asked to review and hasn't since. */
    requested: boolean;
    /** Their latest review that counts (approved or changes requested, else commented). */
    state?: Exclude<GhReviewState, "pending">;
    at?: number;
    /** Requested as a code owner. */
    codeOwner?: boolean;
}

/** Why the pull request can't be merged now, as the merge box says it, most pressing first. */
export type GhMergeBlocker =
    | "draft"
    | "conflicts"
    | "behind"
    | "changes_requested"
    | "review_required"
    | "checks_failing"
    | "checks_pending"
    | "no_permission"
    /** GitHub is still working out whether it merges (mergeable UNKNOWN). */
    | "checking"
    /** Something else branch protection or a ruleset requires (BLOCKED with none of the above). */
    | "blocked";

export interface GhMergeState {
    /** GitHub's mergeStateStatus, lower case. */
    status: "clean" | "blocked" | "behind" | "dirty" | "unstable" | "has_hooks" | "unknown";
    mergeable: "mergeable" | "conflicting" | "unknown";
    /** The methods the repository allows, in GitHub's order. */
    methods: GhMergeMethod[];
    /** GitHub's default for the viewer (viewerDefaultMergeMethod), when it's allowed. */
    defaultMethod?: GhMergeMethod;
    /** The commit message GitHub would write for each allowed method. */
    message: Partial<Record<GhMergeMethod, { subject: string; body: string }>>;
    blockers: GhMergeBlocker[];
    autoMergeAllowed: boolean;
    autoMerge?: { method: GhMergeMethod; by: string; at?: number };
    /** The base branch has a merge queue: "merge" means joining it. */
    queue?: { position?: number; state?: string };
    /** GitHub deletes head branches after a merge by itself. */
    deleteBranchOnMerge: boolean;
    /** The repository offers "Update branch" (allowUpdateBranch). */
    updateBranchAllowed: boolean;
    /** With `review_required`: how many more approving reviews the base branch asks for, when GitHub says. */
    reviewsNeeded?: number;
}

/** One check on the head commit: a check run (GitHub Actions or another app) or a commit status. */
export interface GhCheck {
    /** "run:<databaseId>" or "status:<context>": what github.checkLog and rerunCheck take. */
    id: string;
    name: string;
    status: "pending" | "success" | "failure" | "cancelled" | "timed-out" | "action-required" | "skipped" | "neutral";
    required: boolean;
    url?: string;
    /** The workflow's name (Actions), or the app's. */
    workflow?: string;
    app?: string;
    startedAt?: number;
    completedAt?: number;
    /** A GitHub Actions job: its log can be read (github.checkLog). */
    hasLog?: boolean;
    /** Its workflow run's id (Actions): "Re-run failed jobs" acts on the whole run (GhPrAction rerunFailed). */
    runId?: string;
    /** Finished and failed or cancelled, in Actions, and the viewer can write: it can be re-run. */
    canRerun?: boolean;
    /** A required check that hasn't reported yet (`status` is "pending"): listed as Expected. */
    expected?: boolean;
}

export interface GhChecks {
    rollup: GhRollup;
    /** The latest run of each check (as src/agent/pr-watch.ts keeps them), failing first, then pending, then the rest by name. */
    items: GhCheck[];
    /** More than 500 checks: the rest weren't read. */
    more?: boolean;
    /** A workflow with required checks is still running: it may add more. */
    requiredOpen?: boolean;
}

export interface GhComment {
    id: string;
    author: string;
    /** Markdown, at most 65,536 characters (GitHub's own limit). */
    body: string;
    at: number;
    url?: string;
    edited?: boolean;
    canEdit: boolean;
    canDelete: boolean;
    reactions: GhReaction[];
}

/** A comment in a review thread. `pending`: in the viewer's own unsubmitted review, which only they can see. */
export interface GhReviewComment extends GhComment {
    pending?: boolean;
}

export type GhDiffSide = "old" | "new";

export interface GhThread {
    id: string;
    path: string;
    /** On a line (or lines `startLine`–`line`), or on the whole file. */
    subject: "line" | "file";
    /** Where it is in the head's diff; unset when it's outdated (the lines changed since). */
    line?: number;
    startLine?: number;
    side: GhDiffSide;
    startSide?: GhDiffSide;
    /** Where it was when it was written. */
    originalLine?: number;
    originalStartLine?: number;
    /** The hunk it was written on, as GitHub kept it (ends at its line). */
    diffHunk: string;
    resolved: boolean;
    resolvedBy?: string;
    outdated: boolean;
    canResolve: boolean;
    canUnresolve: boolean;
    canReply: boolean;
    comments: GhReviewComment[];
    /** Comments past the 50 read. */
    more?: number;
}

export type GhTimelineItem =
    | ({ kind: "comment" } & GhComment)
    /** A submitted review: its verdict and body; its line comments are threads (`threads`: their ids). */
    | { kind: "review"; id: string; author: string; state: Exclude<GhReviewState, "pending">; body: string; at: number; url?: string; threads: string[]; canEdit: boolean }
    /** Commits pushed in a row, oldest first. */
    | { kind: "commits"; commits: { sha: string; subject: string; author: string; at: number }[] }
    | { kind: "force_push"; actor: string; at: number; before?: string; after?: string }
    /** Something that happened: `detail` names what it was about (a reviewer, a label, the new base, the other pull request). */
    | {
          kind: "event";
          event: "merged" | "closed" | "reopened" | "ready" | "draft" | "review_requested" | "review_request_removed" | "base_changed" | "head_deleted" | "labeled" | "unlabeled" | "assigned" | "unassigned" | "referenced" | "auto_merge_enabled" | "auto_merge_disabled" | "renamed" | "milestoned" | "demilestoned" | "locked" | "unlocked";
          actor: string;
          at: number;
          detail?: string;
      };

/** Pull requests stacked on each other: each one's base is the head branch of the one below. */
export interface GhStack {
    /** "github": GitHub's own stack (PullRequest.stack). "branches": worked out from open pull requests' branches. */
    source: "github" | "branches";
    /** The branch the bottom one merges into. */
    base: string;
    /** Bottom first. */
    entries: { number: number; title: string; state: GhPrState; head: string; base: string; position: number }[];
}

export interface GhIssueRef {
    number: number;
    title: string;
    state: "open" | "closed";
    url: string;
}

export interface GhPrDetail {
    /** GitHub's node id. */
    id: string;
    repo: string;
    number: number;
    url: string;
    title: string;
    body: string;
    state: GhPrState;
    author: string;
    createdAt: number;
    updatedAt: number;
    mergedAt?: number;
    mergedBy?: string;
    closedAt?: number;
    head: {
        ref: string;
        sha: string;
        /** "owner/name" of the repository it's in; a fork's when `fork`. Unset when that fork was deleted. */
        repo?: string;
        fork: boolean;
        /** The branch is gone (deleted after a merge, say). */
        deleted?: boolean;
        /** A fork's owner lets maintainers push to it (and update it). */
        maintainerCanModify?: boolean;
    };
    base: { ref: string; sha: string };
    additions: number;
    deletions: number;
    changedFiles: number;
    commits: number;
    labels: GhLabel[];
    assignees: GhActor[];
    milestone?: GhMilestone;
    /** The description's reactions. */
    reactions: GhReaction[];
    /** Conversation locked: only people with write access can comment (`viewer.canComment` says whether the viewer can). */
    locked?: boolean;
    /** Issues it closes when merged. */
    closes: GhIssueRef[];
    reviewers: GhReviewer[];
    review?: GhReviewDecision;
    viewer: {
        login: string;
        permission: GhPermission;
        isAuthor: boolean;
        canComment: boolean;
        canUpdate: boolean;
        /** Why the viewer can't change it, each a sentence to show (from GitHub's viewerCannotUpdateReasons; ones without a sentence are left out). */
        cannotUpdate?: string[];
        canMergeAsAdmin: boolean;
        canEnableAutoMerge: boolean;
        canDisableAutoMerge: boolean;
        canUpdateBranch: boolean;
        canDeleteHeadRef: boolean;
        /** The head the viewer last reviewed, for "Since your review". */
        reviewedSha?: string;
    };
    merge: GhMergeState;
    checks: GhChecks;
    /** Oldest first. `timelineMore`: items before these weren't read (more than 500). */
    timeline: GhTimelineItem[];
    timelineMore?: boolean;
    threads: GhThread[];
    threadsMore?: boolean;
    /** The viewer's unsubmitted review: its comments are the threads' `pending` ones. */
    pendingReview?: { id: string; comments: number; at?: number; sha?: string };
    stack?: GhStack;
    /** In a merge's reply (prAction "merge" with deleteBranch): the branch couldn't be deleted, and is still there. */
    branchKept?: boolean;
    fetchedAt: number;
    rate?: GhRate;
}

// ---------------------------------------------------------------------------
// Pull requests: the diff

/** GitHub's own record of whether the viewer has looked at a file (PullRequestChangedFile.viewerViewedState). */
export type GhViewedState = "viewed" | "unviewed" | "dismissed";

export interface GhPrFile extends FileDiff, Partial<Pick<GitFileDiff, "change" | "from" | "kind" | "deferred" | "lines" | "at" | "pathToken">> {
    /** "dismissed": viewed, then changed since. */
    viewed: GhViewedState;
}

/** What the Files tab shows: everything, what changed since the viewer's last review, or one commit. */
export type GhDiffRange = { kind: "all" } | { kind: "since"; sha: string } | { kind: "commit"; sha: string };

/** A commit of the pull request, for the Files tab's "one commit" menu (github.prCommits): oldest first. */
export interface GhPrCommit {
    sha: string;
    subject: string;
    author: string;
    at: number;
}

export interface GhPrDiff {
    repo: string;
    number: number;
    /** The head commit it's of, and what it's against (the merge base for "all"). */
    head: string;
    base: string;
    range: GhDiffRange;
    /** "local": git in the folder, after fetching the pull request. "github": GitHub's copy (`why` says why). */
    source: "local" | "github";
    /** Why it's GitHub's copy: the folder isn't trusted (the window offers Trust), the fetch failed, or a shallow or partial clone. */
    why?: "untrusted" | "fetch_failed" | "shallow";
    note?: string;
    /** "since" whose commit isn't an ancestor of the head (a force push since): the two versions compared directly. */
    rewritten?: boolean;
    files: GhPrFile[];
    /** Files past what's listed (GitHub's copy lists at most 3,000). */
    more?: number;
    added: number;
    removed: number;
}

/** A check's log (github.checkLog): its last lines, escape codes taken out, redacted. */
export interface GhCheckLog {
    check: string;
    text: string;
    /** Lines before these were left out. */
    cut?: number;
    url?: string;
}

// ---------------------------------------------------------------------------
// Pull requests: what can be done to one (github.prAction)

export type GhReviewEvent = "comment" | "approve" | "request_changes";

/** A line comment of a review sent whole (GitHubApi.submitReview): GitHub takes no file comments in one. */
export interface GhNewReviewComment {
    path: string;
    line: number;
    side?: GhDiffSide;
    startLine?: number;
    startSide?: GhDiffSide;
    body: string;
}

/** A review with its verdict and line comments, sent to GitHub in one request (an agent's: GitHubApi.submitReview). */
export interface GhNewReview {
    event: GhReviewEvent;
    body?: string;
    /** The head its lines are numbered from: refused with `stale` when the pull request moved on. */
    head: string;
    comments?: GhNewReviewComment[];
}

export type GhPrAction =
    | { kind: "comment"; body: string }
    | { kind: "editComment"; id: string; body: string }
    | { kind: "deleteComment"; id: string }
    /**
     * `review`: into the viewer's pending review rather than posted at once (GitHub's "Add to review"). Without it,
     * refused with `conflict` while the viewer has a pending review (GitHub would put it in the review).
     */
    | { kind: "reply"; thread: string; body: string; review?: boolean }
    | { kind: "resolve"; thread: string; resolved: boolean }
    /** A comment in the viewer's pending review, which is started if there's none. */
    | { kind: "draft"; path: string; subject: "line" | "file"; line?: number; side?: GhDiffSide; startLine?: number; startSide?: GhDiffSide; body: string; head: string }
    /**
     * A line or file comment posted at once, on its own ("Comment now"). Refused with `conflict` while the viewer has a
     * pending review: GitHub then takes new line comments and replies only into that review.
     */
    | { kind: "lineComment"; path: string; subject: "line" | "file"; line?: number; side?: GhDiffSide; startLine?: number; startSide?: GhDiffSide; body: string; head: string }
    | { kind: "submitReview"; event: GhReviewEvent; body?: string; head: string }
    | { kind: "discardReview" }
    /** Logins; a team as "org/slug". */
    | { kind: "reviewers"; add?: string[]; remove?: string[]; rerequest?: string[] }
    | { kind: "edit"; title?: string; body?: string; base?: string }
    | { kind: "draftState"; draft: boolean }
    /** Refused with `stale` when the head isn't `head` any more. */
    | { kind: "merge"; method: GhMergeMethod; head: string; subject?: string; body?: string; deleteBranch?: boolean; admin?: boolean }
    | { kind: "autoMerge"; on: boolean; method?: GhMergeMethod; head?: string; subject?: string; body?: string; includeStack?: boolean }
    | { kind: "queue"; on: boolean; head?: string }
    | { kind: "updateBranch"; method: "merge" | "rebase"; head: string }
    | { kind: "state"; open: boolean }
    | { kind: "labels"; add?: string[]; remove?: string[] }
    | { kind: "assignees"; add?: string[]; remove?: string[] }
    | { kind: "rerunCheck"; check: string }
    /** Every failed job of a workflow run (GhCheck.runId). */
    | { kind: "rerunFailed"; run: string }
    /** `subject`: a comment's id, or the pull request's own (its description). */
    | { kind: "react"; subject: string; content: GhReactionContent; on: boolean }
    | { kind: "milestone"; number: number | null };

// ---------------------------------------------------------------------------
// Review guides

/** A place in the diff a stop points at: lines of a file's new side (or old side, for what was deleted). */
export interface GhGuideSpot {
    path: string;
    side?: GhDiffSide;
    start?: number;
    end?: number;
    /** The model was shown only part of this file's changes (GhGuide.partly). */
    partly?: true;
}

export interface GhGuideStop {
    id: string;
    title: string;
    /** Why to read this here, in a sentence or two (Markdown). */
    why: string;
    spots: GhGuideSpot[];
    /** One of its files changed since the guide was written (a stale guide). */
    changedSince?: boolean;
}

export interface GhGuide {
    repo: string;
    number: number;
    /** The head and merge base it was written for. */
    head: string;
    base: string;
    /** The branch it was to merge into then (GhPrDetail.base.ref): a retarget changes it, with the same head. */
    baseRef?: string;
    /** "provider:id". */
    model: string;
    /** The model as the user knows it ("Claude Sonnet 5.5"). */
    modelName?: string;
    createdAt: number;
    /** What the pull request does, in a few sentences. */
    overview: string;
    stops: GhGuideStop[];
    /** Changed files no stop covers, listed last as "Everything else". */
    rest: string[];
    /** Files the model wasn't shown, the diff being too large (they're in `rest`). */
    unread?: number;
    /** Files the model was shown only part of (the first of their changes), the diff being too large: in stops or in `rest`. */
    partly?: string[];
    /** In US dollars, when the model's price is known; unset on a plan. */
    cost?: number;
    /** What the request used, when the provider says. */
    tokens?: { input: number; output: number };
}

export interface GhGuideState {
    status: "none" | "writing" | "ready" | "failed";
    /** The guide for this head, or (with `stale`) the latest one for an earlier head. */
    guide?: GhGuide;
    /** The guide is for an earlier head: these files changed since. */
    stale?: { files: string[] };
    /** While writing: the stops so far, in order. */
    partial?: GhGuideStop[];
    startedAt?: number;
    /** The model that writes it (now, or next time): "provider:id", and as the user knows it. */
    model?: string;
    modelName?: string;
    error?: { code: "no_model" | "failed" | "timeout" | "cancelled" | "empty"; message: string };
}

// ---------------------------------------------------------------------------
// Issues

export type GhIssueReason = "completed" | "not_planned" | "duplicate";

export interface GhIssueSummary {
    number: number;
    title: string;
    url: string;
    state: "open" | "closed";
    reason?: GhIssueReason;
    author: string;
    labels: GhLabel[];
    assignees: string[];
    comments: number;
    createdAt: number;
    updatedAt: number;
    /** Pull requests that close it. */
    linkedPrs: number;
}
export type GhIssueListPage = GhListPage<GhIssueSummary>;

export interface GhIssueDetail {
    id: string;
    repo: string;
    number: number;
    url: string;
    title: string;
    body: string;
    state: "open" | "closed";
    reason?: GhIssueReason;
    author: string;
    createdAt: number;
    updatedAt: number;
    closedAt?: number;
    labels: GhLabel[];
    assignees: GhActor[];
    milestone?: GhMilestone;
    reactions: GhReaction[];
    locked?: boolean;
    /** Closed as a duplicate of this one. */
    duplicateOf?: GhIssueRef;
    /** Pull requests that close it, and ones that mention it. */
    linkedPrs: { number: number; title: string; state: GhPrState; url: string; closes: boolean }[];
    /** Comments and events, oldest first (review and commit items don't occur). */
    timeline: GhTimelineItem[];
    timelineMore?: boolean;
    viewer: { canUpdate: boolean; canClose: boolean; canReopen: boolean; canLabel: boolean; canAssign: boolean; canComment: boolean; canSetMilestone: boolean; cannotUpdate?: string[] };
    fetchedAt: number;
    rate?: GhRate;
}

export type GhIssueAction =
    | { kind: "comment"; body: string }
    | { kind: "editComment"; id: string; body: string }
    | { kind: "deleteComment"; id: string }
    | { kind: "edit"; title?: string; body?: string }
    | { kind: "state"; open: boolean; reason?: GhIssueReason; duplicateOf?: number }
    | { kind: "labels"; add?: string[]; remove?: string[] }
    | { kind: "assignees"; add?: string[]; remove?: string[] }
    | { kind: "milestone"; number: number | null }
    | { kind: "react"; subject: string; content: GhReactionContent; on: boolean };

/** A form's answers become the body as GitHub writes it: each field as "### <label>", a blank line, its answer ("_No response_" when empty). */
export interface GhNewIssue {
    title: string;
    body?: string;
    labels?: string[];
    assignees?: string[];
    milestone?: number;
}

/** A field of an issue form (.github/ISSUE_TEMPLATE/*.yml, GitHub's form schema). */
export interface GhIssueFormField {
    type: "markdown" | "input" | "textarea" | "dropdown" | "checkboxes";
    id?: string;
    /** For markdown: the text shown. */
    label?: string;
    description?: string;
    placeholder?: string;
    value?: string;
    required?: boolean;
    /** Dropdown options, or checkboxes' labels. */
    options?: string[];
    multiple?: boolean;
    /** A textarea shown as code in this language. */
    render?: string;
}

/**
 * An issue template of the repository's: Markdown (.md, from Repository.issueTemplates) or a form (.yml in
 * .github/ISSUE_TEMPLATE, read over REST: GitHub's GraphQL leaves forms out).
 */
export interface GhIssueTemplate {
    kind: "markdown" | "form";
    /** The file's name, which tells two of the same name apart. */
    file: string;
    name: string;
    about?: string;
    title?: string;
    /** markdown: the body to start from. */
    body?: string;
    /** form: its fields, in order. */
    fields?: GhIssueFormField[];
    labels?: string[];
    assignees?: string[];
}

/** What New issue offers (github.issueTemplates). */
export interface GhIssueForms {
    templates: GhIssueTemplate[];
    /** Blank issues are allowed (Repository.isBlankIssuesEnabled, or config.yml's blank_issues_enabled). */
    blank: boolean;
    /** config.yml's contact_links: offered beside the templates, each opening its page. */
    links: { name: string; url: string; about?: string }[];
}

/** An issue's new worktree, for a session to work on it (github.issueWorktree), as git.prWorktree's for a pull request. */
export interface GhIssueWorktree {
    path: string;
    branch: string;
    /** A worktree was already on that branch: it's used as it is. */
    reused?: boolean;
    issue: { number: number; title: string; url: string };
}

// ---------------------------------------------------------------------------
// The core's seam: what the server's RPC handlers, the agent's tools and the review guide call (src/github/api.ts).

/** Where a call goes: the folder (its machine, its gh, its trust) and the repository in it. */
export interface GhTarget {
    cwd: string;
    repo: string;
    signal?: AbortSignal;
}

export interface GhDiffOptions {
    /** The head the caller has; refused with `stale` when the pull request moved on and `head` can't be fetched. */
    head: string;
    range?: GhDiffRange;
    /** One file, with all its hunks (`full`: every line as context). */
    path?: string;
    full?: boolean;
    /** At most this many diff lines; files past them come `deferred`. */
    lines?: number;
    ignoreWhitespace?: boolean;
    /**
     * Each file's diff whole, however long (Files draws it a part at a time, and asks before drawing a very large
     * one). Unset, a file's diff stops at the review pane's lines and says `truncated`. Git's diff only: GitHub's
     * copy sends what GitHub does. With `full`, the file's lines as context still stop at that request's own 20,000.
     */
    whole?: boolean;
}

/** A failure from GitHubApi. */
export interface GhError extends Error {
    code: GhErrorCode;
    /** rate_limited: when to try again, in ms. */
    retryAt?: number;
    /** sso: the page that authorizes the sign-in. */
    url?: string;
}

/** A page of a list: `limit` rows (default 50, at most 100; 0: only the count, `total`, at the same cost). */
export interface GhListOptions {
    after?: string;
    limit?: number;
}

/**
 * Made by `githubApi()` in src/github/api.ts (one per process; it runs the gh of the machine it's on). Tests and the
 * pieces built before it pass a fake of this interface instead.
 */
export interface GitHubApi {
    context(cwd: string, signal?: AbortSignal): Promise<GhContext>;
    /** The open pull request whose head is the folder's current branch (in GhContext.repo, or its fork), if any. */
    prForBranch(cwd: string, signal?: AbortSignal): Promise<{ repo: string; number: number } | undefined>;
    listPrs(t: GhTarget, query: string, o?: GhListOptions): Promise<GhPrListPage>;
    pr(t: GhTarget, number: number): Promise<GhPrDetail>;
    /** Its commits, oldest first (GitHub lists at most 250). */
    prCommits(t: GhTarget, number: number): Promise<GhPrCommit[]>;
    prDiff(t: GhTarget, number: number, o: GhDiffOptions): Promise<GhPrDiff>;
    /** Does it, then reads the pull request again: what it is now. */
    prAction(t: GhTarget, number: number, action: GhPrAction): Promise<GhPrDetail>;
    /**
     * A whole review, its verdict and line comments, in one request (addPullRequestReview with its threads): nothing
     * of it lands unless all of it does, and it can't mix with a review the user has pending (refused, `conflict`).
     * A line outside GitHub's diff refuses it all (`invalid`). Then reads the pull request again.
     */
    submitReview(t: GhTarget, number: number, review: GhNewReview): Promise<GhPrDetail>;
    setViewed(t: GhTarget, number: number, path: string, viewed: boolean): Promise<GhViewedState>;
    checkLog(t: GhTarget, check: string, tail?: number): Promise<GhCheckLog>;
    listIssues(t: GhTarget, query: string, o?: GhListOptions): Promise<GhIssueListPage>;
    issue(t: GhTarget, number: number): Promise<GhIssueDetail>;
    createIssue(t: GhTarget, input: GhNewIssue): Promise<GhIssueDetail>;
    issueAction(t: GhTarget, number: number, action: GhIssueAction): Promise<GhIssueDetail>;
    issueTemplates(t: GhTarget): Promise<GhIssueForms>;
    /** People who can be asked to review `number` (reviewers) or assigned (assignees), matching `query`. */
    candidates(t: GhTarget, kind: "reviewers" | "assignees", query: string, number?: number): Promise<GhActor[]>;
    labels(t: GhTarget, query?: string): Promise<GhLabel[]>;
    milestones(t: GhTarget): Promise<GhMilestone[]>;
}
