// What the app's Pull requests and Issues screens read and do (src/github/). Shown text is redacted; Markdown is
// as its author wrote it.
import type { FileDiff } from "../server/protocol";

/** Where a folder's GitHub repository stands for the person signed in. */
export interface GhRepo {
    /** "owner/name" on github.com. */
    repo: string;
    /** The login gh is signed in as. */
    me: string;
    defaultBranch: string;
    /** They can push (merge, label, close others' work). */
    canWrite: boolean;
    methods: GhMergeMethod[];
    /** The method GitHub would offer first. */
    method: GhMergeMethod;
    autoMerge: boolean;
    /** GitHub deletes a merged pull request's branch by itself. */
    deletesBranch: boolean;
}
export type GhMergeMethod = "squash" | "merge" | "rebase";

export interface GhActor {
    login: string;
    bot?: true;
}
export interface GhLabel {
    name: string;
    /** Six hex digits. */
    color: string;
}
export type GhPullState = "open" | "draft" | "merged" | "closed";
export type GhReviewState = "approved" | "changes" | "commented" | "dismissed" | "pending";
/** How many checks passed (skipped ones count), failed and are still going. */
export interface GhCheckCounts {
    passed: number;
    failed: number;
    pending: number;
}

export interface GhPullRow {
    number: number;
    title: string;
    state: GhPullState;
    author: GhActor;
    head: string;
    base: string;
    fork?: true;
    labels: GhLabel[];
    added: number;
    removed: number;
    files: number;
    comments: number;
    updatedAt: number;
    /** What the repository's rules make of its reviews; unset when none is needed. */
    decision?: "approved" | "changes" | "required";
    checks?: GhCheckCounts;
    /** Asked of the person signed in, by name. */
    reviewAsked?: true;
    autoMerge?: true;
    conflicts?: true;
}
export interface GhIssueRow {
    number: number;
    title: string;
    state: "open" | "done" | "dropped";
    author: GhActor;
    labels: GhLabel[];
    assignees: GhActor[];
    comments: number;
    createdAt: number;
    updatedAt: number;
    /** Pull requests that close it. `repo`: when it's in another repository. */
    pulls: { number: number; state: GhPullState; repo?: string }[];
}
export interface GhList {
    repo: string;
    /** The default branch. */
    base: string;
    me: string;
    pulls?: GhPullRow[];
    issues?: GhIssueRow[];
    /** Every match, listed or not. */
    total: number;
    /** Passed back as `after` for the next page. */
    next?: string;
}

export interface GhCheck {
    /** Its check run's id, or its context's name. */
    id: string;
    name: string;
    /** The workflow or app it belongs to. */
    group: string;
    status: "passed" | "failed" | "pending" | "skipped" | "cancelled";
    /** In a word, when it says more than the status: "Timed out", "Action required". */
    note?: string;
    required?: true;
    url?: string;
    startedAt?: number;
    endedAt?: number;
    /** A GitHub Actions job and its run: its log can be read here, and the run's failed jobs run again. */
    job?: string;
    run?: string;
}
export interface GhReviewer {
    login: string;
    bot?: true;
    team?: true;
    /** Unset: asked, and not answered yet. */
    state?: GhReviewState;
    /** Asked (again) and waited on. */
    asked?: true;
    at?: number;
}
export interface GhComment {
    id: string;
    /** For the REST API (a reply). */
    databaseId?: number;
    author: GhActor;
    body: string;
    at: number;
    edited?: true;
    url?: string;
    mine?: true;
}
export interface GhThread {
    id: string;
    path: string;
    /** The last line it's on, and the first when it covers several; unset when it's outdated or on the whole file. */
    line?: number;
    startLine?: number;
    side: "old" | "new";
    resolved: boolean;
    outdated: boolean;
    canResolve: boolean;
    comments: GhComment[];
    /** The review it came with (GhEvent "review"'s id). */
    review?: string;
    /** The lines it was written about, as a diff's hunk, for one whose lines have changed. */
    hunk?: string;
    /** Later comments that aren't here. */
    more?: number;
}
export type GhEvent =
    | ({ t: "comment" } & GhComment)
    | { t: "review"; id: string; author: GhActor; state: GhReviewState; body: string; at: number; url?: string }
    | { t: "commit"; id: string; oid: string; subject: string; author: GhActor; at: number }
    | { t: "event"; id: string; what: "merged" | "closed" | "reopened" | "ready" | "draft" | "pushed" | "renamed" | "auto-merge" | "auto-merge-off" | "asked"; author: GhActor; at: number; detail?: string };

export interface GhStackItem {
    number: number;
    title: string;
    state: GhPullState;
    head: string;
    base: string;
    decision?: GhPullRow["decision"];
    checks?: GhCheckCounts;
    /** 0 at the bottom (the one that merges first). */
    depth: number;
}
/** Whether it can merge now, and what stands in the way. */
export interface GhMergeState {
    /** checking: GitHub hasn't worked it out yet: ask again shortly. */
    status: "ready" | "blocked" | "conflicts" | "behind" | "draft" | "checking" | "queued";
    /** Merging is possible by an admin past the rules. */
    admin?: true;
    /** The base has a merge queue: merging adds it there. */
    queue?: true;
    canUpdate?: true;
    /** Auto-merge is on, and who turned it on. */
    auto?: { by: string; method: GhMergeMethod };
    canAuto?: true;
    /** Checks the base requires that nothing has reported yet: GitHub lists none of them. */
    missing?: string[];
}
export interface GhPull extends GhPullRow {
    /** GraphQL's id. */
    id: string;
    url: string;
    body: string;
    createdAt: number;
    endedAt?: number;
    endedBy?: string;
    headOid: string;
    baseOid: string;
    mine: boolean;
    canEdit: boolean;
    merge: GhMergeState;
    reviewers: GhReviewer[];
    assignees: GhActor[];
    checkRuns: GhCheck[];
    /** Checks past the ones listed. */
    moreChecks?: number;
    threads: GhThread[];
    events: GhEvent[];
    /** Older events and threads that aren't here. */
    earlier?: number;
    issues: { number: number; title: string; state: GhIssueRow["state"]; repo?: string }[];
    /** The open pull requests it's stacked with, bottom first; empty when it stands alone. */
    stack: GhStackItem[];
    /** A review begun on github.com and not submitted. */
    unsubmitted?: true;
    about: GhRepo;
}
export interface GhIssue extends GhIssueRow {
    id: string;
    url: string;
    body: string;
    mine: boolean;
    canEdit: boolean;
    events: GhEvent[];
    earlier?: number;
    about: GhRepo;
}

export interface GhFile extends FileDiff {
    /** Its name before, when it was renamed. */
    from?: string;
    viewed?: true;
    /** Marked as viewed, and changed since. */
    changed?: true;
}
export interface GhFiles {
    /** The commit these are the changes up to, and the branch they're against. */
    headOid: string;
    base: string;
    files: GhFile[];
    /** Files past the ones listed. */
    more: number;
}

/** People and labels to pick from. */
export interface GhChoices {
    repo: string;
    people: string[];
    labels: GhLabel[];
}

export interface GhDraftComment {
    path: string;
    line: number;
    startLine?: number;
    side: "old" | "new";
    body: string;
}
/** One thing done on GitHub as the person signed in. `head`: the commit they were looking at (`base`: the branch it was to go into); refused once it moved. */
export type GhAction =
    | { do: "comment"; body: string }
    | { do: "edit-comment"; comment: string; review?: boolean; body: string }
    | { do: "delete-comment"; comment: string; review?: boolean }
    | { do: "reply"; comment: number; body: string }
    | { do: "resolve"; thread: string; resolved: boolean }
    | { do: "review"; verdict: "approve" | "changes" | "comment"; body: string; head: string; comments: GhDraftComment[] }
    | { do: "reviewers"; add?: string[]; remove?: string[] }
    | { do: "labels"; add?: string[]; remove?: string[] }
    | { do: "assignees"; add?: string[]; remove?: string[] }
    | { do: "edit"; title?: string; body?: string; base?: string }
    | { do: "ready"; ready: boolean }
    | { do: "state"; open: boolean; dropped?: boolean }
    | { do: "merge"; method: GhMergeMethod; head: string; base: string; deleteBranch?: boolean; admin?: boolean }
    | { do: "auto-merge"; method?: GhMergeMethod; head: string; base: string }
    | { do: "update-branch"; head: string; base: string }
    | { do: "viewed"; path: string; viewed: boolean; head: string }
    | { do: "rerun"; run: string };
/** `note`: what else happened that the person should know ("The branch couldn't be deleted"). */
export interface GhActed {
    /** auto-merge asked of one that could merge at once, or one put in the queue. */
    merged?: boolean;
    queued?: boolean;
    note?: string;
    /** Pull requests stacked on the merged one that now merge into its base. */
    moved?: number[];
}

/** An ordered tour of a pull request, written by a model on request. */
export interface GhGuide {
    headOid: string;
    base: string;
    /** provider:model */
    model: string;
    at: number;
    summary: string;
    steps: GhGuideStep[];
}
export interface GhGuideStep {
    title: string;
    text: string;
    /** What a reviewer should check here, when there is something. */
    check?: string;
    parts: { path: string; /** Which of the file's hunks, from 0; unset: all of them. */ hunks?: number[] }[];
    /** Made by Cavvy of what the model named nowhere. */
    rest?: true;
}

export interface GhView {
    id: string;
    name: string;
    kind: "pr" | "issue";
    /** In GitHub's search words: "is:open label:bug". */
    query: string;
}
