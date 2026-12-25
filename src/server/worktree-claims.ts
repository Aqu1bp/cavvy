// Which worktrees the session made, works in, and counts as its own.
import { realpathSync } from "fs";
import { basename, dirname } from "path";
import { writesOf } from "../agent/reach";
import type { Session } from "../agent/session";
import type { TurnSnapshots } from "../agent/turn-snapshots";
import { callText, claim, detachedOfItsOwn, lastMoved, MADE_SLACK_MS, madeByHow, madeBySession, madeWorktrees, onBranchOfItsOwn, ownedPath, sameMade, worktreeNow, type CallWindow, type MadeRank, type MadeWorktree } from "../agent/worktree-owners";
import { DECLINED } from "../backends/claude-items";
import { sameFolder, workingWorktree } from "../git/session-worktrees";
import { excludeManagedWorktrees, mainCheckoutOf } from "../git/worktrees";
import type { ToolCallPart } from "../providers/types";
import type { ToolResult } from "../tools/types";
import { isInside } from "../util/files";
import { gitBranch } from "../util/git";
import { runsAgent } from "./history";
import type { AgentRun, Block, SessionState, ToolBlock, Turn, WorkingIn } from "./protocol";

type Places = Pick<SessionState, "workingIn" | "workedIn" | "ownBranch" | "branch">;

export interface WorktreeHost {
    session: Pick<Session, "meta" | "path" | "made" | "madeScanned" | "addMade" | "dropMade" | "setMadeScanned" | "workdir" | "setWorkdir">;
    cwd: string;
    absent: boolean;
    state(): Places;
    setState(patch: Partial<Places>): void;
    snapshots(): Pick<TurnSnapshots, "workedIn" | "sessionIn" | "sessionShown"> | undefined;
    earlierBuilt(): Promise<void> | undefined;
    toolEndedAt(id: string): number | undefined;
    visitCalls(covers: (turn: Pick<Turn, "startedAt" | "endedAt">) => boolean, earliest: number, take: (blocks: readonly Block[], start?: number, end?: number) => void): boolean;
    turns(): readonly Turn[];
    agents(): readonly AgentRun[];
    related(id: string): boolean;
    sessionHere(id: string, folder: string): Promise<boolean>;
    claimed(): void;
}

export class WorktreeClaims {
    private readonly session: WorktreeHost["session"];

    constructor(private readonly host: WorktreeHost) {
        this.session = host.session;
        // The worktree the agent moved to, if it's still one.
        this.current = this.session.workdir ? this.worktreeAt(this.session.workdir) : undefined;
    }

    private closed = false;

    dispose() {
        // A late check of the branches no longer has a header to update.
        this.closed = true;
    }

    open() {
        // Where the session's latest work is: read once the view is up, after the worktrees its old calls made (backfillMade).
        if (!this.host.absent) queueMicrotask(() => void this.backfillMade().finally(() => (void this.claimMade(), this.updateWorkedIn())));
    }

    /**
     * The other worktree the session's latest work is in (SessionState.workedIn), as it is now; undefined once it's gone,
     * and while the agent works in another one (it moved there after: the header names that one).
     */
    /** `ownBranch`: SessionState.ownBranch. */
    async workedIn(): Promise<{ worked?: WorkingIn; ownBranch?: true }> {
        try {
            // Where it made worktrees, only those are its own: another's there (its turns ran as that one worked) isn't.
            const all = await this.owned();
            // The one it works in itself (a new chat's own worktree) isn't another worktree. Its branch stands for its work
            // only until a turn of its has ended: from then it's This session that's counted, as everywhere (what its
            // turns wrote; a branch also holds what a merge brought in, and what was committed on it by hand).
            const isHome = (m: { path: string }) => this.isHome(m.path);
            const snapshots = this.host.snapshots();
            const home = !snapshots?.sessionShown() && all.some((m) => m.ownBranch && isHome(m)) ? { ownBranch: true as const } : {};
            const made = all.filter((m) => !isHome(m));
            const owned = made.map((m) => m.path);
            // Where no turn recorded its work: the one on a branch of its own that last moved.
            const ownBranch = made.filter((m) => m.ownBranch);
            let latest: string | undefined;
            if (ownBranch.length) {
                const moved = await Promise.all(ownBranch.map((m) => lastMoved(m.made)));
                latest = ownBranch[moved.indexOf(Math.max(...moved))]!.path;
            }
            // Once it's made one (even one removed since), only those it made count.
            const path = await snapshots?.workedIn((await this.madeNow()).length ? { has: (p) => ownedPath(owned, p), latest } : undefined);
            if (path === undefined || this.closed) return home;
            // One it made, as git's files for it have it (no git run): what the session's turns changed there, or its
            // branch counted whole (owned) where it's of its own and no turn recorded work there (a session from before
            // turns did). Another, as `git worktree list` has it.
            const mine = made.find((m) => ownedPath([m.made.path], path));
            const whole = mine?.ownBranch && !(await snapshots?.sessionIn((p) => sameFolder(p, mine.made.path)));
            const w = mine ? { ...mine.now, ...(whole ? { owned: true as const } : {}) } : this.worktreeAt(path);
            return { worked: w && (!this.workingIn || this.workingIn.path === w.path) ? w : undefined, ...home };
        } catch {
            return {};
        }
    }

    /**
     * The worktrees the session made (noteMade, backfillMade) that are still there, as they were made: its own, each as
     * it is now. Not one whose folder was deleted (git lists it till it's pruned), or is another's now.
     */
    async owned(): Promise<{ path: string; made: MadeWorktree; now: WorkingIn; ownBranch: boolean }[]> {
        if (!this.session.made.length) return [];
        const made = await madeWorktrees(this.host.cwd).catch((): MadeWorktree[] => []);
        const kept = await this.madeNow();
        const mine = made.filter((w) => kept.some((m) => sameMade(m, w)));
        const now = await Promise.all(mine.map(worktreeNow));
        // On no branch, only the one it works in itself (a new chat's own starts so): another made so is to look at a commit.
        const own = await Promise.all(mine.map((w, i) => (now[i]?.branch ? onBranchOfItsOwn(w, now[i]!.branch!) : now[i]?.head && this.isHome(w.path) ? detachedOfItsOwn(w, now[i]!.head!) : false)));
        return mine.flatMap((w, i) => (now[i] ? [{ path: w.path, made: w, now: now[i]!, ownBranch: own[i]! }] : []));
    }

    /** The worktree at `path` is where the session itself works (a new chat's own), not another it made. */
    isHome(path: string): boolean {
        const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
        return isInside(this.host.cwd, path) || isInside(real(this.host.cwd), real(path));
    }

    /**
     * A call of the session's (or a sub-agent's) ended: the worktrees made while it ran that it names are the session's
     * (worktree-owners.ts), kept with it. Read from git's folder for them (no git run), again only once one was added.
     */
    noteMade(call: ToolCallPart, result: ToolResult, durationMs: number, block: ToolBlock | undefined) {
        // One refused never ran. One that ran: from when it began (after any question about it: its block's start is
        // then), as its duration says (some backends count the wait for an answer in it).
        if (block?.status === "denied" || (result.isError && DECLINED.test(result.content.slice(0, 500)))) return;
        const end = Date.now();
        const start = Math.max(end - (Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0), Math.min(block?.startedAt ?? 0, end));
        const noted = madeWorktrees(this.host.cwd).then(async (made) => {
            if (this.closed) return;
            const fresh = made.filter((w) => !this.session.made.some((m) => sameMade(m, w)));
            if (!fresh.length) return;
            const mine = await this.notAnothers(madeByHow(fresh, [{ start, end, text: () => callText(call.input, result.content), asked: () => callText(call.input, undefined) }]));
            if (this.closed) return;
            for (const w of mine) this.session.addMade(w.path, w.at);
            if (mine.length) void this.claimMade();
            // Where its work is may be there now (no git run while it has one it made: the turn's end looks at the rest).
            if (mine.length) void this.owned().then((o) => o.length && this.updateWorkedIn());
        }, () => undefined);
        this.noting.add(noted);
        void noted.then(() => this.noting.delete(noted));
    }

    /** Calls that ended and are still being matched with the worktrees made while they ran (noteMade). */
    private noting = new Set<Promise<void>>();

    /** The worktrees it made since `since` (ms), once every call that has ended is matched (AgentHost.madeSince). */
    async madeSince(since: number): Promise<string[]> {
        await Promise.all([...this.noting]);
        return (await this.madeNow()).filter((m) => m.at >= since - MADE_SLACK_MS).map((m) => m.path);
    }

    /**
     * Once, for a session from before worktrees were recorded as they were made (noteMade): its saved calls matched with
     * the worktrees made while they ran, the same way. Only turns that ran as one was made are read; nothing's written
     * for a session none was made during.
     */
    private async backfillMade() {
        if (this.session.madeScanned || this.closed) return;
        const made = await madeWorktrees(this.host.cwd).catch((): MadeWorktree[] => []);
        if (this.closed || this.session.madeScanned) return;
        // Made since it was: a fork's copied calls (from before) don't make it the fork's.
        const todo = made.filter((w) => w.at >= this.session.meta.createdAt && !this.session.made.some((m) => sameMade(m, w)));
        if (!todo.length) return;
        // Built from its logs: its earlier turns are built after the latest (buildEarlier).
        await this.host.earlierBuilt();
        if (this.closed) return;
        const earliest = Math.min(...todo.map((w) => w.at));
        const covers = (t: { startedAt?: number; endedAt?: number }) => t.startedAt !== undefined && todo.some((w) => w.at >= t.startedAt! - MADE_SLACK_MS && w.at <= (t.endedAt ?? Date.now()) + MADE_SLACK_MS);
        const calls: CallWindow[] = [];
        const take = (blocks: readonly Block[], turnStart: number | undefined, turnEnd: number | undefined) => {
            for (const b of blocks) {
                // Not a call from before it was made (a fork's, copied), nor one refused.
                if (b.t !== "tool" || b.status === "denied" || (b.startedAt !== undefined && b.startedAt < this.session.meta.createdAt)) continue;
                // As it ran (noteMade): from its start, or (built again from the logs: none) its end in the GUI log, for
                // its duration; else (that log not read) its turn's.
                const ended = b.startedAt === undefined ? this.host.toolEndedAt(b.id) : undefined;
                const start = b.startedAt ?? (ended !== undefined && b.durationMs !== undefined ? ended - b.durationMs : turnStart);
                if (start === undefined) continue;
                const end = b.startedAt === undefined && ended === undefined ? (turnEnd ?? start) : b.durationMs !== undefined ? start + b.durationMs : (turnEnd ?? start);
                calls.push({ start, end, text: () => callText(b.input, [b.title, b.summary, b.output].filter(Boolean).join("\n")), asked: () => callText(b.input, undefined) });
            }
        };
        if (!this.host.visitCalls(covers, earliest - MADE_SLACK_MS, take)) return;
        if (this.closed) return;
        const mine = await this.notAnothers(madeByHow(todo, calls));
        if (this.closed) return;
        for (const w of mine) this.session.addMade(w.path, w.at);
        this.session.setMadeScanned();
    }

    /** The worktrees it made that say so themselves by now (claimMade), by their entry, when they were made and how sure. */
    private claimed = new Set<string>();
    /** How much its calls say it made each one (by folder and when; MadeRank). Not kept over a restart: its note is. */
    private madeRank = new Map<string, MadeRank>();

    /**
     * Each worktree the session made says it's this session's (worktree-owners.ts claim), once: another session's turn
     * that works there then counts only what its own edits wrote (anothersWorktrees). Not one from before a fork: the
     * original's.
     */
    async claimMade() {
        if (!this.session.made.length) return;
        const forked = this.session.meta.forkOf?.at;
        const made = await madeWorktrees(this.host.cwd).catch((): MadeWorktree[] => []);
        for (const w of made) {
            const rank = this.madeRank.get(`${w.path}\0${w.at}`) ?? 1;
            const key = `${w.gitDir}\0${w.at}\0${rank}`;
            if (this.claimed.has(key) || (forked !== undefined && w.at < forked) || !this.session.made.some((m) => sameMade(m, w))) continue;
            this.claimed.add(key);
            // A session that had taken it for its own (it printed its name) shows where its work is again.
            if (await claim(w.gitDir, this.session.meta.id, rank, this.keptIn)) this.host.claimed();
        }
    }

    /** Another session's worktree says whose it is now: where this one's work is, read again. */
    ownershipChanged() {
        if (this.session.made.length) this.updateWorkedIn();
    }

    /**
     * The worktrees it made, but those that say another session did (one whose calls said so as much or more: it asked
     * for it by name, where this session's only printed it): what counts as its own. Such a one is off its record for
     * good, so it isn't its own again once it's removed. One that's gone stays its own, as it was.
     */
    async madeNow(): Promise<{ path: string; at: number }[]> {
        if (!this.session.made.length) return [];
        const there = await madeWorktrees(this.host.cwd).catch((): MadeWorktree[] => []);
        const out: { path: string; at: number }[] = [];
        for (const m of [...this.session.made]) {
            const w = there.find((x) => sameMade(m, x));
            if (!w || !(await this.madeByAnother(w.gitDir, this.madeRank.get(`${m.path}\0${m.at}`)))) out.push(m);
            else this.session.dropMade(m.path, m.at);
        }
        return out;
    }

    /** Of `places` (worktrees), the folders of those another session made: not this one, its side chat, or the session it's a side chat of. */
    async anothersWorktrees(places: readonly { path: string; gitDir: string }[]): Promise<Set<string>> {
        const own = (await this.madeNow()).map((m) => m.path);
        const out = new Set<string>();
        await Promise.all(places.map(async (p) => {
            if (!ownedPath(own, p.path) && (await this.madeByAnother(p.gitDir))) out.add(p.path);
        }));
        return out;
    }

    /** The folder the session's file is kept in, by name: what its worktrees' notes say (claim), and where a note that names none is looked for. */
    private get keptIn(): string {
        return basename(dirname(this.session.path));
    }

    /**
     * The worktree whose entry is `gitDir` says another session made it; `rank`: how much this one's calls say it did.
     * Not a session this Cavvy home doesn't have (deleted, or another home's): its note counts as none, so what a
     * command does there is listed, as where no session made the worktree.
     */
    private async madeByAnother(gitDir: string, rank: MadeRank | 0 = 0): Promise<boolean> {
        const by = await madeBySession(gitDir);
        if (by === undefined || by.id === this.session.meta.id || this.host.related(by.id)) return false;
        if (!(await this.host.sessionHere(by.id, by.keptIn ?? this.keptIn))) return false;
        // The first keeps it, unless this one's calls say more (it asked for it, where the other only printed its name).
        return by.rank >= rank;
    }

    /**
     * Of worktrees made as one of its calls ran and named by it (madeBy), those no other session made first: a call that
     * ran as another session made one, and names it (a message about it, a long command), didn't make it.
     */
    private async notAnothers(made: { made: MadeWorktree; rank: MadeRank }[]): Promise<MadeWorktree[]> {
        const theirs = await Promise.all(made.map((m) => this.madeByAnother(m.made.gitDir, m.rank)));
        const mine = made.filter((_, i) => !theirs[i]);
        for (const m of mine) this.madeRank.set(`${m.made.path}\0${m.made.at}`, m.rank);
        return mine.map((m) => m.made);
    }

    /** Asked again since: an earlier answer is let go. */
    private workedInAsked = 0;
    /**
     * The worktree at `path` was made for it (a new chat's own, recorded once it's started): counted as its own from
     * now, not once a turn ends, though it was looked for as it started.
     */
    addOwnWorktree(path: string, at: number) {
        this.session.addMade(path, at);
        this.madeRank.set(`${path}\0${at}`, 3);
        void this.claimMade();
        this.updateWorkedIn();
    }

    /** SessionState.workedIn read again (as the header shows the branches), set once it's known. */
    updateWorkedIn() {
        const asked = ++this.workedInAsked;
        void this.workedIn().then(({ worked, ownBranch }) => {
            if (asked !== this.workedInAsked || this.closed || !this.host.state()) return;
            if (JSON.stringify(worked) !== JSON.stringify(this.host.state().workedIn)) this.host.setState({ workedIn: worked });
            if (ownBranch !== this.host.state().ownBranch) this.host.setState({ ownBranch });
        });
    }

    /** The other worktree the agent works in (SessionState.workingIn), as last shown. */
    private current?: WorkingIn;

    get workingIn() {
        return this.current;
    }

    refresh(checkFolder = false) {
        this.showWorkingIn(checkFolder && this.workingIn ? this.worktreeAt(this.workingIn.path) : this.workingIn);
    }

    /**
     * Where this session's calls, and its sub-agents', may have written since `since` (Date.now()), by the calls that
     * ran at some point since then (writesOf): another session's turn says so when it's where that turn worked too.
     */
    writesSince(since: number, until = Infinity): { own: { files: string[]; named: string[] }; agents: { id: string; label: string; files: string[]; named: string[] }[] } {
        // Running at some point since then: begun since, still running, or ended since (a long command begun before).
        const ran = (b: Block): b is ToolBlock => b.t === "tool" && b.startedAt !== undefined && b.startedAt <= until && (b.status === "running" || ((b.status === "ok" || b.status === "error") && (b.startedAt >= since || (b.durationMs !== undefined && b.startedAt + b.durationMs >= since))));
        const own = { files: [] as string[], named: [] as string[] };
        const here = this.workingIn?.path ?? this.host.cwd;
        const turns = this.host.turns();
        for (let i = turns.length - 1; i >= 0; i--) {
            const t = turns[i]!;
            // Turns end in order: one that ended before then, and those before it, ran nothing since.
            if (t.endedAt !== undefined && t.endedAt < since) break;
            // A sub-agent's call is its work, counted from its own steps.
            for (const b of t.blocks) {
                if (!ran(b) || runsAgent(b.name)) continue;
                const w = writesOf(b, here);
                own.files.push(...w.files);
                own.named.push(...w.named);
            }
        }
        const agents: { id: string; label: string; files: string[]; named: string[] }[] = [];
        for (const a of this.host.agents()) {
            if (a.replayed || (a.endedAt !== undefined && a.endedAt < since)) continue;
            const w = a.blocks.map((b) => (ran(b) ? writesOf(b) : { files: [], named: [] }));
            const files = w.flatMap((x) => x.files), named = w.flatMap((x) => x.named);
            if (files.length || named.length) agents.push({ id: a.id, label: a.description || "Sub-agent", files, named });
        }
        return { own, agents };
    }

    /** The folders the session is open in: its own, and the worktree its agent works in, if it moved to one. */
    get folders(): string[] {
        return this.workingIn ? [this.host.cwd, this.workingIn.path] : [this.host.cwd];
    }
    /** The folder the agent last said it works in (AgentEvent cwd): Claude Code says so at each turn's start. */
    private reportedCwd?: string;

    /**
     * The other worktree of the session's repository `folder` is in, as the header shows it; undefined for the session's own.
     * `exclude`: one in .claude/worktrees (where Claude Code's EnterWorktree makes them) is kept out of the main checkout's
     * changes, as Cavvy's own are; other sessions there would list it as a new file.
     */
    private worktreeAt(folder: string, o: { exclude?: boolean } = {}): WorkingIn | undefined {
        if (folder === this.host.cwd) return undefined;
        const w = workingWorktree(this.host.cwd, folder);
        if (w?.managed && o.exclude) {
            try {
                excludeManagedWorktrees(mainCheckoutOf(this.host.cwd));
            } catch {
                // Not excluded: it shows as a new folder there, as before.
            }
        }
        return w && { path: w.path, ...(w.branch ? { branch: w.branch } : {}), ...(w.detached && w.head ? { head: w.head } : {}) };
    }

    /** The agent works in `cwd` now: in another worktree of the session's repository, or not. Only a change is looked into. */
    followCwd(cwd: string) {
        if (cwd === this.reportedCwd) return;
        this.reportedCwd = cwd;
        this.showWorkingIn(this.worktreeAt(cwd, { exclude: true }));
    }

    /** The worktree the agent works in (none: the session's own folder), kept with the session, and the branches the header shows. */
    private showWorkingIn(w: WorkingIn | undefined) {
        // Its folder gone, where its agent works can't be read: it stays as it was saved.
        if (this.closed || this.host.absent) return;
        this.current = w;
        this.session.setWorkdir(w?.path);
        const patch: Partial<Places> = {};
        if (JSON.stringify(w) !== JSON.stringify(this.host.state().workingIn)) patch.workingIn = w;
        const branch = gitBranch(this.host.cwd);
        if (branch !== this.host.state().branch) patch.branch = branch;
        if (Object.keys(patch).length) this.host.setState(patch);
        this.updateWorkedIn();
    }
}
