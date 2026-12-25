// Projects, their worktrees, and taking a plan to one.
import type { PermissionModeId } from "./common";
import type { BrowserState } from "./devices";
import type { GitBranchNameInfo } from "./git";
import type { RunResult, StartRunParams } from "./session-list";
import type { ProjectScript } from "./terminals";

export interface ProjectInfo {
    path: string;
    name: string;
    exists: boolean;
    trusted: boolean;
    /** Configuration that trusting the folder would turn on. */
    needsTrust: string[];
    /** Nothing to turn on, but the user hasn't said they trust it: edits aren't checked for errors until they do. */
    askTrust?: boolean;
    branch?: string;
    git: boolean;
    /** The project the folder belongs to: a worktree's is its repository's main checkout, any other folder is its own. An older server doesn't say. */
    project?: string;
    /** A new session here can have a worktree of its own (session.create's `worktree`). An older server doesn't say. */
    ownWorktree?: true;
    /**
     * What that worktree starts from with nothing picked, when it isn't the folder's own commit (worktree.baseRef
     * "fresh"): origin/main, say. Said with startMode. An older server (no `project`) may start one elsewhere without
     * saying, and starts none from a branch picked (session.create's `worktree.from`).
     */
    worktreeFrom?: string;
    /** The mode a session made here starts in when none is asked for (projects.inspect and projects.trust say; an older server doesn't). */
    startMode?: PermissionModeId;
    openedAt?: number;
}

export interface WorktreeInfo {
    path: string;
    branch?: string;
    head?: string;
    detached: boolean;
    current: boolean;
    exists: boolean;
    /** Empty string means locked/prunable without a reason. */
    locked?: string;
    prunable?: string;
    /** The repository's main worktree (Git lists it first). */
    main: boolean;
    /** Inside <main worktree>/.claude/worktrees/, where Cavvy creates them and may remove them. */
    managed: boolean;
}

/** A sub-agent working in a worktree, by the paths its recent tool calls name. */
export interface WorktreeAgent {
    id: string;
    /** The session whose sub-agent it is. */
    sessionId: string;
    description: string;
    /** Waiting for an answer (a permission), not running. */
    waiting: boolean;
}

/** One of a session's repository's worktrees, as the diff reader lists them to look at. */
export interface SessionWorktreeInfo extends WorktreeInfo {
    /** The running sub-agents of the sessions loaded in the server that work in it. */
    agents?: WorktreeAgent[];
    /** What `ahead` and `behind` count from: the branch the Branch view compares with by default. */
    base?: string;
    /** Commits on its HEAD that `base` doesn't have. */
    ahead?: number;
    /** Commits on `base` that its HEAD doesn't have. */
    behind?: number;
    /** When its HEAD commit was made (ms since the epoch). */
    committedAt?: number;
}

/** Removed, or not yet: these ignored files (the first few of `total`) would be deleted with it. */
export type RemoveWorktreeResult = { removed: true } | { removed: false; ignored: string[]; total: number; confirm: string };

/** A worktree on a new branch; without `location` it goes in <main worktree>/.claude/worktrees/<folder>. */
export interface CreateWorktreeParams {
    /** A folder in the repository (any of its worktrees). */
    path: string;
    branch: string;
    /** Branch or commit to start from; the folder's HEAD when omitted. */
    base?: string;
    /** One path segment; the branch name with "/" as "-" when omitted. */
    folder?: string;
    /** An absolute path the user chose elsewhere: it mustn't exist yet, and its parent must. */
    location?: string;
    /** Run the project's setup script in the new worktree (the dialog's choice); nothing runs when it's absent. */
    setup?: boolean;
    /** The exact setup preview accepted at Create time; setup is skipped if it no longer matches. */
    setupScript?: Pick<ProjectScript, "id" | "command">;
}

export interface CreateWorktreeResult {
    path: string;
    branch: string;
    /** The setup script may start, once, from this window: scripts.run with `setup: ticket`, soon. */
    setup?: { ticket: string; script: ProjectScript };
    /** Setup was asked for but won't run, and why (the worktree was created all the same). */
    setupError?: string;
}

/** What the New worktree dialog says about the setup script. */
export interface SetupInfo {
    /** The repository's main checkout: trusting it lets the setup script run. */
    main: string;
    /** The script marked to run in each worktree created from the GUI, if any. */
    script?: ProjectScript;
    /** Trusted by the user (not only for having nothing to protect). */
    trusted: boolean;
}

/** The modes a plan can be carried out in: the plan card's Approve choices. */
export const IMPLEMENT_MODES = ["acceptEdits", "default", "auto"] as const;

export type ImplementMode = (typeof IMPLEMENT_MODES)[number];

/** A session's plan, and what the plan dialogs start from. */
export interface PlanInfo {
    /** What session.implementPlan and session.savePlan take as `toolId`. */
    id: string;
    plan: string;
    title: string;
    /** Still waiting for an answer on the plan card. */
    pending: boolean;
    cwd: string;
    /** Set when the session's folder is in a Git repository. */
    git?: {
        /** The main worktree's root: new worktrees go in <main>/.claude/worktrees/. */
        main: string;
        /** A free branch name made from the plan's title. */
        branch: string;
        /** The folder's current branch, or its commit when detached. */
        base: string;
    };
    /** Why there's no worktree to make, when there isn't. */
    notGit?: string;
    mode: ImplementMode;
    /** Why that mode was picked, in a few words. */
    modeWhy: string;
    /** Where Save plan writes by default (a free name). */
    savePath: string;
    /** The Cavvy home, the other folder (with the session's) plans may be saved in. */
    home: string;
}

export interface ImplementPlanParams {
    id: string;
    /** PlanInfo.id; the latest plan when omitted. */
    toolId?: string;
    branch: string;
    base?: string;
    folder?: string;
    mode: ImplementMode;
    /** A managed worktree an earlier attempt made (on `branch`), to start the session in instead of making one. */
    resume?: string;
}

/** The worktree, and the new session in it; `failed` when the worktree was made but the session couldn't start. */
export interface ImplementPlanResult {
    path: string;
    branch: string;
    sessionId?: string;
    failed?: { message: string; code?: string; folder?: string };
}

/** A folder the user has worked in with Claude Code or Codex in a terminal, offered as a first project. */
export interface SuggestedProject {
    path: string;
    name: string;
    /** When it was last used there. */
    at: number;
    /** The CLIs whose history has it. */
    from: string[];
}

export interface CommandInfo {
    name: string;
    description: string;
    args?: string;
    custom?: boolean;
    /** A skill (SKILL.md): runs as /name, and $name mentions it in a prompt. */
    skill?: boolean;
    /** Answered without the model (/compact, /loop): a message with attachments is refused, as they'd be lost. */
    noAttachments?: boolean;
}

export interface ProjectsMethods {
    /** The same, from Home (no session yet): the project's settings and small model. */
    "projects.suggestBranch": { params: { path: string; text: string }; result: GitBranchNameInfo };
    "projects.recent": { params: Record<string, never>; result: ProjectInfo[] };
    /** This window's browser before a session is started. No chat or worktree is created. */
    /** `server`: the folder is on that server of this machine's, so its pages open here as that server's sessions' do (lent). */
    "projects.browser": { params: { cwd: string; server?: string }; result: { id: string } };
    /**
     * The first message was sent: the window's new-session pages open in `sessionId`'s browser instead (the same
     * addresses and tab). Null when it had none. `id`: the session here that lends its browser, for a server's.
     */
    "projects.browserMove": { params: { sessionId: string; title?: string }; result: { state: BrowserState; id?: string } | null };
    "projects.inspect": { params: { path: string; home?: boolean }; result: ProjectInfo };
    /** Folders the user's Claude Code and Codex history names, newest first: a first project to offer when there are none. */
    "projects.suggested": { params: Record<string, never>; result: SuggestedProject[] };
    "projects.worktrees": { params: { path: string }; result: WorktreeInfo[] };
    /** `git worktree add -b`, with the repository's hooks off. */
    "projects.createWorktree": { params: CreateWorktreeParams; result: CreateWorktreeResult };
    /**
     * `git worktree remove` without --force, for a managed worktree; its branch is kept. `path` is any folder in
     * the repository. With ignored files in it, nothing happens until `deleteIgnored` is the `confirm` it returned.
     */
    "projects.removeWorktree": { params: { path: string; worktree: string; deleteIgnored?: string }; result: RemoveWorktreeResult };
    /**
     * Refused with "confirm_paid" for more than two paid-API models without `confirmPaid`, "needs_trust" (its
     * `folder`) when the repository's Git config needs trust, and "needs_project_trust" when the new worktrees'
     * project configuration does; nothing is created then.
     */
    "runs.start": { params: StartRunParams; result: { runId: string; results: RunResult[] } };
    "projects.trust": { params: { path: string; trust: boolean }; result: ProjectInfo };
    "projects.forget": { params: { path: string }; result: null };
    /** Put a folder first among the recent projects, without a session in it. */
    "projects.remember": { params: { path: string }; result: ProjectInfo };
    /** Uses the cwd's default provider unless given; an optional command name is checked before creating a session. */
    /** `home`: for the new-session screen, without those that need an open session. `command`: refused when a first message can't be it. */
    "commands.list": { params: { cwd: string; provider?: string; command?: string; home?: boolean }; result: CommandInfo[] };
}
