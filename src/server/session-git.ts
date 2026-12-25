// A session's review, commit and pull request actions, including the work that holds the folder busy.
import { existsSync, readFileSync } from "fs";
import { sharedLocal } from "../config/shared-local";
import { FileHistory } from "../agent/checkpoints";
import { canonical, displayPath } from "../util/files";
import type { Session } from "../agent/session";
import { worktreeSettings, type Settings } from "../config/settings";
import { isAgentBackend } from "../backends/types";
import { modelRef, type ModelInfo, type ProviderClient } from "../providers/types";
import { headBranch } from "../util/git";
import { redact } from "../util/redact";
import { RpcError } from "../util/rpc-error";
import { fileDiff, textOf as bufText } from "../git/diffs";
import { gitChanges, gitLog, replyLines } from "../git/changes";
import { GitHandles, redactedError } from "../git/handles";
import { sameFolder, sessionWorktree, sessionWorktrees } from "../git/session-worktrees";
import { applyVisiblePlaces, turnInPlace } from "../agent/turn-places";
import { readMarker } from "../git/worktrees";
import { gitPublishInfo, gitPublish, gitPrState } from "../git/publish";
import { COMMIT_MESSAGE_SYSTEM, gitCommit, gitCommitPrompt } from "../git/commit";
import { BRANCH_NAME_SYSTEM, branchName, branchPrompt, DRAFT_FAILED, gitPrPrompt, parsePrText, PR_TEXT_SYSTEM, type DraftWhat } from "../git/generate";
import { TurnSnapshots } from "../agent/turn-snapshots";
import { ownedPath, startCommit } from "../agent/worktree-owners";
import type { WorktreeClaims } from "./worktree-claims";
import type { ChangesInfo, GitChangesInfo, TurnPlace, SessionWorktreeInfo, GitCommitHead, GitCommitInfo, GitCommitMessageInfo, GitPrTextInfo, GitBranchNameInfo, GitPublishRequest, GitPrInfo, GitScope, GitLogEntry } from "./protocol";

interface SessionGitHost {
    session: Session;
    cwd: string;
    trusted(): boolean;
    settled(): boolean;
    restoring(): boolean;
    claims: Pick<WorktreeClaims, "refresh" | "owned" | "isHome" | "madeNow">;
    turnSnapshots(): TurnSnapshots | undefined;
    yieldIdleCompaction(): Promise<void>;
    branchMoved(cwd: string): void;
    prEnded(): void;
    hasModel(): boolean;
    settings(): Settings;
    ready(): Promise<void>;
    closed(): boolean;
    smallTarget(): Promise<{ model: ModelInfo; client: ProviderClient }>;
    complete(system: string, prompt: string, signal: AbortSignal, opts: { target: { model: ModelInfo; client: ProviderClient }; maxTokens?: number }): Promise<string>;
    oneOffRefused(e: unknown, target: { model: ModelInfo }, what: string): RpcError | undefined;
    failed(message: string, error: unknown): void;
}

export class SessionGit {
    constructor(private readonly host: SessionGitHost) {}

    /** Reserve this session while committing or publishing. */
    private committing = false;
    private commitDone?: Promise<unknown>;
    private commitAbort?: AbortController;

    /**
     * What git says changed in the session's folder, whoever changed it; or, with `worktree`, in another
     * worktree of its repository (only one `git worktree list` reports: never any other folder).
     */
    async review(req: { scope: GitScope; base?: string; baseToken?: string; path?: string; pathToken?: string; turnId?: number; worktree?: string; commit?: string; ignoreWhitespace?: boolean; full?: boolean; lines?: number; summary?: boolean }): Promise<GitChangesInfo> {
        const { worktree, pathToken, baseToken, lines, summary, ...rest } = req;
        let other: { real: string; gitDir: string } | undefined;
        let place: TurnPlace | undefined;
        if (worktree !== undefined) {
            const w = await sessionWorktree(this.host.cwd, worktree);
            if (!w.current) {
                // A turn of this session's in another worktree: what it recorded doing there (TurnPlace). Turns' snapshots are of its own folder.
                if (rest.scope === "last-turn") throw new RpcError("Turns are recorded for this session's own folder only.", "invalid");
                if (rest.scope === "turn") {
                    place = await TurnSnapshots.for(this.host.session, this.host.cwd)?.placeOf(rest.turnId!, (path) => sameFolder(path, w.real));
                    if (!place) throw new RpcError("That turn didn't work in this worktree.", "not_found");
                }
                other = w;
            }
        }
        // Names shown redacted come back as handles, for the folder they were listed in.
        const root = other?.real ?? this.host.cwd;
        if (pathToken !== undefined) rest.path = this.handles.resolve("path", root, pathToken);
        if (baseToken !== undefined) rest.base = this.handles.resolve("ref", root, baseToken);
        try {
            let info: GitChangesInfo;
            if (other && place?.frozen) {
                // As the turn left its files there, kept as it ended.
                info = await TurnSnapshots.for(this.host.session, this.host.cwd)!.placeDiff(place, rest.turnId!, other.real, { path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full });
            } else if (other && rest.scope === "session") {
                // What the session changed there over its turns there, transported across any merges/pulls/rebases/checkouts/resets.
                info = (await this.host.turnSnapshots()?.sessionInDiff(other, (path) => sameFolder(path, other.real), { path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full })) ?? { repo: true, scope: "session", sessionShown: true, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0 };
            } else if (other && place?.from) {
                // Live fallback when the turn's place wasn't frozen: still transports across the turn's recorded reflog range.
                info = await TurnSnapshots.for(this.host.session, this.host.cwd)!.placeFallbackDiff(place, rest.turnId!, other, { path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full });
            } else if (other && place) {
                // A worktree the turn made (no `from`): its whole branch against `place.base`.
                info = await gitChanges(other.real, { scope: "branch", base: place.base, ...(place.paths ? { only: place.paths } : {}), path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full }, undefined, { gitDir: other.gitDir });
                info = turnInPlace(info, place, rest.turnId!);
            } else if (other) {
                // A new chat's own worktree against the main branch: from the commit it was made at, as its session counts it.
                // Not one that took a branch already there (ownBranch false): that branch's earlier commits are its work too.
                const shared = rest.scope === "branch" && rest.base === undefined ? sharedLocal(other.real) : undefined;
                const since = shared && readMarker(shared.worktree)?.ownBranch !== false ? await startCommit(other) : undefined;
                info = await gitChanges(other.real, { scope: rest.scope, base: rest.base, path: rest.path, commit: rest.commit, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full, ...(since ? { since } : {}) }, undefined, { gitDir: other.gitDir });
            }
            else {
                // Its own worktree, against the main branch: from the commit it was made at, when that's later (the main
                // branch's commits not pushed yet aren't its work).
                const home = rest.scope === "branch" && rest.base === undefined ? (await this.host.claims.owned()).find((m) => m.ownBranch && this.host.claims.isHome(m.path)) : undefined;
                const since = home ? await startCommit(home.made) : undefined;
                info = await gitChanges(this.host.cwd, since ? { ...rest, since } : rest, this.host.turnSnapshots());
            }
            // Another worktree: the turns that changed files there, to pick among.
            if (other && rest.path === undefined) {
                const turns = await this.host.turnSnapshots()?.turnsIn((path) => sameFolder(path, other.real));
                if (turns?.length) info = { ...info, turns };
            }
            // A turn of a session that made worktrees lists only those (and the main checkout, shared): another's it
            // ran beside isn't its work.
            // One it made and removed since was its own as the turn ran. One that's gone and that it has no record of
            // (removed before an old session's calls were read for what they made) stays: who made it can't be told.
            if (!other && info.places?.length) {
                const made = (await this.host.claims.madeNow()).map((m) => m.path);
                info = applyVisiblePlaces(info, made.length ? (p) => p.main || ownedPath(made, p.path) || !existsSync(p.path) : undefined);
            }
            // Cut to what was asked for only as it's sent: the diff made (and kept, and shared) is the whole one.
            return this.handles.shown(rest.path === undefined ? replyLines(info, { lines, summary }) : info, root);
        } catch (e) {
            throw redactedError(e);
        }
    }

    /** HEAD's recent commits, in the session's folder or another worktree of its repository: when the review pane's commit list opens. */
    async log(worktree?: string): Promise<{ commits: GitLogEntry[]; more: boolean }> {
        const w = worktree !== undefined ? await sessionWorktree(this.host.cwd, worktree) : undefined;
        try {
            return w && !w.current ? await gitLog(w.real, { gitDir: w.gitDir }) : await gitLog(this.host.cwd);
        } catch (e) {
            throw redactedError(e);
        }
    }

    /** Names this session showed redacted in Git changes, by their handles (GitHandles). */
    readonly handles = new GitHandles();

    /** The files to commit: as named, and by handle (in the session's own folder). */
    private paths(paths: string[], tokens: string[] = []): string[] {
        return [...paths, ...tokens.map((t) => this.handles.resolve("path", this.host.cwd, t))];
    }

    /** The worktrees of the session's repository, for the diff reader to look at. */
    worktrees(): Promise<SessionWorktreeInfo[]> {
        return sessionWorktrees(this.host.cwd);
    }

    checkCommitting() {
        if (this.committing) throw new RpcError("Wait for the commit to finish before starting more work.", "busy");
        if (this.host.restoring()) throw new RpcError("Wait for the files to be restored before starting more work.", "busy");
    }

    private checkCommit(action = "committing") {
        if (!this.host.trusted()) throw new RpcError(action === "committing" ? "Trust this folder before committing: Git commits run the repository's hooks." : "Trust this folder before publishing: Git transports can run configured programs.", "needs_trust", this.host.cwd);
        if (this.host.closed()) throw new RpcError("This session was closed.", "busy");
        if (!this.host.settled()) throw new RpcError(`This session is still working. Wait for its responses, questions, shells, and tasks to finish before ${action}.`, "busy");
    }

    /** Still at work (a turn, a question, a shell, a task): its folder's branch and files mustn't change under it. */
    async working(): Promise<boolean> {
        await this.host.yieldIdleCompaction();
        return !this.host.closed() && !this.host.settled();
    }

    /** Holds the session (no turn starts) while `work` changes its folder's branch or files; the header's branch after. */
    async hold<T>(work: Promise<T>): Promise<T> {
        this.committing = true;
        this.commitDone = work;
        try {
            return await work;
        } finally {
            this.committing = false;
            this.commitDone = undefined;
            if (!this.host.closed()) this.host.claims.refresh();
        }
    }

    /** The folder's branch may have moved (engine.branchMoved): the header shows the one it's on now. */
    branchMoved() {
        if (!this.host.closed()) this.host.claims.refresh();
    }

    async commit(paths: string[], message: string, expectedHead?: GitCommitHead, pathTokens?: string[], newBranch?: string): Promise<GitCommitInfo> {
        await this.host.yieldIdleCompaction();
        this.checkCommit();
        const files = this.paths(paths, pathTokens);
        let head = expectedHead;
        if (head?.branchToken !== undefined) {
            const { branchToken, ...rest } = head;
            head = { ...rest, branch: this.handles.resolve("ref", this.host.cwd, branchToken) };
        }
        this.committing = true;
        this.commitAbort = new AbortController();
        const done = gitCommit(this.host.cwd, files, message, { expectedHead: head, signal: this.commitAbort.signal, newBranch });
        this.commitDone = done;
        try {
            const info = await done;
            // On a new branch: so is every session open in this folder.
            if (newBranch) this.host.branchMoved(this.host.cwd);
            return { ...info, subject: redact(info.subject), ...(info.branch !== undefined ? { branch: redact(info.branch) } : {}) };
        } catch (e) {
            throw redactedError(e);
        } finally {
            this.committing = false;
            this.commitDone = undefined;
            this.commitAbort = undefined;
        }
    }

    async publishInfo() {
        // ws.trusted may be implicit. git-publish audits transport config and
        // requires trustedByUser before any repository-controlled network helper.
        this.checkCommit("publishing");
        return gitPublishInfo(this.host.cwd);
    }

    /** The branch's pull request, read at most once a minute for the branch checked out then. */
    private prRead?: { at: number; branch?: string; promise: Promise<{ pr?: GitPrInfo }> };
    prState() {
        if (!this.host.trusted() || this.host.closed()) return Promise.resolve({});
        // The branch checked out now, from the HEAD file (a terminal's checkout may not have reached the header yet).
        // When that can't say (a reftable repository, say), nothing read before is trusted.
        const branch = headBranch(this.host.cwd);
        if (branch === undefined || !this.prRead || Date.now() - this.prRead.at >= 60_000 || this.prRead.branch !== branch) {
            const read = {
                at: Date.now(),
                branch,
                promise: gitPrState(this.host.cwd).then((pr) => {
                    // Another branch checked out while it was read: it may be that one's, so it isn't kept.
                    if (headBranch(this.host.cwd) !== branch && this.prRead === read) this.prRead = undefined;
                    // Merged or closed: with auto-settle on, the session is done with (engine.ts prEnded).
                    if ((pr?.state === "merged" || pr?.state === "closed") && !this.host.closed()) this.host.prEnded();
                    return { pr };
                }),
            };
            this.prRead = read;
        }
        return this.prRead.promise;
    }

    async publish(request: GitPublishRequest) {
        await this.host.yieldIdleCompaction();
        this.checkCommit("publishing");
        this.committing = true;
        this.commitAbort = new AbortController();
        const branch = headBranch(this.host.cwd);
        const done = gitPublish(this.host.cwd, request, this.commitAbort.signal);
        this.commitDone = done;
        try {
            const result = await done;
            // Kept for the branch it was published from, unless another was checked out meanwhile (its PR is then
            // looked up for whichever that is).
            this.prRead = branch !== undefined && headBranch(this.host.cwd) === branch ? { at: Date.now(), branch, promise: Promise.resolve(result) } : undefined;
            return result;
        } finally {
            this.committing = false;
            this.commitDone = undefined;
            this.commitAbort = undefined;
        }
    }

    async commitMessage(paths: string[], pathTokens?: string[]): Promise<GitCommitMessageInfo> {
        await this.host.ready();
        this.checkCommit();
        const files = this.paths(paths, pathTokens);
        const target = await this.draftTarget("generate messages");
        // The prompt redacts what it shows the model, names included.
        const prompt = await gitCommitPrompt(this.host.cwd, files).catch((e) => { throw redactedError(e); });
        const message = await this.draft(target, "generate messages", COMMIT_MESSAGE_SYSTEM, prompt, 30_000);
        if (!message.trim()) throw new RpcError(DRAFT_FAILED["generate messages"]);
        return { message, model: modelRef(target.model) };
    }

    /**
     * The model that drafts git text, as titles pick theirs (smallTarget): the small model set in Settings on whichever
     * provider, else the session's provider's small default, else the session's own model. Only with none of those is
     * there nothing to ask.
     */
    private async draftTarget(what: DraftWhat): Promise<{ model: ModelInfo; client: ProviderClient }> {
        if (!this.host.hasModel() && !this.host.settings().smallModel) throw new RpcError(`Set a small model in Settings to ${what}.`, "no_model");
        try {
            return await this.host.smallTarget();
        } catch {
            // Only a session without a model gets here (a set small model whose provider is gone falls back to it).
            throw new RpcError(`Set a small model in Settings to ${what}.`, "no_model");
        }
    }

    /**
     * A git draft on `target`. A CLI starts a process of its own for it, so it gets longer. The provider's own failure
     * (a timeout, "aborted", an HTTP error) is logged; the user is told only that there's no draft.
     */
    private async draft(target: { model: ModelInfo; client: ProviderClient }, what: DraftWhat, system: string, prompt: string, ms: number, maxTokens?: number): Promise<string> {
        try {
            return await this.host.complete(system, prompt, AbortSignal.timeout(isAgentBackend(target.client) ? Math.max(ms, 60_000) : ms), { target, ...(maxTokens ? { maxTokens } : {}) });
        } catch (e) {
            const refused = this.host.oneOffRefused(e, target, what);
            if (refused) throw refused;
            this.host.failed(`session ${this.host.session.meta.id}: couldn't ${what}: ${(e as Error)?.message ?? e}`, e);
            throw new RpcError(DRAFT_FAILED[what], "draft_failed");
        }
    }

    /** A pull request's title and description into `base`, from this branch's commits and diff and the repository's template. */
    async prText(base?: string): Promise<GitPrTextInfo> {
        await this.host.ready();
        this.checkCommit("publishing");
        const target = await this.draftTarget("generate pull request text");
        const prompt = await gitPrPrompt(this.host.cwd, base).catch((e) => { throw redactedError(e); });
        const reply = await this.draft(target, "generate pull request text", PR_TEXT_SYSTEM, prompt, 60_000, 2048);
        const text = parsePrText(reply);
        if (!text) throw new RpcError(DRAFT_FAILED["generate pull request text"]);
        return { ...text, model: modelRef(target.model) };
    }

    /** A branch name for `text`, after the worktree.branchPrefix setting. */
    async branchName(text: string): Promise<GitBranchNameInfo> {
        await this.host.ready();
        if (!text.trim()) throw new RpcError("Write a commit message first.", "invalid");
        const target = await this.draftTarget("suggest branch names");
        const reply = await this.draft(target, "suggest branch names", BRANCH_NAME_SYSTEM, branchPrompt(text), 30_000, 100);
        const branch = branchName(reply, worktreeSettings(this.host.settings()).branchPrefix);
        if (!branch) throw new RpcError(DRAFT_FAILED["suggest branch names"]);
        return { branch, model: modelRef(target.model) };
    }

    changes(): ChangesInfo {
        const history = FileHistory.for(this.host.session);
        if (!history) return { files: [], added: 0, removed: 0, tracked: false };
        const root = canonical(this.host.cwd);
        const files = [];
        let added = 0;
        let removed = 0;
        for (const o of history.originals()) {
            const rel = displayPath(o.path, root);
            if (o.skipped) {
                files.push({ path: rel, status: "modified" as const, added: 0, removed: 0, hunks: [], note: `No saved copy (${o.skipped})` });
                continue;
            }
            const beforeBuf = o.hash ? history.savedCopy(o.hash) : null;
            if (o.hash && !beforeBuf) {
                files.push({ path: rel, status: "modified" as const, added: 0, removed: 0, hunks: [], note: "The saved copy is missing" });
                continue;
            }
            let afterBuf: Buffer | null = null;
            try {
                afterBuf = existsSync(o.path) ? readFileSync(o.path) : null;
            } catch {
                afterBuf = null;
            }
            if (beforeBuf === null && afterBuf === null) continue;
            if (beforeBuf && afterBuf && beforeBuf.equals(afterBuf)) continue;
            const before = beforeBuf === null ? null : bufText(beforeBuf);
            const after = afterBuf === null ? null : bufText(afterBuf);
            if (before === undefined || after === undefined) {
                files.push({ path: rel, status: beforeBuf === null ? ("added" as const) : afterBuf === null ? ("deleted" as const) : ("modified" as const), added: 0, removed: 0, hunks: [], note: "Binary file" });
                continue;
            }
            const d = fileDiff(rel, before === null ? null : redact(before), after === null ? null : redact(after));
            added += d.added;
            removed += d.removed;
            files.push(d);
        }
        files.sort((a, b) => a.path.localeCompare(b.path));
        return { files, added, removed, tracked: true };
    }

    get busy() {
        return this.committing;
    }

    get pending() {
        return this.commitDone;
    }

    dispose() {
        this.commitAbort?.abort();
    }
}
