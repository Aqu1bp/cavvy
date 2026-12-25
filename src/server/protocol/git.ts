// A folder's changes, commits, branches and pull requests.
import type { SessionWorktreeInfo } from "./projects";
import type { FileDiff } from "./timeline";

export interface ChangesInfo {
    files: FileDiff[];
    added: number;
    removed: number;
    tracked: boolean;
}

/**
 * Uncommitted: the working tree against HEAD. Branch: against where this branch left its base. Commit: one commit against its (first) parent.
 * Session: what the session's finished turns wrote in its own folder, as recorded: their own answers combined in order
 * (older servers refuse it).
 */
export type GitScope = "uncommitted" | "branch" | "commit" | "last-turn" | "turn" | "session";

/** A commit, as the review pane lists them (newest first). Subject and author are redacted. */
export interface GitLogEntry {
    sha: string;
    subject: string;
    author: string;
    /** Committed, in ms. */
    time: number;
    /** How many parents: 0 a root commit, 2 or more a merge (shown against its first). */
    parents: number;
}

export interface GitFileDiff extends FileDiff {
    /** What git would call it. Renames are exact ones (the same content under a new name). */
    change: "added" | "modified" | "deleted" | "untracked" | "renamed" | "typechange";
    /** A rename's old path. */
    from?: string;
    /** Not a plain file: a symbolic link (its target is diffed), a submodule, a repository inside this one, or a new folder of many files. */
    kind?: "link" | "submodule" | "repo" | "folder";
    /** Hunks left out to keep the reply small; ask again with this path to get them. */
    deferred?: boolean;
    /** Git runs this filter driver on the file; its diff, if any, is of the form stored in git. */
    filter?: string;
    /** `path` hides a registered value: send this instead of it to act on the file. */
    pathToken?: string;
    /** Lines in the new side, when there are hunks: whether there's more of the file after the last one. */
    lines?: number;
    /** Left out of a reply cut short (session.gitChanges' `lines`): where its first change is in the new side. */
    at?: number;
    /**
     * A session's or a turn's file: the folder no longer has it as the session left it. "changed": what's there is
     * something else (changed since, discarded, or on a branch the folder has left); "gone": nothing is there. An
     * exact comparison of the two versions: it says nothing of whose any line is.
     */
    since?: "changed" | "gone";
    /**
     * The file's changes kept apart rather than drawn as one: `hunks` is each piece's hunks one after the other, and
     * the file's counts are the pieces' sums. In the session's view, each as its turns recorded it, where something
     * else changed the file between them on or beside their lines (`between`); and work a turn committed on a branch
     * the folder then left, beside what it left in the folder.
     */
    pieces?: { label: string; hunks: number; added: number; removed: number; note?: string }[];
    between?: boolean;
}

/** What git says changed in a session's folder, whoever changed it. */
export interface GitChangesInfo extends ChangesInfo {
    files: GitFileDiff[];
    /** Asked with `names` (server-side only): every changed path, a moved file's old one too, uncapped and unread. */
    allNames?: string[];
    /** false: not a Git repository (or Git can't read it); `reason` says why. */
    repo: boolean;
    reason?: string;
    scope: GitScope;
    /**
     * The session's recorded turns, oldest first. For another worktree: those that changed files there, each with its
     * number in the session (`n`); left out by older servers.
     */
    turns?: { id: number; prompt: string; startedAt: number; endedAt?: number; n?: number }[];
    turnId?: number;
    /** Both snapshot trees were available for comparison; an empty diff is authoritative. */
    snapshotAvailable?: boolean;
    /**
     * A turn's: every file its edit tools wrote in the folder is one its snapshot reads, so `files` has what they did,
     * and none listed means they left nothing changed (an edit and its undo). Unset: some may be where Git doesn't look
     * (ignored), or it isn't known (an older server, a turn recorded before).
     */
    editsSeen?: true;
    incomplete?: boolean;
    notes?: string[];
    /** Short disclosure when external Git history (merges, pulls, rebases, branch switches, resets) was excluded. */
    setAside?: string;
    /** `branchToken`: the branch's name hides a registered value; send it (GitCommitHead) instead of the name. */
    head?: { branch?: string; sha?: string; branchToken?: string };
    /** Branch scope: the base branch and the commit this branch left it at. */
    base?: { ref: string; sha: string; refToken?: string };
    /** Branches to compare with, most recently changed first (local and remote, capped). */
    bases: string[];
    /** Beside `bases`, when a name there hides a registered value: its handle (send it as `baseToken`), else null. */
    baseTokens?: (string | null)[];
    /** What Cavvy treats as the main branch. */
    defaultBase?: string;
    defaultBaseToken?: string;
    /** Changed files not listed; `moreAtLeast` when even the count was cut short. */
    more: number;
    moreAtLeast?: boolean;
    /** A turn's: the other worktrees of the repository it worked in (TurnPlace), as they were when it ended. */
    places?: TurnPlace[];
    /** A turn's: who else in this app worked in the session's own folder while it ran: some of its files may be theirs. */
    others?: TurnOther[];
    /** Commit scope: the commit shown. */
    commit?: GitLogEntry;
    /**
     * The session's own folder's answers: whether the "session" scope has something to show (a recorded turn has
     * finished). Left out by older servers, which refuse that scope: the app then doesn't offer it.
     */
    sessionShown?: boolean;
}

/**
 * Another worktree of the session's repository that a turn worked in (it changed, or appeared, during the
 * turn): its branch against the main branch, committed or not, as the diff reader shows it there, when the
 * turn ended. Counts are missing when they couldn't be read in time.
 */
export interface TurnPlace {
    /** The worktree's folder, as `git worktree list` gives it. */
    path: string;
    /** It's the repository's main checkout, not a worktree added to it. */
    main?: true;
    branch?: string;
    /** The branch it's compared with. */
    base?: string;
    files?: number;
    added?: number;
    removed?: number;
    /** Commits on it since it left the base, or (with `from`) since the turn began. */
    commits?: number;
    /** The files with the most lines changed, the most first. `pathToken`: the name hides a registered value (GitFileDiff.pathToken). */
    top?: { path: string; change: "added" | "modified" | "deleted"; added: number; removed: number; pathToken?: string }[];
    /**
     * A worktree that was there before the turn: the commit its HEAD was at as the turn began. Its counts are of what
     * changed since then in the turn's files only, not of its whole branch (`base` is unset then).
     */
    from?: string;
    /** With `from`: the turn's files there (relative to it), for its review to show just them. Kept on the server: never sent. */
    paths?: string[];
    /**
     * With `from`: each of those files as it was when the turn began (`o`) and as the turn left it (`n`), [mode, blob],
     * kept in the session's store: its review shows them so, whatever later turns do there. Kept on the server: never sent.
     */
    frozen?: Record<string, { o?: [string, string]; n?: [string, string]; f?: string }>;
    /**
     * With `from`, where HEAD was moved there during the turn: the files the session's earlier turns left there that
     * the turn didn't change itself, each as it was when the turn ended (`n`, none when it's gone): as a move left it (a
     * switch away from the branch it was committed on took it out of the folder), or as it was. For the session's view
     * there, and for the turn after to start from. Not the turn's work: its own counts and review leave them out.
     * Kept on the server: never sent.
     */
    moved?: Record<string, { n?: [string, string] }>;
    /** With `from`: the turn's renamed files there, each to the path it had before. Kept on the server: never sent. */
    renamed?: Record<string, string>;
    /**
     * Who else in this app worked there while the turn ran (another session, or a sub-agent of one), where what the turn
     * did there can't be told from what they did (it ran a command there): some of its files may be theirs.
     */
    others?: TurnOther[];
    /** Short disclosure when external Git history in this worktree was excluded. */
    setAside?: string;
    /** Warnings for this worktree (e.g. three-way baseline conflicts or ambiguous resets). */
    notes?: string[];
    /** Where the worktree's HEAD reflog began as the turn began: for exact span slicing. Kept on the server: never sent. */
    startMark?: { gitDir: string; size: number };
    /** Where the worktree's HEAD reflog ended as the turn ended: for exact span slicing. Kept on the server: never sent. */
    endMark?: { gitDir: string; size: number };
    /** Recorded reset mode decisions (`base:theirs` -> apply/skip/ambiguous). Kept on the server: never sent. */
    resets?: Record<string, "apply" | "skip" | "ambiguous">;
}

/**
 * Who else wrote in a folder while a turn ran: `who`, the ones whose writes there can't be told from the turn's (they
 * ran commands); `files`, the files the others' edits named there (absolute), which are theirs.
 */
export interface OthersIn {
    who: TurnOther[];
    files: string[];
}

/** Another session of this app, or one of its sub-agents (`agentId`), as it was named then. */
export interface TurnOther {
    sessionId: string;
    agentId?: string;
    label: string;
}

/** A confirmation snapshot; the server rechecks the destination and HEAD before publishing. */
export interface GitPublishInfo {
    fingerprint: string;
    branch: string;
    remote: string;
    target: string;
    destination: string;
    ahead?: number;
    behind?: number;
    hasUpstream: boolean;
    base?: string;
    protected: boolean;
    defaultUnknown: boolean;
    gh: boolean;
    /** The GitHub CLI is here and only signed out: a sign-in is all that pull requests lack. */
    ghSignedOut?: boolean;
    prError?: string;
    title: string;
    body: string;
    compareUrl?: string;
    pr?: GitPrInfo;
}

/** A branch against its upstream, from what was last fetched (GitSyncInfo is read without the network). */
export interface GitSyncInfo {
    detached: boolean;
    branch?: string;
    /** "origin/main"; unset when the branch has none. */
    upstream?: string;
    ahead?: number;
    behind?: number;
    /** The upstream's branch was deleted on the remote. */
    gone?: boolean;
}

export interface GitPullResult {
    /** current: nothing to pull; pulled: fast-forwarded by `pulled` commits; diverged: commits on both sides, nothing changed. */
    result: "current" | "pulled" | "diverged";
    branch: string;
    upstream: string;
    ahead: number;
    behind: number;
    pulled?: number;
}

export interface GitBranchEntry {
    /** Local: "feature"; remote: "origin/feature". */
    name: string;
    upstream?: string;
    /** At the commit its upstream is at, as last fetched. */
    synced?: true;
    /** Last commit, ms. */
    at?: number;
    /** Checked out in this other worktree. */
    worktree?: string;
    /** That worktree's folder is gone (git lists it as prunable): git.switch removes the worktree, then switches. */
    worktreeGone?: true;
}

export interface GitBranchList {
    current?: string;
    /** The remote's main branch (origin/HEAD): "origin/main", say. */
    main?: string;
    local: GitBranchEntry[];
    remote: GitBranchEntry[];
    /** A new branch's name from the session's title (with the branch prefix), when no branch has it. */
    suggested?: string;
}

/** A repository's open pull requests (git.pullRequests). */
export interface GitPrListInfo {
    /** "owner/name" on github.com. */
    repo: string;
    prs: { number: number; title: string; branch: string; author: string; draft: boolean; fork: boolean; updatedAt?: number }[];
}

/** A pull request checked out in a worktree for a new session (git.prWorktree). */
export interface GitPrWorktree {
    path: string;
    branch: string;
    /** A worktree was already on that branch: it's used as it is. */
    reused?: boolean;
    /** The branch was there already (not checked out): it got a worktree, unchanged. */
    existing?: boolean;
    pr: { number: number; title: string; url: string; state: string };
}

export interface GitPublishRequest {
    fingerprint: string;
    action: "push" | "pr";
    confirmProtected?: boolean;
    base?: string;
    title?: string;
    body?: string;
    draft?: boolean;
}

export interface GitPrInfo {
    number: number;
    url: string;
    title: string;
    state: "open" | "draft" | "merged" | "closed";
    checks: number;
}

export interface GitCommitHead {
    branch?: string;
    /** Instead of `branch`, when its name was shown redacted (GitChangesInfo.head.branchToken). */
    branchToken?: string;
    detached: boolean;
    /** Full commit SHA, required for a detached HEAD snapshot. */
    sha?: string;
}

export interface GitCommitInfo {
    hash: string;
    subject: string;
    branch?: string;
}

export interface GitPrTextInfo {
    title: string;
    body: string;
    model: string;
}

export interface GitBranchNameInfo {
    branch: string;
    model: string;
}

export interface GitCommitMessageInfo {
    message: string;
    model: string;
}

export interface GitMethods {
    "session.changes": { params: { id: string }; result: ChangesInfo };
    /**
     * `worktree`: another worktree of the session's repository to look at (a path `session.worktrees` lists);
     * any other folder is refused. Turn scopes are the session's own folder's only.
     */
    /** `pathToken` / `baseToken`: handles from an earlier listing (GitFileDiff.pathToken, baseTokens), instead of `path` / `base`. */
    /**
     * `commit`: the commit scope's (HEAD when unset). `ignoreWhitespace`: lines that differ only in whitespace are unchanged.
     * `full`: with a path, that file's diff with every line as context (the review pane's hidden lines).
     */
    /**
     * `lines`: at most this many diff lines in the reply, the files past them `deferred` (fetched one by one as they're
     * shown). `summary`: no lines at all, only which files changed and by how much (a count, a list).
     */
    "session.gitChanges": { params: { id: string; scope: GitScope; base?: string; baseToken?: string; path?: string; pathToken?: string; turnId?: number; worktree?: string; commit?: string; ignoreWhitespace?: boolean; full?: boolean; lines?: number; summary?: boolean }; result: GitChangesInfo };
    /** The recent commits of HEAD (of `worktree`, another worktree of the session's repository), newest first. */
    "session.gitLog": { params: { id: string; worktree?: string }; result: { commits: GitLogEntry[]; more: boolean } };
    /** The worktrees of the repository the session's folder is in (none outside one), with their branch's lead on the main branch. */
    "session.worktrees": { params: { id: string }; result: SessionWorktreeInfo[] };
    /** `sessionId`: the session it's for, so the call goes to that session's machine. */
    /** The branch of the folder against its upstream, from local refs (no network). */
    "git.sync": { params: { cwd: string; sessionId?: string }; result: GitSyncInfo };
    "git.branches": { params: { cwd: string; sessionId?: string }; result: GitBranchList };
    /** The folder's uncommitted files and their counts, no lines: what a window lists before a session is there. `path`: that one file, with its lines. */
    "git.changes": { params: { cwd: string; path?: string }; result: GitChangesInfo };
    /** Fetch the branch's remote (or origin). */
    "git.fetch": { params: { cwd: string; sessionId?: string }; result: GitSyncInfo & { remote: string } };
    /** Fetch, then fast-forward only; refused while a session works in the folder. */
    "git.pull": { params: { cwd: string; sessionId?: string }; result: GitPullResult };
    /** Refused while a session works in the folder. `remote`: `branch` is a remote one (origin/x). */
    "git.switch": { params: { cwd: string; sessionId?: string; branch: string; remote?: boolean }; result: { branch: string; created?: boolean } };
    /** A new branch at HEAD, switched to. */
    "git.createBranch": { params: { cwd: string; sessionId?: string; name: string }; result: { branch: string } };
    /** The open pull requests of the folder's GitHub repository (needs gh, signed in: codes gh_missing, sign_in, not_github). */
    "git.pullRequests": { params: { cwd: string; sessionId?: string }; result: GitPrListInfo };
    /** Pull request `pr` (#123, 123 or its URL) checked out in a worktree of its own. */
    "git.prWorktree": { params: { cwd: string; sessionId?: string; pr: string }; result: GitPrWorktree };
    "session.gitPublishInfo": { params: { id: string }; result: GitPublishInfo };
    "session.gitPublish": { params: { id: string } & GitPublishRequest; result: { pr?: GitPrInfo; created?: true } };
    "session.gitPrState": { params: { id: string }; result: { pr?: GitPrInfo } };
    /** `pathTokens`: files whose names were shown redacted (GitFileDiff.pathToken), with `paths` for the rest. */
    /** `newBranch`: commit there instead, a branch made from HEAD, which then checks it out (the old branch stays where it was). */
    "session.gitCommit": { params: { id: string; paths: string[]; pathTokens?: string[]; message: string; expectedHead?: GitCommitHead; newBranch?: string }; result: GitCommitInfo };
    /** A small model's title and description for a pull request from this branch into `base`. */
    "session.gitPrText": { params: { id: string; base?: string }; result: GitPrTextInfo };
    /** A small model's branch name for `text` (what the work is), after the `worktree.branchPrefix` setting. */
    "session.gitBranchName": { params: { id: string; text: string }; result: GitBranchNameInfo };
    "session.gitCommitMessage": { params: { id: string; paths: string[]; pathTokens?: string[] }; result: GitCommitMessageInfo };
}
