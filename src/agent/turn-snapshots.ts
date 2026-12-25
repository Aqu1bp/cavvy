// Raw working-tree snapshots, independent of edit tools and backend history.
// Version 2 journal (reads version 1 too): one complete turn record per line, later records replace
// earlier ones with the same checkpoint id. A turn's objects belong to this session: what was read from the
// repository's (as an alternate) is copied in when the turn ends. The only repository writes are the folder watch's
// short-lived sync markers in .git (stat-worker.ts); no filters, hooks, or network access are used.

import { appendFileSync, chmodSync, lstatSync, readFileSync, realpathSync } from "fs";
import { lstat, readFile, readlink } from "fs/promises";
import { dirname, isAbsolute, join, relative } from "path";
import { FileHistory, MAX_SNAPSHOT_BYTES } from "./checkpoints";
import { canonical } from "../util/files";
import type { Session } from "./session";
import { blobs, git, gitChanges, gitEnvironment, readRegular, render, WorkTree, type Change, type Entry } from "../git/changes";
import { gitArgv } from "../util/git";
import { coalesce, type Slot } from "../util/coalesce";
import type { GitChangesInfo, GitScope, OthersIn, TurnPlace } from "../server/protocol";
import { changedSince, eachLimited, madeAt, folderReflogMark, holderOf, MAX_PLACES, isConflictNote, NOTE_UNFINISHED_MERGE, NOTE_UNFINISHED_REBASE, NOTE_UNREAD, noteConflict, placeBaselines, rebaseUnderWay, reflogMark, type PriorFiles, type ReflogMark, movedSince, reachedPlaces, sessionInPlace, summarize, THERE, token, transportedPlaceDiff, turnInPlace, UNKNOWN, WorktreeChecks, type Checked, type Worktree } from "./turn-places";
import { classifyReflogMoves, diffTreeEntries, rebaseLeftOpen, readReflogEntries, sameEntry, setAsideLine, type Merging, type MoveKind, type ReflogEntry, type ResetDecision } from "./turn-baseline";
import { redact } from "../util/redact";
import { SnapshotRepository, NESTED, stood, OID, safePath, pathMap, own, worktreeListOf, hasReflogTracking } from "./snapshot-paths";
import { SnapshotStore } from "./snapshot-store";
import { SnapshotCapture, settlesBy, END_BUDGET_MS, type CaptureOptions } from "./snapshot-capture";
import { TurnSpan } from "./turn-span";
import { type TurnCapture, type SnapshotTurn, type Kept, type OwnFile, type TurnOwn, type Stops, type Stuck, MAX_UNMERGED, validMoved, readTurn } from "./turn-record";
import { TurnsView, overridden, type Listed } from "./turns-view";

export { openReaderCount, MAX_SNAPSHOT_STORE_BYTES } from "./snapshot-store";
export { storedAsIsIn, asIsRoots } from "./snapshot-capture";

/** Paths a turn reached that are kept (TurnSnapshots.reach): past this many, the rest go unseen. */
const MAX_REACHED = 20_000;
/** A turn's edited files not in its list, looked up in its trees (readAll): past this many, whether it read them isn't said. */
const EDITS_LOOKED_UP = 200;

/**
 * What a finished turn's captures left out, with why. A file that stands as it did when the turn began (a database dump
 * beside the code) is no part of what the turn did: nothing of it is said. A nested repository's folder looks the same
 * whatever is done inside it: said, but as no `gap` in the turn's own answer.
 */
function leftOut(turn: Pick<SnapshotTurn, "start" | "end">): { path: string; reason: string; gap: boolean }[] {
    if (!turn.end) return [];
    return Object.entries({ ...turn.start.skipped, ...turn.end.skipped })
        .map(([path, reason]) => ({ path, reason, gap: !stood(turn.start, turn.end!, path) }))
        .filter((o) => o.gap || o.reason === NESTED);
}

/** What an unfinished merge or rebase leaves to say of a turn: its captures were taken all the same. */
const STOP_NOTES: string[] = [NOTE_UNFINISHED_MERGE, NOTE_UNFINISHED_REBASE];

/** The capture itself fell short (out of time, an error), whatever files it left out. */
const fellShort = (c: TurnCapture) => c.incomplete && (!c.tree || !Object.keys(c.skipped).length || c.notes.some((n) => !STOP_NOTES.includes(n) && !isConflictNote(n)));

/** Whether a turn's answer may lack something it did. */
const partial = (turn: Pick<SnapshotTurn, "start" | "end">) => fellShort(turn.start) || !turn.end || fellShort(turn.end) || leftOut(turn).some((o) => o.gap);

/**
 * What a turn begins with of the merge or rebase the turn before it left stopped: where that's still under way as it
 * begins (`under`: the commit being merged then; `rebasing`: a rebase is). The files Git couldn't merge are all those
 * since it stopped: one settled and staged in a turn between is no longer in Git's list, and is the stop's still.
 */
function stopsCarried(before: SnapshotTurn | undefined, under: string | undefined, rebasing: boolean, unmerged?: readonly string[], asLeft = false): Pick<SnapshotTurn, "mergeAtStart" | "rebaseAtStart" | "stuckAtStart"> {
    // A turn that begins where the one before ended (open) begins with whatever that one left stopped, whatever has
    // become of it since: what ended it is this turn's.
    if (asLeft) [under, rebasing, unmerged] = [before?.merging?.with, !!before && (!!before.rebasing || !!(before.rebaseAtStart && !before.concludes)), undefined];
    const all = (...lists: (readonly string[] | undefined)[]) => [...new Set(lists.flatMap((l) => l ?? []))].slice(0, MAX_UNMERGED);
    const merging = before?.merging && under === before.merging.with ? before.merging : undefined;
    const same = merging && before!.mergeAtStart?.with === merging.with ? before!.mergeAtStart : undefined;
    const stopped = before && (before.rebasing || (before.rebaseAtStart && !before.concludes)) && rebasing;
    // The files in conflict it left (one cut short: was left), less those settled since (`unmerged`: Git's list as this one begins).
    const was = before?.stuck ? { ...before.stuck, turn: before.id } : before && !before.end ? before.stuckAtStart : undefined;
    const paths = was?.paths.filter((p) => !unmerged || unmerged.includes(p)) ?? [];
    return {
        ...(merging ? { mergeAtStart: { head: merging.head, with: merging.with, unmerged: all(same?.unmerged, merging.unmerged), since: merging.since ?? before!.id } } : {}),
        ...(stopped ? { rebaseAtStart: { since: before!.rebaseAtStart?.since ?? before!.id, unmerged: all(before!.rebaseAtStart?.unmerged, before!.rebasing?.unmerged) } } : {}),
        // (Whatever became of the merge or rebase since: a file is taken so only while it's still as that turn left it.)
        ...(was && paths.length ? { stuckAtStart: { ...was, paths } } : {}),
    };
}

/** A turn's answer as asked for: `made`, versions worked out for it that aren't stored (it couldn't be kept). */
interface Answer { own: TurnOwn; made?: Map<string, Buffer>; unread?: boolean }
/** What a turn's closing capture found under way in its folder (readStops). `quit`: nothing, but files still in conflict. */
interface StopsRead { merge?: { mtimeMs: number; under?: Merging }; rebase?: { mtimeMs: number; stopped?: string; unmerged?: string[]; on?: string }; stuck?: Stuck; quit?: true; moved?: ReflogEntry[] }

/** Whether a file is one other sessions' edits wrote during any of these turns (SnapshotTurn.notOurs). */
const theirsIn = (run: readonly SnapshotTurn[], path: string) => run.some((t) => t.notOurs?.includes(path));

/** The one commit a merge under way in `gitDir` is merging (MERGE_HEAD), if there is one (not several). */
async function mergeHeadOf(gitDir: string): Promise<string | undefined> {
    const text = await readFile(join(gitDir, "MERGE_HEAD"), "utf-8").catch(() => undefined);
    const lines = text?.split("\n").filter(Boolean) ?? [];
    return lines.length === 1 && OID.test(lines[0]!) ? lines[0] : undefined;
}

/** How long closing a session waits for the captures already asked for (a turn's end goes on after the turn). */
const STOP_WAIT_MS = 5000;

const instances = new WeakMap<FileHistory, WeakMap<Session, TurnSnapshots>>();

/**
 * Where a turn's agent went (TurnSnapshots.reach, enter): `named`, the folders its writing calls ran in and the paths
 * they named; `files`, the files its edits wrote (nothing else there); `made`, the worktrees it made for its sub-agents.
 */
interface Reach { named: Set<string>; files: Set<string>; made: Set<string> }
const noReach = (): Reach => ({ named: new Set(), files: new Set(), made: new Set() });
const reachSize = (r: Reach) => r.named.size + r.files.size + r.made.size;
/** None of its calls but read-only ones: it can't have changed the folder. */
const wroteNothing = (r: Reach) => r.named.size === 0 && r.files.size === 0;

/**
 * The repository `cwd` is in (`git rev-parse --show-toplevel`), asked of git once for each folder while it stays the
 * same: its `.git` as it was, and no other on the way up to it. Opening a session waits for it (list() is synchronous):
 * 30 sessions in one repository start one git, not 30.
 */
const tops = new Map<string, { root: string; stamp: string }>();
export function topOf(cwd: string): string | undefined {
    const stamp = (root: string) => {
        try {
            const st = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
            return st ? `${st.dev}:${st.ino}:${st.mode}:${st.ctimeMs}` : undefined;
        } catch { return undefined; }
    };
    let real: string;
    try { real = realpathSync(cwd); } catch { return undefined; }
    const had = tops.get(cwd);
    if (had && stamp(had.root) === had.stamp) {
        let nearer = false;
        for (let dir = real; dir !== had.root && !nearer; dir = dirname(dir)) {
            if (dirname(dir) === dir) { nearer = true; break; }
            try { nearer = !!lstatSync(join(dir, ".git"), { throwIfNoEntry: false }); } catch { nearer = true; }
        }
        if (!nearer) return had.root;
    }
    tops.delete(cwd);
    try {
        const top = Bun.spawnSync(gitArgv(["rev-parse", "--show-toplevel"]), { cwd, env: gitEnvironment({ privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }), timeout: 2000, stdout: "pipe", stderr: "ignore" });
        if (top.exitCode !== 0) return undefined;
        const root = top.stdout.toString().replace(/\n$/, "");
        const st = stamp(root);
        // Under the repository only (not a worktree's folder taken from elsewhere): what the check above walks.
        if (st && (real === root || real.startsWith(`${root}/`))) {
            if (tops.size >= 256) tops.delete(tops.keys().next().value!);
            tops.set(cwd, { root, stamp: st });
        }
        return root;
    } catch { return undefined; }
}

export class TurnSnapshots {
    private turns = new Map<number, SnapshotTurn>();
    private active?: SnapshotTurn;
    private stopped = false;
    /** The worktrees listed as each turn began (by its start capture; not saved): the ones not marked then were there too. */
    private listedAt = new WeakMap<TurnCapture, Set<string>>();
    private inflight = new Map<string, Slot<GitChangesInfo>>();
    private pending = new Set<Promise<void>>();
    private last: Promise<unknown> = Promise.resolve();
    private failure?: string;
    /** Which listed worktree folders really are them (turn-places.ts), kept while each folder stays the same one. */
    private checks = new WorktreeChecks();
    /**
     * Who else in this app worked in each of some folders from a time on (AgentHost.othersWorkingIn): set by the agent
     * whose turns these are. A place where the turn ran a command is marked with them: some of its files may be theirs.
     */
    others?: (folders: string[], since: number, all: string[], until?: number) => Map<string, OthersIn>;
    /**
     * Of some worktrees, the ones another session made (AgentHost.anothersWorktrees), by their folders: set by the agent
     * whose turns these are. There only the files the turn's own edits named are its; what commands changed and
     * committed there is that session's.
     */
    anothers?: (places: readonly { path: string; gitDir: string }[]) => Promise<Set<string>>;
    /**
     * The worktrees the session's calls made since a time (AgentHost.madeSince): the turn that ends made those, though
     * no call of its names one (a script made it, and only what it printed says where).
     */
    madeSince?: (since: number) => Promise<string[]>;
    /**
     * Whether a sub-agent or workflow of the session's own went on running after `since` (ms), having begun before
     * (AgentHost.backgroundTasks): what it wrote after its turn ended is the session's work, so the next turn begins
     * where that one ended (open).
     */
    backgroundSince?: (since: number) => boolean;
    /** Where the open turn worked (reach, enter): only a worktree it reached can be one it worked in. */
    private reached = noReach();
    /** changedPaths(), until a turn's added. */
    private changed?: string[];
    private readonly journal: string;
    private readonly repo: SnapshotRepository;
    private readonly objects: SnapshotStore;
    private readonly folder: SnapshotCapture;
    private readonly view: TurnsView;

    get narrowedCount() { return this.folder.narrowedCount; }
    get lookedCount() { return this.folder.lookedCount; }
    get statusCount() { return this.folder.statusCount; }

    constructor(readonly dir: string, readonly cwd: string, private options: CaptureOptions = {}) {
        this.repo = new SnapshotRepository(cwd);
        this.objects = new SnapshotStore(dir, this.repo, options);
        this.folder = new SnapshotCapture(this.repo, this.objects, options, {
            pending: this.pending,
            active: () => !!this.active,
            stopped: () => this.stopped,
        });
        this.view = new TurnsView(this.repo, this.objects, this.folder, cwd, { stopped: () => this.stopped, queued: (work) => this.queued(work) });
        this.journal = join(dir, "turn-snapshots.jsonl");
        let lines: string;
        try { lines = readFileSync(this.journal, "utf-8"); } catch { return; }
        // list()/changedPaths() are synchronous: validate against cwd's actual
        // repository before exposing any saved path, never against a journal-supplied cwd.
        this.repo.root = topOf(cwd);
        if (!this.repo.root) return;
        for (const line of lines.split("\n")) {
            const turn = readTurn(line, this.repo.root);
            if (turn) this.turns.set(turn.id, turn);
        }
        // Do not append onto a torn record after reopening.
        if (lines && !lines.endsWith("\n")) {
            try { appendFileSync(this.journal, "\n", { mode: 0o600 }); } catch { /* begin will report a write failure */ }
        }
    }

    static for(session: Session, cwd: string): TurnSnapshots | undefined {
        // One let go of makes no recorder, nor opens its history again: its history may have been let go of since
        // (FileHistory.release) and its own stopped recorder isn't found under one opened anew.
        if (session.isReleased) return TurnSnapshots.existing(session);
        const history = FileHistory.for(session);
        if (!history) return undefined;
        // A reopened Session is a new owner. A late read from the released
        // owner must neither revive its recorder nor populate the new owner's cache.
        let sessions = instances.get(history);
        if (!sessions) instances.set(history, (sessions = new WeakMap()));
        let snapshots = sessions.get(session);
        if (!snapshots) sessions.set(session, (snapshots = new TurnSnapshots(history.dir, cwd)));
        return snapshots;
    }

    /** The session's recorder if it has one, without making one (to stop it). */
    static existing(session: Session): TurnSnapshots | undefined {
        const history = FileHistory.existing(session);
        return history ? instances.get(history)?.get(session) : undefined;
    }

    list(): SnapshotTurn[] {
        return [...this.turns.values()].sort((a, b) => a.id - b.id);
    }

    /**
     * A place's files (TurnPlace.paths) as the turn began (in its `from` commit) and as it left them (read now, at its
     * end), kept in this session's store. Undefined when one can't be kept (too big, not a file, out of time).
     */
    private async freeze(w: Checked, place: TurnPlace, root: string, deadline: number): Promise<TurnPlace["frozen"]> {
        if (!place.from || !place.paths) return undefined;
        // It changed no file there (it committed what was there already): its review shows none.
        if (!place.paths.length) return {};
        const was = (path: string) => own(place.renamed, path) ?? path;
        const transported = placeBaselines.get(place);
        const listed = await git(root, ["ls-tree", "-z", "-r", place.from, "--", ...new Set(place.paths.map(was))], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" } });
        if (listed.code || listed.cut) return undefined;
        const old = new Map<string, Entry>();
        for (const rec of listed.out.toString("utf-8").split("\0")) {
            const m = /^(\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(rec);
            if (m) old.set(m[3]!, { mode: m[1]!, oid: m[2]! });
        }
        const changes: Change[] = [];
        for (const path of place.paths) {
            if (Date.now() > deadline) return undefined;
            if (transported?.unreadable.has(path)) return undefined;
            const b = transported?.entries.get(path);
            let oldEntry: Entry | undefined;
            let now: Entry | undefined;
            if (b) {
                oldEntry = b.old;
                now = b.now;
                const oldBuf = oldEntry ? transported!.bufs.get(oldEntry.oid) : undefined;
                if (oldBuf && oldEntry) await this.objects.store(oldBuf, "blob", oldEntry.oid);
                const nowBuf = now ? transported!.bufs.get(now.oid) : undefined;
                if (nowBuf && now) await this.objects.store(nowBuf, "blob", now.oid);
            } else {
                // Only inside the worktree: no folder on the way swapped for a link to somewhere else.
                const parts = path.split("/");
                for (let i = 1; i < parts.length; i++) if ((await lstat(join(w.real, ...parts.slice(0, i))).catch(() => undefined))?.isSymbolicLink()) return undefined;
                const abs = join(w.real, path);
                const st = await lstat(abs).catch(() => undefined);
                if (st?.isSymbolicLink()) now = { mode: "120000", oid: await this.objects.store(await readlink(abs, { encoding: "buffer" })) };
                else if (st?.isFile()) {
                    const buf = (await readRegular(abs, MAX_SNAPSHOT_BYTES))?.buf;
                    if (!buf) return undefined;
                    now = { mode: st.mode & 0o111 ? "100755" : "100644", oid: await this.objects.store(buf) };
                } else if (st) return undefined;
                oldEntry = old.get(was(path));
            }
            changes.push({ path, change: "modified", old: oldEntry, now, ...(was(path) !== path ? { from: was(path) } : {}) });
        }
        // The versions it began from, out of the repository's objects (which a worktree shares), into this session's.
        await this.objects.keep(changes, root, deadline);
        await this.objects.writeOut();
        return Object.fromEntries(changes.map((c) => [c.path, { ...(c.old ? { o: [c.old.mode, c.old.oid] as [string, string] } : {}), ...(c.now ? { n: [c.now.mode, c.now.oid] as [string, string] } : {}), ...(c.from ? { f: c.from } : {}) }]));
    }

    /**
     * TurnPlace.moved from what summing the place up found (summarize), each file's bytes kept in this session's store:
     * read as the turn ended, or (`left`) there already, kept with the earlier turn that left the file so.
     */
    private async keepMoved(found: ReadonlyMap<string, Entry | undefined>, bufs: ReadonlyMap<string, Buffer>, left?: ReadonlySet<string>): Promise<TurnPlace["moved"]> {
        const moved: NonNullable<TurnPlace["moved"]> = {};
        for (const [path, now] of found) {
            const buf = now && !left?.has(path) ? bufs.get(now.oid) : undefined;
            if (now && !buf && !left?.has(path)) return undefined;
            if (buf) await this.objects.store(buf, "blob", now!.oid);
            moved[path] = now ? { n: [now.mode, now.oid] } : {};
        }
        await this.objects.writeOut();
        return moved;
    }

    /** A place's review from what its turn kept (TurnPlace.frozen): as the turn left its files, whatever came after. */
    async placeDiff(place: TurnPlace, turnId: number, real: string, req: { path?: string; ignoreWhitespace?: boolean; full?: boolean }): Promise<GitChangesInfo> {
        const out: GitChangesInfo = { repo: true, scope: "turn", turnId, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, notes: [...(place.notes ?? [])], ...(place.setAside ? { setAside: place.setAside } : {}) };
        const entry = (e?: [string, string]): Entry | undefined => (e ? { mode: e[0], oid: e[1] } : undefined);
        const all = Object.entries(place.frozen ?? {}).map(([path, f]): Change => {
            const old = entry(f.o), now = entry(f.n);
            // `indexed`: both sides from what was kept, not the disk.
            return { path, old, now, indexed: true, ...(f.f ? { from: f.f } : {}), change: !old ? "added" : !now ? "deleted" : f.f ? "renamed" : old.mode.slice(0, 3) !== now.mode.slice(0, 3) ? "typechange" : "modified", kind: (now ?? old)?.mode === "120000" ? "link" : undefined };
        }).filter((c) => c.from || !(c.old && c.now && c.old.oid === c.now.oid && c.old.mode === c.now.mode));
        const deadline = Date.now() + 20_000;
        const root = this.repo.root ?? this.cwd;
        try {
            await this.view.sizes(all, root, deadline);
            const listed = req.path !== undefined ? all.filter((c) => c.path === req.path).slice(0, 1) : all.slice(0, 300);
            out.more = req.path === undefined ? Math.max(0, all.length - listed.length) : 0;
            out.files = await render(listed, {
                root: real, wt: new WorkTree(real, this.repo.algo, true, () => {}, deadline), shown: (p) => p, single: req.path !== undefined, deadline,
                eolOf: () => undefined, indexOid: () => undefined, diff: { ignoreWhitespace: req.ignoreWhitespace, full: req.full },
                readBlobs: (oids, until) => blobs(root, oids, until, this.objects.readEnv()),
            });
            out.added = out.files.reduce((n, f) => n + f.added, 0);
            out.removed = out.files.reduce((n, f) => n + f.removed, 0);
        } catch (e) {
            out.incomplete = true;
            out.notes!.push((e as Error).message);
        }
        return out;
    }

    /**
     * Live fallback for a turn's place in another worktree when its frozen snapshot could not be kept:
     * transports the baseline across that turn's recorded reflog range and reset decisions so incoming history
     * stays excluded; if transport is unavailable, avoids claiming incoming changes were excluded.
     */
    async placeFallbackDiff(
        place: TurnPlace,
        turnId: number,
        w: { real: string; gitDir: string },
        req: { path?: string; ignoreWhitespace?: boolean; full?: boolean },
    ): Promise<GitChangesInfo> {
        await this.settled();
        const deadline = Date.now() + 20_000;
        const turn = this.turns.get(turnId);
        const checked: Checked = { path: place.path, real: w.real, gitDir: w.gitDir, main: !!place.main, branch: place.branch };
        const ranges = [{
            start: place.startMark ?? turn?.start.reflogs?.[place.path],
            end: place.endMark,
            span: turn ? ([turn.startedAt, turn.endedAt ?? turn.startedAt] as const) : undefined,
        }];
        const resetDecisions = new Map<string, ResetDecision>();
        if (place.resets) for (const [k, v] of Object.entries(place.resets)) resetDecisions.set(`0:${k}`, v);
        const result = place.from
            ? await transportedPlaceDiff(checked, {
                from: place.from,
                paths: place.paths ?? [],
                ranges,
                resetDecisions: resetDecisions.size ? resetDecisions : undefined,
                path: req.path,
                ignoreWhitespace: req.ignoreWhitespace,
                full: req.full,
                deadline,
            })
            : undefined;
        // Replayed with nothing set aside where the turn had set something aside (its reflog is gone): not shown as
        // though it still were. The branch's diff instead, saying it may hold what came in.
        if (result && (!place.setAside || result.info.setAside)) return turnInPlace(result.info, place, turnId);
        const fallback = await gitChanges(w.real, { ...(place.from ? { scope: "branch" as const, from: place.from } : { scope: "branch" as const, base: place.base }), ...(place.paths ? { only: place.paths } : {}), path: req.path, ignoreWhitespace: req.ignoreWhitespace, full: req.full }, undefined, { gitDir: w.gitDir });
        const out = turnInPlace(fallback, { ...place, setAside: undefined }, turnId);
        if (place.setAside) out.notes = [...new Set([...(out.notes ?? []), "Live diff may include incoming changes."])];
        return out;
    }

    /** A turn's place (TurnPlace) in another worktree, by the folder `same` says is its; once the turn's end is in. */
    async placeOf(turnId: number, same: (path: string) => boolean): Promise<TurnPlace | undefined> {
        await this.settled();
        return this.turns.get(turnId)?.places?.find((p) => same(p.path));
    }

    /**
     * The other worktree the session's latest work is in: the one its last turn that did anything changed most there,
     * when that turn changed nothing of its own folder's.
     *
     * `owned`, for a session that made worktrees (worktree-owners.ts): only those count, not others its turns ran
     * beside; its own folder's work only as a turn from #390 on recorded it (one before can't tell the session's own
     * edits there from others'); and where no turn recorded work in one of them, `latest`, the one last at work.
     */
    async workedIn(owned?: { has: (path: string) => boolean; latest?: string }): Promise<string | undefined> {
        await this.settled();
        const deadline = Date.now() + 10_000;
        for (const t of this.shown().reverse()) {
            if (!t.end) continue;
            const ownPaths = await this.ownPathsOfTurn(t, deadline);
            if (ownPaths.length && (!owned || t.start.reflogs !== undefined)) return undefined;
            const there: [string, readonly string[]][] = [];
            for (const p of t.places ?? []) {
                if (!p.from || !p.paths?.length || (owned && !owned.has(p.path))) continue;
                const files = await this.placeOwnPaths(t, p, deadline);
                if (files.length) there.push([p.path, files]);
            }
            if (there.length) return there.reduce((a, b) => (b[1].length > a[1].length ? b : a))[0];
        }
        return owned?.latest;
    }

    /** The turns that changed files in another worktree (the folder `same` says is its), each with its number in the session. */
    async turnsIn(same: (path: string) => boolean): Promise<{ id: number; prompt: string; startedAt: number; endedAt?: number; n: number }[]> {
        await this.settled();
        return this.shown().flatMap((t, i) => (t.end && t.places?.some((p) => p.files !== 0 && same(p.path)) ? [{ id: t.id, prompt: t.prompt, startedAt: t.startedAt, endedAt: t.endedAt, n: i + 1 }] : []));
    }

    /**
     * What the session did in another worktree, by the folder `same` says is its: from where its first turn there began,
     * the files its turns there changed.
     */
    async sessionIn(same: (path: string) => boolean): Promise<{ from: string; paths: string[] } | undefined> {
        await this.settled();
        const deadline = Date.now() + 10_000;
        const parts: { from: string; files: readonly string[] }[] = [];
        for (const t of this.shown()) {
            if (!t.end) continue;
            for (const p of t.places ?? []) {
                if (!p.from || !p.paths?.length || !same(p.path)) continue;
                const files = await this.placeOwnPaths(t, p, deadline);
                if (files.length) parts.push({ from: p.from, files });
            }
        }
        if (!parts.length) return undefined;
        return { from: parts[0]!.from, paths: [...new Set(parts.flatMap((p) => p.files))] };
    }

    /**
     * The session's diff in another worktree `w`: from where its first turn there began to now, for only the files its
     * turns there changed, with the baseline transported across any merges/pulls/rebases/checkouts/resets in `w`.
     */
    async sessionInDiff(
        w: { real: string; gitDir: string },
        same: (path: string) => boolean,
        req: { path?: string; ignoreWhitespace?: boolean; full?: boolean },
    ): Promise<GitChangesInfo> {
        await this.settled();
        const deadline = Date.now() + 20_000;
        const hits: { turn: SnapshotTurn; place: TurnPlace; files: readonly string[] }[] = [];
        const allPlaces: { turn: SnapshotTurn; place: TurnPlace }[] = [];
        const shown = this.shown();
        for (const t of shown) {
            if (!t.end) continue;
            for (const p of t.places ?? []) {
                if (!p.from || !same(p.path)) continue;
                allPlaces.push({ turn: t, place: p });
                // No file of its own there, but a move of its changed what earlier turns left (TurnPlace.moved): it counts.
                const files = p.paths?.length ? await this.placeOwnPaths(t, p, deadline) : [];
                if (files.length || (p.moved && hits.length)) hits.push({ turn: t, place: p, files });
            }
        }
        if (!hits.length) {
            const setAside = [...new Set(allPlaces.map((a) => a.place.setAside).filter(Boolean))].join(" ");
            const notes = [...new Set(allPlaces.flatMap((a) => a.place.notes ?? []))];
            return { repo: true, scope: "session", sessionShown: true, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, ...(setAside ? { setAside } : {}), ...(notes.length ? { notes } : {}) };
        }
        const first = hits[0]!;
        const paths = [...new Set(hits.flatMap((h) => h.files))];
        // Each turn's files there kept as it found and left them: the session's work is those, one after the other.
        if (hits.every((h) => h.place.frozen)) return this.sessionInKept(hits.map((h) => ({ n: shown.indexOf(h.turn) + 1, place: h.place })), allPlaces.filter((a) => a.turn.id >= first.turn.id).map((a) => a.place), w.real, req, deadline);
        // Read only the recorded per-turn reflog ranges in `w` (including merge-only turns), skipping between-turn moves,
        // and reuse each turn's recorded reset decisions so later edits don't misclassify an earlier turn's reset.
        const included = allPlaces.filter((a) => a.turn.id >= first.turn.id);
        const ranges = included.map(({ turn, place }) => ({
            start: place.startMark ?? turn.start.reflogs?.[place.path],
            end: place.endMark,
            span: [turn.startedAt, turn.endedAt ?? turn.startedAt] as const,
        }));
        const resetDecisions = new Map<string, ResetDecision>();
        for (let i = 0; i < included.length; i++) {
            const r = included[i]!.place.resets;
            if (r) for (const [k, v] of Object.entries(r)) resetDecisions.set(`${i}:${k}`, v);
        }
        const checked: Checked = { path: first.place.path, real: w.real, gitDir: w.gitDir, main: !!first.place.main, branch: first.place.branch };
        const result = await transportedPlaceDiff(checked, {
            from: first.place.from!,
            paths,
            ranges,
            resetDecisions: resetDecisions.size ? resetDecisions : undefined,
            path: req.path,
            ignoreWhitespace: req.ignoreWhitespace,
            full: req.full,
            deadline,
        });
        if (!result) return { repo: true, scope: "session", sessionShown: true, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, incomplete: true };
        // With what its turns said couldn't be told apart there, as the kept way has it.
        const notes = [...new Set([...(result.info.notes ?? []), ...included.flatMap((a) => a.place.notes ?? [])])];
        return sessionInPlace({ ...result.info, ...(notes.length ? { notes } : {}) }, paths);
    }

    /**
     * The session's work in another worktree from what each of its turns there kept (TurnPlace.frozen), oldest first,
     * combined as its own folder's is (fold): a file from how the first turn to change it found it to how the last one
     * left it, and what changed in it between two of them (a commit made there by hand, another session's) never
     * changes that. Nor does what a later turn's move did to a file an earlier one left (TurnPlace.moved: a switch away
     * from the branch it was committed on): the file stays listed as written, and is marked while the worktree hasn't
     * it so.
     */
    private async sessionInKept(places: readonly { n: number; place: TurnPlace }[], all: readonly TurnPlace[], real: string, req: { path?: string; ignoreWhitespace?: boolean; full?: boolean }, deadline: number): Promise<GitChangesInfo> {
        const setAside = [...new Set(all.map((p) => p.setAside).filter(Boolean))].join(" ");
        const out: GitChangesInfo = { repo: true, scope: "session", sessionShown: true, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, notes: [...new Set(all.flatMap((p) => p.notes ?? []))], ...(setAside ? { setAside } : {}) };
        const was = new Map<string, string>();
        for (const { place } of places) for (const [path, f] of Object.entries(place.frozen!)) if (f.f && !was.has(path)) was.set(path, f.f);
        const root = this.repo.root ?? this.cwd;
        const made = new Map<string, Buffer>();
        try {
            await this.repo.ensureLocated(deadline);
            const listed = await this.view.fold(places.map(({ n, place }) => ({ n, files: Object.fromEntries(Object.entries(place.frozen!).map(([path, f]) => [path, { ...(f.o ? { o: f.o } : {}), ...(f.n ? { n: f.n } : {}) }])) })), deadline, made);
            await this.view.renderListed(out, listed, { root, folder: real, shown: (p) => p, wanted: req.path, req, deadline, made, missing: "Snapshot object is missing.", marks: "all", from: was });
        } catch (e) {
            out.incomplete = true;
            out.notes!.push((e as Error).message);
        }
        if (!out.notes!.length) delete out.notes;
        return out;
    }

    /** Whether a turn carries reflog tracking (#390+) that lets external Git moves be separated from its own work. */
    /** The merge under way in a folder: where HEAD is, the commit being merged, the files Git couldn't merge. */
    private async mergeUnderWay(root: string, gitDir: string, deadline: number): Promise<Merging | undefined> {
        const mergeHead = await mergeHeadOf(gitDir);
        if (!mergeHead) return undefined;
        const [head, paths] = await Promise.all([git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }), this.unmergedIn(root, deadline)]);
        const at = head.code === 0 ? head.out.toString("utf-8").trim() : "";
        return OID.test(at) && paths ? { head: at, with: mergeHead, unmerged: paths } : undefined;
    }

    /** The files Git couldn't merge in a folder, as its index has them (undefined: it couldn't say, or more than are kept). */
    private async unmergedIn(root: string, deadline: number): Promise<string[] | undefined> {
        // (The index is read as it is, not refreshed: nothing of the repository is written.)
        const unmerged = await git(root, ["ls-files", "--unmerged", "-z"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0" } });
        if (unmerged.code !== 0) return undefined;
        // `<mode> <object> <stage>\t<path>`, a line per stage.
        const paths = [...new Set(unmerged.out.toString("utf-8").split("\0").filter(Boolean).map((l) => l.slice(l.indexOf("\t") + 1)))];
        return paths.length <= MAX_UNMERGED && paths.every(safePath) ? paths : undefined;
    }

    /** A turn's own changed paths in the session's folder: those of its answer (TurnOwn), work it left on a branch too. */
    private async ownPathsOfTurn(t: SnapshotTurn, deadline: number): Promise<string[]> {
        if (!t.end?.tree || !t.start.tree) return [];
        const own = (await this.answer(t, deadline).catch(() => undefined))?.own;
        return own ? [...new Set([...Object.keys(own.files), ...(own.left ?? []).flatMap((l) => Object.keys(l.files))])] : [];
    }

    /**
     * A turn's own changed paths in another worktree `p`: for turns recorded by this build, `summarize` already
     * transported the baseline; for #390-#414 records where `p.paths` may still contain brought-in files, drops files
     * whose transported baseline matches the worktree now.
     */
    private async placeOwnPaths(t: SnapshotTurn, p: TurnPlace, deadline: number): Promise<readonly string[]> {
        if (!p.paths?.length) return [];
        const root = t.start.root ?? this.repo.root;
        if (!root || !hasReflogTracking(t) || !p.from) return p.paths;
        // Recorded by this build with exact endMark: `summarize` already applied baseline transport.
        if (p.endMark) return p.paths;
        const mark = t.start.reflogs?.[p.path] ?? (await folderReflogMark(p.path));
        if (!mark) return p.paths;
        const entries = await readReflogEntries(mark.gitDir, { start: t.start.reflogs?.[p.path], spans: [[t.startedAt, t.endedAt ?? t.startedAt]] });
        if (!entries.length) return p.paths;
        const listed = (await worktreeListOf(root).get(root, deadline)) ?? [];
        const at = listed.find((x) => x.path === p.path) ?? listed.find((x) => canonical(x.path) === canonical(p.path));
        const w = at && (await this.checks.check(root, at));
        if (!w) return p.paths;
        const classified = await classifyReflogMoves(w.real, entries, deadline, w);
        if (!classified.moves.length) return p.paths;
        const res = await transportedPlaceDiff(w, { from: p.from, paths: p.paths, moves: classified.moves, ownCommits: classified.ownCommits, deadline }).catch(() => undefined);
        return res ? res.info.files.map((f) => f.path) : p.paths;
    }

    private computeSpan(turn: SnapshotTurn, deadline: number) {
        return new TurnSpan(this.repo, this.objects, this.folder, this.turns, turn, deadline).compute();
    }

    /** The session's turns, as the review pane lists them: not those the conversation was rewound to before. */
    shown(): SnapshotTurn[] {
        return this.list().filter((t) => !t.rewound);
    }

    /** The conversation was rewound to before the prompt whose checkpoint is `from`: that turn and the ones after it go. */
    rewound(from: number) {
        for (const t of this.list()) {
            if (t.id < from || t.rewound) continue;
            t.rewound = true;
            this.persist(t);
        }
        // (One whose end is being recorded: that record, written once it's done, says so too.)
        for (const t of this.unrecorded.values()) if (t.id >= from) t.rewound = true;
    }

    /** Every path a turn changed (worked out again only when a turn's been added: it's asked after every edit). */
    changedPaths(): string[] {
        this.changed ??= [...new Set(this.list().flatMap((t) => (t.changed ?? []).map((path) => join(t.start.root ?? this.cwd, path))))];
        return [...this.changed];
    }

    private persist(turn: SnapshotTurn) {
        this.turns.set(turn.id, turn);
        this.changed = undefined;
        try {
            this.objects.ensure();
            appendFileSync(this.journal, JSON.stringify(turn) + "\n", { mode: 0o600 });
            chmodSync(this.journal, 0o600);
        } catch {
            this.failure = "Snapshot history could not be saved and may be lost when the session closes.";
        }
    }

    /**
     * The open turn worked at `paths` (absolute): the folder its agent works in, the files and folders its tool calls
     * name. A nearby worktree that changed while it ran is one it worked in only if it reached it: another session, or
     * the user, can be working there meanwhile. Taken as the turn ends, when it's asked to (end, begin), whatever
     * capture is still queued then.
     */
    reach(paths: Iterable<string>, how: "named" | "file" = "named") {
        const into = how === "file" ? this.reached.files : this.reached.named;
        for (const p of paths) if (isAbsolute(p) && reachSize(this.reached) < MAX_REACHED) into.add(p);
    }

    /** The open turn made the worktrees at `paths` (a sub-agent's own): its places, whatever its calls there name. */
    make(paths: Iterable<string>) {
        for (const p of paths) if (isAbsolute(p) && reachSize(this.reached) < MAX_REACHED) this.reached.made.add(p);
    }

    /** What the open turn reached, from now on the next one's. */
    private takeReached(): Reach {
        const was = this.reached;
        this.reached = noReach();
        return was;
    }

    /** A steering boundary is both the preceding turn's end and the next one's start. */
    begin(id: number, prompt: string): Promise<void> {
        const reached = this.takeReached();
        const at = Date.now();
        return this.record(async () => {
            if (this.stopped) return;
            await this.open(id, prompt, await this.marks(await this.folder.capture(false, wroteNothing(reached)), reached, true, at));
        });
    }

    /**
     * The capture `begin` would take, without starting anything: the turn that's open stays open. For a
     * prompt that may yet not go (its CLI could stop first); `beginWith` starts its turn from it once it goes.
     */
    prepare(): Promise<TurnCapture | undefined> {
        let captured: TurnCapture | undefined;
        // The open turn goes on if the prompt doesn't: what it reached stays its own.
        const reached: Reach = { named: new Set(this.reached.named), files: new Set(this.reached.files), made: new Set(this.reached.made) };
        const at = Date.now();
        return this.record(async () => {
            if (!this.stopped) captured = await this.marks(await this.folder.capture(false, wroteNothing(reached)), reached, true, at);
        }).then(() => captured);
    }

    /**
     * A capture ahead of the first prompt (as a window shows the session), for that prompt's to be this one, taken
     * again at once if the folder's watch saw nothing change (unchanged): the first capture of a session is a whole one,
     * and the prompt waits for it (0.44 s in a 100,000-file repository, against 5 ms for the next). Once a session.
     */
    warm(): Promise<void> | undefined {
        if (this.warmed || this.folder.lastFast || this.active || this.stopped) return undefined;
        this.warmed = true;
        return this.record(async () => {
            if (!this.stopped && !this.folder.lastFast && !this.active) await this.folder.capture(false, true);
        });
    }
    private warmed = false;

    /**
     * The folder's files were put back (a rewind's restore, its Undo): the next turn begins from the folder as it is,
     * whoever ran meanwhile. Kept with the turn before it (the last that has ended), so after a restart too. Not while
     * a turn is open: that turn's end is taken after it.
     */
    restored() {
        const last = this.active ? undefined : [...this.unrecorded.values()].at(-1) ?? this.list().at(-1);
        if (!last?.end || last.putBackAfter) return;
        last.putBackAfter = true;
        // (One whose end isn't recorded yet is saved, with this, once it is: finish.)
        if (!this.unrecorded.has(last.id)) this.persist(last);
    }

    /** The folder as a turn's prompt found it: what a rewind to before the prompt puts back. */
    restorePoint(turn: SnapshotTurn): TurnCapture {
        if (!turn.prompted) return turn.start;
        const { skippedStamps: _, ...start } = turn.start;
        const { changed: _c, ...prompted } = turn.prompted;
        return { ...start, ...prompted };
    }

    /** As `begin`, from what `prepare` captured. */
    beginWith(id: number, prompt: string, captured: TurnCapture | undefined): Promise<void> {
        this.takeReached();
        return this.record(() => this.open(id, prompt, captured));
    }

    private async open(id: number, prompt: string, captured: TurnCapture | undefined) {
        if (!captured || this.stopped) return; // Not a repository, or this session was let go.
        // A prompt taken while a turn runs: that turn ends where this one begins.
        const closing = this.active ? await this.readStops(this.close(structuredClone(captured))) : undefined;
        // The turn before's unfinished merge or rebase, where it's still under way as this one begins: read now, before
        // a turn that's closing is recorded (that takes a while, and its CLI has the prompt already). A turn before
        // whose end isn't recorded yet (this one was asked for as that one ended) says once it is: finish.
        const gitDir = captured.reflog?.gitDir;
        const unrecorded = [...this.unrecorded.values()].at(-1);
        let before: SnapshotTurn | undefined;
        if (!unrecorded) for (const t of this.turns.values()) before = t;
        const under = gitDir && (unrecorded || before?.merging) ? await mergeHeadOf(gitDir) : undefined;
        const rebasing = !!gitDir && (!!unrecorded || !!before?.rebasing || !!(before?.rebaseAtStart && !before.concludes)) && (await rebaseUnderWay(gitDir)) !== undefined;
        // The files it left in conflict that are in conflict still (Git is asked only where it left some).
        const prior = unrecorded ?? before;
        const unmerged = captured.root && prior && (prior.stuck ?? this.stopsAt.get(prior)?.stuck ?? (prior.end ? undefined : prior.stuckAtStart)) ? await this.unmergedIn(captured.root, Date.now() + 5000).catch(() => undefined) : undefined;
        if (closing) await this.finish(closing);
        if (this.stopped) return;
        // The session's own sub-agents went on after the turn before ended: what changed in the folder since is their
        // work, which no turn would have. So this one begins where that one ended: the folder's files and its commits
        // as they were then (the other worktrees as they are now). Not after a turn that was rewound: the folder was
        // put back since.
        let startedAt = Date.now();
        const was = closing || prior?.putBackAfter ? undefined : prior;
        let prompted: SnapshotTurn["prompted"];
        if (was?.end?.tree && was.endedAt !== undefined && !was.rewound && !was.end.incomplete && !captured.incomplete && captured.tree && was.end.root === captured.root && this.backgroundSince?.(was.endedAt)) {
            // (The folder as the prompt found it is what a rewind to before it puts back.)
            prompted = { tree: captured.tree, skipped: captured.skipped, ...(captured.skippedStamps ? { skippedStamps: captured.skippedStamps } : {}) };
            const { tree, skipped, skippedStamps, reflog } = structuredClone(was.end);
            Object.assign(captured, { tree, skipped });
            if (skippedStamps) captured.skippedStamps = skippedStamps;
            else delete captured.skippedStamps;
            if (reflog) captured.reflog = reflog;
            else delete captured.reflog;
            startedAt = was.endedAt;
        }
        // What the turn before worked in is that turn's, not part of this one's start.
        delete captured.worked;
        delete captured.alsoHere;
        delete captured.ownEdits;
        delete captured.notOurs;
        delete captured.edited;
        this.active = { version: 2, id, prompt: redact(prompt).slice(0, 2000), startedAt, start: captured, ...(prompted ? { prompted } : {}), ...stopsCarried(closing ?? before, under, rebasing, unmerged, !!prompted) };
        if (unrecorded && unrecorded !== closing) this.owed.set(unrecorded.id, { to: id, under, rebasing, unmerged, asLeft: !!prompted });
        this.persist(this.active);
        this.folder.listenForWarming();
    }

    /** Once the captures asked for so far are in (a turn's end goes on after the turn). */
    async settled(): Promise<void> {
        // A turn's end queues its comparing as its capture ends: waited for too.
        for (let last = this.last; ; last = this.last) {
            await last;
            if (last === this.last) return;
        }
    }

    /**
     * settled(), waited for up to STOP_WAIT_MS: what's said of past turns (a rewind's list of what each changed) has the
     * turn just answered, which ends a moment after its reply, without hanging on a capture that's out of time.
     */
    async settledSoon(): Promise<void> {
        await settlesBy(this.settled(), Date.now() + (this.options.stopWaitMs ?? STOP_WAIT_MS));
    }

    /**
     * The turn's end, captured; then compared with its start and kept. A next turn's start asked for meanwhile goes
     * before the comparing: that reads nothing of the worktree, and the next turn waits for what it's queued behind.
     */
    end(): Promise<void> {
        const reached = this.takeReached();
        const at = Date.now();
        let finished: Promise<void> | undefined;
        this.ending++;
        return this.record(async () => {
            if (!this.active || this.stopped) return;
            for (const p of (await this.madeSince?.(this.active.startedAt).catch(() => undefined)) ?? []) if (isAbsolute(p) && reachSize(reached) < MAX_REACHED) reached.made.add(p);
            // No turn starts here: only the worktrees this one reached are looked at.
            const captured = await this.marks(await this.folder.capture(true, wroteNothing(reached)), reached, false, at);
            if (this.stopped) return;
            // What it leaves stopped is read here, before a turn asked for meanwhile can begin and end it.
            const ended = await this.readStops(this.close(captured ?? { incomplete: true, notes: ["The repository is no longer available."], skipped: pathMap(), durationMs: 0 }, at));
            // Queued now, before this resolves: settled() finds it.
            finished = this.record(() => this.finish(ended));
        }).then(() => finished).finally(() => { this.ending--; });
    }
    /** Turns' ends asked for and not yet recorded (end): sessionShown() counts the turn as finished meanwhile. */
    private ending = 0;

    /**
     * Whether the session's view ("session" scope) has something to show: a shown turn has ended, or a turn's closing
     * snapshot is being taken (what asks for the view waits for it). An answer that isn't of a turn says this without
     * waiting for that snapshot, so the app can move to the view as the turn ends.
     */
    sessionShown(): boolean {
        const shown = this.shown();
        return shown.some((t) => t.end) || (this.ending > 0 && shown.some((t) => !t.end));
    }

    /**
     * Retire before releasing the session lock: no late end, or index writes alongside a reopened session. What's been
     * asked for already (the last turn's end) is waited for first, up to STOP_WAIT_MS; past that, it's dropped.
     */
    async stop(): Promise<void> {
        if (!this.stopped) await this.settledSoon();
        this.stopped = true;
        this.active = undefined;
        // Its agent's host (the session's runtime) is reached through this: let go of, so whatever still reaches these
        // snapshots for a while (the collector takes a stale word on the stack for one) doesn't keep the session with them.
        this.others = this.anothers = this.madeSince = this.backgroundSince = undefined;
        this.folder.cancelWarming();
        await Promise.allSettled([...this.pending]);
        this.objects.closeReader();
        this.folder.release();
    }

    /** One after another, in the order they're asked for: a start not awaited still lands before the next end. */
    private record(work: () => Promise<void>): Promise<void> {
        const pending = this.last.then(work);
        this.last = pending.catch(() => undefined);
        this.pending.add(pending);
        return pending.finally(() => { this.pending.delete(pending); });
    }

    /** The open turn, ended at `captured`: no longer the one that's open, compared and kept by `finish`. */
    /** `endedAt`: when its end was asked for (end), not when its capture was done: what moves after it isn't the turn's. */
    private close(captured: TurnCapture, endedAt = Date.now()): SnapshotTurn {
        this.folder.cancelWarming();
        const turn: SnapshotTurn = { ...this.active!, end: captured, endedAt };
        // Its start's listing has served (its end is marked): let it go, as the turn itself is kept.
        this.listedAt.delete(turn.start);
        this.active = undefined;
        this.unrecorded.set(turn.id, turn);
        return turn;
    }
    /**
     * A merge or rebase under way in the folder as a turn's closing capture is taken (stopsAt), for `finish`: nothing
     * but three looks at the repository's own folder where none is; Git is asked (for where HEAD is and the files it
     * couldn't merge) only where one is, and it began in the turn or the turn before left it.
     */
    private async readStops(turn: SnapshotTurn): Promise<SnapshotTurn> {
        const from = turn.start.reflog, to = turn.end?.reflog, root = turn.start.root;
        if (!to || this.stopped) return turn;
        const read: StopsRead = {};
        const [merging, rebasing] = await Promise.all([lstat(join(to.gitDir, "MERGE_HEAD")).catch(() => undefined), rebaseUnderWay(to.gitDir).catch(() => undefined)]);
        if (merging) read.merge = { mtimeMs: merging.mtimeMs, ...(root && (merging.mtimeMs >= turn.startedAt - 2000 || turn.mergeAtStart || turn.stuckAtStart) ? { under: await this.mergeUnderWay(root, to.gitDir, Date.now() + 5000).catch(() => undefined) } : {}) };
        if (read.merge?.under?.unmerged.length) read.stuck = { head: read.merge.under.head, paths: read.merge.under.unmerged };
        if (rebasing !== undefined) {
            read.rebase = { mtimeMs: rebasing };
            const recent = rebasing >= turn.startedAt - 2000;
            if (root && (recent || turn.rebaseAtStart || turn.stuckAtStart)) {
                const stopped = (await readFile(join(to.gitDir, "REBASE_HEAD"), "utf-8").catch(() => "")).trim();
                const unmerged = OID.test(stopped) ? await this.unmergedIn(root, Date.now() + 5000).catch(() => undefined) : undefined;
                // (The branch it's moving, by its own record: Git may have moved that branch on by the time this is worked out.)
                const on = recent && OID.test(stopped) ? ((await readFile(join(to.gitDir, "rebase-merge", "head-name"), "utf-8").catch(() => "")) || (await readFile(join(to.gitDir, "rebase-apply", "head-name"), "utf-8").catch(() => ""))).trim() : "";
                if (recent && OID.test(stopped)) Object.assign(read.rebase, { stopped, unmerged, ...(/^refs\/heads\/\S{1,240}$/.test(on) ? { on } : {}) });
                // (A rebase leaves HEAD on no branch: the file says the commit.)
                const head = unmerged?.length ? (await readFile(join(to.gitDir, "HEAD"), "utf-8").catch(() => "")).trim() : "";
                if (unmerged?.length && OID.test(head)) read.stuck = { head, paths: unmerged };
            }
        }
        // Its moves of HEAD, read once (recordEnd keeps them).
        if (from && from.gitDir === to.gitDir && to.size > from.size) read.moved = await readReflogEntries(from.gitDir, { start: from, end: to }).catch(() => undefined);
        // Neither under way: one given up with its conflicts unsettled (`rebase --quit`, `merge --quit`) leaves them in
        // the index and the folder. Looked for where the turn before left files in conflict, or the turn began a rebase
        // that neither finished nor was given up.
        if (!merging && rebasing === undefined && root && hasReflogTracking(turn) && (turn.stuckAtStart || (read.moved && rebaseLeftOpen(read.moved)))) {
            const [unmerged, at] = await Promise.all([this.unmergedIn(root, Date.now() + 5000).catch(() => undefined), git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { deadline: Date.now() + 5000, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }).catch(() => undefined)]);
            const head = at?.code === 0 ? at.out.toString("utf-8").trim() : "";
            if (unmerged?.length && OID.test(head)) Object.assign(read, { stuck: { head, paths: unmerged }, quit: true });
        }
        this.stopsAt.set(turn, read);
        return turn;
    }
    private stopsAt = new WeakMap<SnapshotTurn, StopsRead>();
    /** Turns that have ended and aren't recorded yet (close, finish), oldest first. */
    private unrecorded = new Map<number, SnapshotTurn>();
    /** By such a turn: the one begun meanwhile (`to`), and what was under way as it began (stopsCarried). */
    private owed = new Map<number, { to: number; under?: string; rebasing: boolean; unmerged?: string[]; asLeft: boolean }>();

    private async finish(turn: SnapshotTurn) {
        try {
            await this.recordEnd(turn);
        } finally {
            this.unrecorded.delete(turn.id);
            // A turn begun before this one's end was recorded: what this one left stopped is told to it now.
            const owed = this.owed.get(turn.id);
            this.owed.delete(turn.id);
            const next = owed && (this.active?.id === owed.to ? this.active : this.unrecorded.get(owed.to));
            if (next && !this.stopped) {
                Object.assign(next, stopsCarried(turn, owed.under, owed.rebasing, owed.unmerged, owed.asLeft));
                if (next === this.active && (next.mergeAtStart || next.rebaseAtStart || next.stuckAtStart)) this.persist(next);
            }
        }
        // Since its prompt found the folder, where its start is the turn before's end: what a rewind's list counts.
        // Last: its end and what the next turn is owed don't wait for this. Not read: that list counts its whole change.
        if (this.stopped || !turn.prompted || !turn.changed || turn.end?.incomplete) return;
        const since = await this.compare({ ...turn, start: this.restorePoint(turn) }, Date.now() + 2000).catch(() => undefined);
        if (!since || this.stopped) return;
        turn.prompted.changed = since.map((c) => c.path);
        this.persist(turn);
    }

    private async recordEnd(turn: SnapshotTurn) {
        const captured = turn.end!;
        if (this.stopped) return;
        let changes: Change[] | undefined;
        /** The trees on the way to what changed, both sides: needed to show it, so kept too. */
        const trees = new Set<string>();
        try {
            changes = await this.compare(turn, Date.now() + 2000, trees);
            turn.changed = changes.map((c) => c.path);
        } catch {
            captured.incomplete = true;
            captured.notes.push("The snapshot comparison is unavailable; some objects may be missing.");
        }
        if (captured.edited?.length && turn.changed && (await this.readAll(turn, captured.edited, Date.now() + 2000).catch(() => false))) turn.editsSeen = true;
        if (changes?.length) {
            try {
                await this.objects.keep(changes, turn.start.root ?? this.repo.root ?? this.cwd, Date.now() + END_BUDGET_MS, [...trees, turn.start.tree, turn.end?.tree].filter((t): t is string => !!t));
            } catch (e) {
                captured.incomplete = true;
                captured.notes.push((e as Error).message);
            }
        }
        // Where HEAD moved during it, kept with it while the reflog still says.
        const from = turn.start.reflog, to = captured.reflog;
        if (from && to && from.gitDir === to.gitDir && to.size > from.size) {
            const moved = this.stopsAt.get(turn)?.moved ?? (await readReflogEntries(from.gitDir, { start: from, end: to }).catch(() => []));
            const kept = moved.map((e) => ({ from: e.from, to: e.to, time: e.time, msg: e.msg.slice(0, 512) }));
            if (kept.length && validMoved(kept)) turn.moved = kept;
        }
        // A merge left unfinished as it ends (stopped on a conflict, `--no-commit`) hasn't moved HEAD: what it put in
        // the folder can't be told from the turn's work, and a turn that lists files says so. Not one begun before the
        // turn: what that put in the folder was there as it started (2 s: a file clock coarser than ours).
        // What Git merged by itself isn't the turn's (classifyReflogMoves): said only where there are files it couldn't
        // merge, or which those are couldn't be kept.
        // (What was under way is as its closing capture found it, not as it is by now: the next turn may have begun.)
        const stops: StopsRead = this.stopsAt.get(turn) ?? {};
        const merging = to && (changes?.length || turn.mergeAtStart) ? stops.merge : undefined;
        let began = !!merging && merging.mtimeMs >= turn.startedAt - 2000;
        /** The turn before's merge is still the one under way (or which one is couldn't be read). */
        let still = !!merging;
        if (merging && to && turn.start.root && (began || turn.mergeAtStart)) {
            const under = merging.under;
            // (The turn before's, still: not begun here, however close the two turns were.)
            if (under && under.with === turn.mergeAtStart?.with) began = false;
            else if (under) still = false;
            if (under && (began || turn.mergeAtStart)) turn.merging = { ...under, ...(began ? { began: true as const, since: turn.id } : turn.mergeAtStart?.since !== undefined && !began ? { since: turn.mergeAtStart.since } : {}) };
        }
        // An earlier turn's stopped merge or rebase that isn't under way any more: this turn concluded it, or gave it up.
        // (Not one quit with its conflicts unsettled: its files are in conflict still, and stay as the turns told them.)
        if (to && turn.mergeAtStart?.since !== undefined && !still && !stops.quit) turn.concludes = { since: turn.mergeAtStart.since, unmerged: turn.mergeAtStart.unmerged };
        else if (to && turn.rebaseAtStart && !stops.rebase && !stops.quit) turn.concludes = turn.rebaseAtStart;
        // The files in conflict as it ends: told as the commit HEAD is on has them (computeSpan), and said by name
        // where they came to be so in this turn.
        if (to && stops.stuck && hasReflogTracking(turn)) turn.stuck = stops.stuck;
        // (HEAD elsewhere: another stop, on the same file or not.)
        const fresh = turn.stuck?.paths.filter((p) => turn.stuckAtStart?.head !== turn.stuck!.head || !turn.stuckAtStart.paths.includes(p)) ?? [];
        if (began && changes?.length && !(turn.merging && !turn.merging.unmerged.length && hasReflogTracking(turn))) captured.notes.push(fresh.length && turn.merging ? noteConflict(fresh) : NOTE_UNFINISHED_MERGE);
        // So with a rebase stopped part-way (on a conflict, to edit) that went on during the turn.
        const rebasing = changes?.length && to ? stops.rebase : undefined;
        if (rebasing && rebasing.mtimeMs >= turn.startedAt - 2000) {
            // The commit it stopped on (REBASE_HEAD, where a conflict stopped it), for what of it is in the folder.
            if (rebasing.stopped && rebasing.unmerged) turn.rebasing = { stopped: rebasing.stopped, unmerged: rebasing.unmerged, ...(rebasing.on ? { on: rebasing.on } : {}) };
            captured.notes.push(fresh.length ? noteConflict(fresh) : NOTE_UNFINISHED_REBASE);
        }
        // One it began and quit: which commit it had stopped on is gone with it, and what Git had merged of that one
        // by itself can't be told from the turn's work.
        if (stops.quit && fresh.length && changes?.length) captured.notes.push(noteConflict(fresh), NOTE_UNFINISHED_REBASE);
        // The other worktrees it worked in, summed up when its end was captured (marks).
        if (captured.worked?.length) turn.places = captured.worked;
        // Who else worked in its folder, unless all it lists there is what its own edits named.
        const own = captured.ownEdits && new Set(captured.ownEdits);
        if (captured.alsoHere?.length && !(own && turn.changed?.every((p) => own.has(p)))) turn.others = captured.alsoHere;
        if (captured.notOurs?.length) turn.notOurs = captured.notOurs;
        delete captured.worked;
        delete captured.alsoHere;
        delete captured.ownEdits;
        delete captured.notOurs;
        delete captured.edited;
        // What it changed on its own, worked out now and kept with it (TurnOwn): while its reflog says where HEAD went
        // and the repository has the commits. Where that can't be done now, it is when the turn is first shown.
        if (!this.stopped && turn.start.tree && captured.tree) await this.workOut(turn, Date.now() + END_BUDGET_MS, true).catch(() => undefined);
        if (!this.stopped) this.persist(turn);
    }

    /**
     * Whether the turn's snapshot read every one of `edited` (repository-relative): each is one it lists, or one its
     * start or its end has (it was there to be read). One neither has was made and removed during the turn: read had
     * it been there, unless Git ignores it, or a capture left something out (it's in neither tree either).
     */
    private async readAll(turn: SnapshotTurn, edited: string[], deadline: number): Promise<boolean> {
        const listed = new Set(turn.changed);
        let rest = [...new Set(edited)].filter((p) => !listed.has(p));
        if (!rest.length) return true;
        if (rest.length > EDITS_LOOKED_UP || !rest.every(safePath) || !turn.end?.tree || !turn.start.tree) return false;
        for (const side of turn.start.tree === turn.end.tree ? [turn.start] : [turn.start, turn.end]) {
            const found = await this.entriesIn(side, rest);
            rest = rest.filter((p) => !found.get(p));
            if (!rest.length) return true;
        }
        if (turn.start.incomplete || turn.end.incomplete) return false;
        const ignored = await git(turn.end.root ?? this.repo.root ?? this.cwd, ["check-ignore", "-z", "--stdin"], { input: rest.join("\0") + "\0", deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
        // 1: none of them is ignored.
        return ignored.code === 1 && !ignored.cut && !ignored.out.length;
    }

    /**
     * Each nearby worktree's token (turn-places.ts: HEAD, branch, what's staged), and the time on the file system's
     * clock; and, at the end of a turn that's open, the ones it worked in (reached, and new, or changed since it
     * began), summed up now: at a steering boundary the next turn may already be under way by the time this one is
     * finished, and what it does isn't this one's. Only reached worktrees can be worked in, so only they have their
     * files looked at, and an end no turn starts from (`whole` false) takes tokens of only those. Not when either end
     * went unmarked.
     */
    /** `endedAt`: when the turn ended (its end was asked for), as far as who else worked meanwhile goes. */
    private async marks(captured: TurnCapture | undefined, reached: Reach = noReach(), whole = true, endedAt = Date.now()): Promise<TurnCapture | undefined> {
        this.markEdits(captured, reached, endedAt);
        if (!captured?.root || this.stopped) return captured;
        // Record this folder's HEAD reflog offset at every capture (0 git spawns): gives exact turn boundaries.
        const ownReflog = await folderReflogMark(captured.root);
        if (ownReflog) captured.reflog = ownReflog;
        if (!this.folder.worktreesListed) return captured;
        const deadline = Date.now() + 1500;
        // First: whatever changes after this counts as after it.
        const since = await this.objects.clock();
        const root = captured.root;
        // At a turn's start, only that they're there: whether one moved is told at the end, for those it reached, by
        // when their files were written (movedSince). Many sessions in many worktrees of one repository would otherwise
        // each check and read every worktree at every turn's start. Checked and read now: the ones the turn that ends
        // here reached, and all of them when the clock couldn't be read.
        const lazy = whole && since !== undefined;
        const start = this.active?.start;
        const listed = this.folder.worktrees;
        const folders = [root, ...listed.map((w) => w.path)];
        const reachedOnes = start && reachSize(reached) ? reachedPlaces(listed, folders, [...reached.named, ...reached.files, ...reached.made]) : [];
        // Only folders that really are those worktrees are read (one swapped for a link isn't); the rest go unmarked.
        const verify = (ws: readonly Worktree[]) => eachLimited(ws, 4, (w) => this.checks.check(root, w)).then((all) => all.filter((w): w is Checked => w !== undefined));
        const candidates = await verify(reachedOnes);
        // As a turn begins, the first MAX_PLACES (each one's token and where its reflog ends, kept with the turn); the
        // others it reaches are looked at as it ends all the same (listed then: there already; headAt).
        const first = listed.slice(0, MAX_PLACES);
        const marked: Worktree[] = whole ? (lazy ? first : await verify(first)) : candidates;
        const byPath = new Map(candidates.map((w) => [w.path, w]));
        const tokens = await eachLimited(marked, 4, (w) => {
            const c = byPath.get(w.path) ?? (lazy ? undefined : (w as Checked));
            return c ? token(c, deadline) : Promise.resolve(THERE);
        });
        const after = Object.fromEntries(marked.map((w, i) => [w.path, tokens[i]!]));
        captured.places = after;
        if (whole) this.listedAt.set(captured, new Set(listed.map((w) => w.path)));
        // Where a turn starts: where each one's commits stood, for what it commits there to be told from what was there.
        if (whole) {
            const marks = await eachLimited(marked, 4, reflogMark);
            captured.reflogs = Object.fromEntries(marked.flatMap((w, i) => (marks[i] ? [[w.path, marks[i]!]] : [])));
        }
        if (since !== undefined) captured.since = String(since);
        const before = start?.places;
        if (before && !this.stopped) {
            const from = start.since !== undefined && /^\d+$/.test(start.since) ? BigInt(start.since) : undefined;
            // Where it wrote: a file an edit named, or a folder a command ran in or named. Only being in a folder isn't.
            const wrote = new Set(reachedPlaces(candidates, folders, [...reached.named, ...reached.files]).map((w) => w.path));
            const made = new Set(reachedPlaces(candidates, folders, [...reached.made]).map((w) => w.path));
            // Where it wrote, or a worktree it made: new since it began, or its HEAD, branch or staging moved, or any of its
            // files changed since. A new one it only moved into is another's (made by another session meanwhile).
            // Not marked as it began (past MAX_PLACES): there already if it was listed then, else new; no telling, not looked at.
            const listedThen = this.listedAt.get(start);
            const listedOf = (w: Worktree) => (w.path in before ? before[w.path] : !listedThen ? UNKNOWN : listedThen.has(w.path) ? THERE : undefined);
            // One not listed then that its own reflog says was there before the turn began (a start that took an older list
            // again) was there all the same: what was committed there before isn't the turn's. Git stamps it to the second:
            // made in the second the turn began, it may be the turn's own.
            const unlisted = candidates.filter((w) => listedOf(w) === undefined && wrote.has(w.path) && !made.has(w.path));
            const madeAts = await eachLimited(unlisted, 4, (w) => madeAt(w).catch(() => undefined));
            const older = new Set(unlisted.filter((_, i) => madeAts[i] !== undefined && madeAts[i]! < Math.floor(this.active!.startedAt / 1000)).map((w) => w.path));
            const wasOf = (w: Worktree) => (older.has(w.path) ? THERE : listedOf(w));
            const changed = await eachLimited(candidates, 4, async (w) => {
                const was = wasOf(w), now = after[w.path];
                if (was === UNKNOWN || now === UNKNOWN) return false;
                if (!wrote.has(w.path) && !made.has(w.path)) return false;
                if (was === undefined) return true;
                if (was === THERE || now === THERE) {
                    if (from === undefined) return false;
                    if ((await movedSince(w, from)) === true) return true;
                } else if (was !== now) return true;
                return from !== undefined && (await changedSince(w, from, deadline)) === true;
            });
            const changedOnes = candidates.filter((_, i) => changed[i]);
            if (changedOnes.length) {
                await this.summarizePlaces(captured, { root, reached, endedAt, start, folders, changedOnes, made, from, wasOf });
            }
        }
        return captured;
    }

    private markEdits(captured: TurnCapture | undefined, reached: Reach, endedAt: number) {
        // At the end of a turn that's open: who else worked in the session's folder while it ran. Its snapshot sees what
        // they changed there as much as what the turn did.
        if (captured?.root && this.active && !this.stopped && this.others) {
            try {
                const all = [captured.root, ...this.folder.worktrees.map((w) => w.path)];
                const here = this.others([this.cwd], this.active.startedAt, all, endedAt).get(this.cwd);
                const root = captured.root;
                const holder = holderOf([root, ...this.folder.worktrees.filter((w) => w.path !== root).map((w) => w.path)]);
                const inRoot = (p: string) => holder(p)?.folder === root;
                const edits = [...reached.files].filter(inRoot).map((p) => holder(p)!.rel);
                // The files others' edits named there are theirs, but the ones it edited too.
                const theirs = [...new Set((here?.files ?? []).filter(inRoot).map((p) => holder(p)!.rel))].filter((p) => !edits.includes(p));
                if (theirs.length) captured.notOurs = theirs;
                if (here?.who.length) {
                    captured.alsoHere = here.who.slice(0, 8);
                    // Where its every write in the folder was an edit, the files it lists that those edits named are its own.
                    if (![...reached.named].some(inRoot) && edits.length) captured.ownEdits = edits;
                }
            } catch {
                // Not known: nothing said.
            }
        }
        // The files its edits wrote in the folder (not another worktree's), for whether its snapshot read them all
        // (editsSeen). Not where some of what it reached went unkept: which those were isn't known.
        if (captured?.root && reached.files.size && reachSize(reached) < MAX_REACHED) {
            const root = captured.root;
            const holder = holderOf([root, ...this.folder.worktrees.filter((w) => w.path !== root).map((w) => w.path)]);
            captured.edited = [...reached.files].flatMap((p) => {
                const h = holder(p);
                return h?.folder === root ? [h.rel] : [];
            });
        }
    }

    private async summarizePlaces(captured: TurnCapture, context: {
        root: string;
        reached: Reach;
        endedAt: number;
        start: TurnCapture;
        folders: string[];
        changedOnes: Checked[];
        made: Set<string>;
        from?: bigint;
        wasOf: (w: Worktree) => string | undefined;
    }) {
        const { root, reached, endedAt, start, folders, changedOnes, made, from, wasOf } = context;
        const until = Date.now() + 3000;
        // Where its every write named its file, just those files are its own: another session can be at work there too.
        const holder = holderOf(folders);
        const loose = new Set([...reached.named].map((p) => holder(p)?.folder));
        const files = new Map<string, Set<string>>();
        for (const p of reached.files) {
            const at = holder(p);
            if (at && at.rel && !at.rel.startsWith("..")) files.set(at.folder, (files.get(at.folder) ?? new Set()).add(at.rel));
        }
        // One another session made is that session's: here only the files this turn's own edits named, so one it
        // only ran commands in is no place of its (what was committed there meanwhile isn't its work).
        const asked = changedOnes.filter((w) => !w.main && !made.has(w.path));
        const anothers = asked.length && this.anothers ? await this.anothers(asked.map((w) => ({ path: w.path, gitDir: w.gitDir }))).catch(() => undefined) : undefined;
        const worked = changedOnes.filter((w) => !anothers?.has(w.path) || files.get(w.path)?.size);
        for (const w of worked) if (anothers?.has(w.path)) loose.delete(w.path);
        const startedAt = this.active!.startedAt;
        // Where its reflog ended as the turn began; a worktree new since then, from its first entry (where it was made).
        const mark = (w: Checked) => {
            if (wasOf(w) === undefined) return { gitDir: w.gitDir, size: 0 };
            const m = start.reflogs?.[w.path];
            return m && typeof m.gitDir === "string" && typeof m.size === "number" ? m : undefined;
        };
        // Where it ran a command in a worktree that was there already, what it did can't be told from what others there
        // did: who they are, asked now, as it ends (not once the summaries below are done).
        const shared = worked.filter((w) => loose.has(w.path)).map((w) => w.path);
        let who: Map<string, OthersIn> | undefined;
        try {
            who = shared.length ? this.others?.(shared, startedAt, folders, endedAt) : undefined;
        } catch {
            who = undefined;
        }
        // Others' edits there are theirs: off its list.
        const theirs = (w: Worktree) => new Set((who?.get(w.path)?.files ?? []).map((p) => holder(p)).filter((h) => h?.folder === w.path).map((h) => h!.rel).filter((p) => !files.get(w.path)?.has(p)));
        captured.worked = await eachLimited(worked, 4, async (w) => summarize(w, until, { startedAt, endedAt, since: from, mark: mark(w), endMark: await folderReflogMark(w.real), files: loose.has(w.path) ? undefined : files.get(w.path), theirs: theirs(w), prior: await this.leftThere(w, mark(w), until).catch(() => undefined) }));
        for (const [i, place] of captured.worked.entries()) {
            const them = who?.get(place.path)?.who;
            if (them?.length) place.others = them.slice(0, 8);
            // Its files as it left them, kept: its review shows them so, whatever later turns do there.
            const read = placeBaselines.get(place);
            const frozen = await this.freeze(worked[i]!, place, root, until).catch(() => undefined);
            if (frozen) place.frozen = frozen;
            // And, where it moved HEAD there, earlier turns' files as that left them (a switch took them out of the folder).
            if (frozen && read?.moved) {
                const moved = await this.keepMoved(read.moved, read.bufs, read.left).catch(() => undefined);
                if (moved) place.moved = moved;
            }
            // What was read to sum it up has served, kept or not: not held for as long as the turn is.
            placeBaselines.delete(place);
        }
        // Retain places with own changes, commits, disclosures, or warnings (for cards & session boundaries), and
        // those that hand on what earlier turns left there (moves that cancel out leave nothing else to say).
        captured.worked = captured.worked.filter((p) => p.files !== 0 || p.commits || p.setAside || p.notes?.length || p.moved);
    }

    /**
     * A worktree's files as the session's earlier turns left them (TurnPlace.frozen), the newest turn's first, back to
     * where something other than a commit moved its HEAD (a pull, a switch, a reset: what's there since isn't what a
     * turn left). `startMark`: where its reflog ended as the open turn began.
     */
    private async leftThere(w: Checked, startMark: ReflogMark | undefined, deadline: number): Promise<PriorFiles | undefined> {
        const open = this.active;
        if (!open || !startMark || startMark.size <= 0) return undefined;
        const log = await lstat(join(w.gitDir, "logs", "HEAD")).catch(() => undefined);
        if (!log?.isFile() || log.size < startMark.size) return undefined;
        const entries = new Map<string, Entry | undefined>();
        /** What was committed there since (by anyone): a file a commit changed starts as the commit has it. */
        const committed = new Set<string>();
        let looked = 0;
        for (const t of this.list().reverse()) {
            if (t.id >= open.id || t.rewound) continue;
            const place = t.places?.find((p) => p.path === w.path);
            if (!place) continue;
            const end = place.endMark;
            if (!end || end.size > startMark.size || ++looked > 8) break;
            if (end.size < startMark.size) {
                const between = await readReflogEntries(w.gitDir, { start: end, end: startMark });
                // Any reset, one to where it was too (it may have thrown away what a turn left uncommitted).
                if (between.some((e) => /^reset:/.test(e.msg)) || (await classifyReflogMoves(w.real, between, deadline, w)).moves.length) break;
                if (between.length) for (const p of (await diffTreeEntries(w.real, between[0]!.from, between.at(-1)!.to, deadline, w)).keys()) committed.add(p);
            }
            for (const [path, f] of Object.entries({ ...place.moved, ...place.frozen })) if (!entries.has(path) && !committed.has(path)) entries.set(path, f.n ? { mode: f.n[0], oid: f.n[1] } : undefined);
        }
        if (!entries.size) return undefined;
        const root = this.repo.root ?? this.cwd;
        return { entries, load: (oids) => blobs(root, oids, deadline, this.objects.readEnv()) };
    }

    private async compare(turn: SnapshotTurn, deadline: number, trees?: Set<string>): Promise<Change[]> {
        if (!turn.end) return [];
        if (turn.start.tree && turn.start.tree === turn.end.tree && !Object.keys(turn.start.skipped).length && !Object.keys(turn.end.skipped).length) return [];
        const differs = await this.objects.differ(turn.start, turn.end, deadline, trees);
        const skipped = pathMap(turn.start.skipped, turn.end.skipped);
        const changes: Change[] = [];
        // A path left out on one side isn't in that side's tree, so it differs; one left out of both is in neither.
        for (const path of new Set([...differs.keys(), ...Object.keys(skipped)])) {
            const { old, now } = differs.get(path) ?? {};
            if (stood(turn.start, turn.end, path)) continue;
            if (!Object.hasOwn(skipped, path) && old?.oid === now?.oid && old?.mode === now?.mode) continue;
            changes.push({ path, old, now, indexed: true, change: Object.hasOwn(skipped, path) ? "modified" : !old ? "added" : !now ? "deleted" : old.mode.slice(0, 3) !== now.mode.slice(0, 3) ? "typechange" : "modified", note: skipped[path], kind: (now ?? old)?.mode === "120000" ? "link" : undefined });
        }
        return changes.sort((a, b) => a.path.localeCompare(b.path));
    }

    // -----------------------------------------------------------------------
    // Restoring files (rewind-files.ts): only ever on the user's asking, never as a turn runs.

    /** The turn its prompt's checkpoint `id` started. */
    turn(id: number): SnapshotTurn | undefined {
        return this.turns.get(id);
    }

    /** The files as they are now, outside any turn, after what's been asked for already (a turn's end). */
    current(): Promise<TurnCapture | undefined> {
        let captured: TurnCapture | undefined;
        return this.record(async () => {
            if (!this.stopped && !this.active) captured = await this.folder.capture(true, false);
        }).then(() => captured);
    }

    /** What differs between two captures of this repository, by repository-relative path; a side without the file has no entry. */
    between(a: TurnCapture, b: TurnCapture): Promise<Map<string, { old?: Entry; now?: Entry }>> {
        if (a.tree === b.tree) return Promise.resolve(new Map());
        return this.objects.differ(a, b, Date.now() + 20_000);
    }

    /** Each of `paths`' entry in a capture's tree (none where it has no such file). */
    entriesIn(c: TurnCapture, paths: string[]) {
        return this.objects.entriesIn(c, paths);
    }

    /** A file version's bytes, from this session's objects or the repository's, checked against its id. */
    blob(oid: string) {
        return this.objects.blob(oid);
    }

    /** These versions copied into this session's own objects, so they outlast the repository's (what a restore can be undone to). */
    async keepVersions(entries: Entry[]): Promise<void> {
        if (!entries.length) return;
        await this.objects.keep(entries.map((now) => ({ path: "", change: "modified", now })), this.repo.root ?? this.cwd, Date.now() + END_BUDGET_MS);
    }

    changes(req: { scope: GitScope; turnId?: number; path?: string; ignoreWhitespace?: boolean; full?: boolean }): Promise<GitChangesInfo> {
        return coalesce(this.inflight, JSON.stringify(req), () => this.collect(req));
    }

    // -----------------------------------------------------------------------
    // A turn's answer, kept with it (TurnOwn); the views are made of these.

    /** Answers being worked out, by turn: a card and its Turn N ask at once, and it's worked out once. */
    private answering = new Map<number, Promise<Answer>>();

    /** A turn's answer: the one kept with it, or worked out now (and kept, where it can be). The turn has both its trees. */
    private answer(turn: SnapshotTurn, deadline: number): Promise<Answer> {
        if (turn.own) return Promise.resolve({ own: turn.own });
        let work = this.answering.get(turn.id);
        if (!work) {
            work = this.workOut(turn, deadline, false).finally(() => this.answering.delete(turn.id));
            this.answering.set(turn.id, work);
        }
        return work;
    }

    /** `work` in its turn among the captures (record): what writes this session's objects never runs beside one. */
    private async queued<T>(work: () => Promise<T>): Promise<T> {
        let out!: T;
        await this.record(async () => { out = await work(); });
        return out;
    }

    /**
     * A turn's answer worked out, and kept with it: the versions it names are copied into this session's own objects
     * (those made here, and those read from the repository's commits), and the turn is saved with it. Not kept where
     * Git couldn't be read, time ran out or a version couldn't be stored: it's worked out again the next time then.
     * `inQueue`: called from the captures' queue (finish), which saves the turn itself.
     */
    private async workOut(turn: SnapshotTurn, deadline: number, inQueue: boolean): Promise<Answer> {
        await this.repo.ensureLocated(deadline);
        const span = await this.computeSpan(turn, deadline);
        const kept = (e?: Entry): Kept | undefined => (e ? [e.mode, e.oid] : undefined);
        const file = (old?: Entry, now?: Entry, note?: string, raw?: Entry): OwnFile => ({ ...(old ? { o: kept(old) } : {}), ...(now ? { n: kept(now) } : {}), ...(raw ? { r: kept(raw) } : {}), ...(note ? { note } : {}) });
        const leftAs = (l: { at: string; on?: string; files: Map<string, { old?: Entry; now?: Entry }> }) => ({ at: l.at, ...(l.on ? { on: l.on } : {}), files: Object.fromEntries([...l.files].sort(([a], [b]) => a.localeCompare(b)).map(([p, f]) => [p, file(f.old, f.now)])) });
        const own: TurnOwn = {
            v: 1,
            files: Object.fromEntries(span.changes.map((c) => [c.path, file(c.old, c.now, c.note, span.raws.get(c.path))])),
            ...(span.left.length ? { left: span.left.map(leftAs) } : {}),
            ...(span.aside.length ? { aside: span.aside } : {}),
            ...(span.conflicts.length ? { conflicts: span.conflicts } : {}),
            ...(span.ambiguousReset ? { ambiguous: true as const } : {}),
        };
        const entries = [...span.changes.flatMap((c) => [c.old, c.now]), ...span.left.flatMap((l) => [...l.files.values()].flatMap((f) => [f.old, f.now]))].filter((e): e is Entry => !!e);
        // It ended a merge or rebase an earlier turn left stopped: the files unmerged then, told once over those turns.
        const over = turn.concludes && !span.unread ? await this.concluded(turn, turn.concludes, deadline).catch(() => undefined) : undefined;
        if (over) {
            own.over = { since: over.since, paths: over.paths, files: Object.fromEntries(over.changes.map((c) => [c.path, file(c.old, c.now, undefined, over.raws.get(c.path))])), ...(over.left.length ? { left: over.left.map(leftAs) } : {}), ...(over.conflicts.length ? { conflicts: over.conflicts } : {}), ...(over.whole ? { whole: true as const } : {}), aside: over.aside };
            entries.push(...[...over.changes.flatMap((c) => [c.old, c.now]), ...over.left.flatMap((l) => [...l.files.values()].flatMap((f) => [f.old, f.now]))].filter((e): e is Entry => !!e));
            for (const [oid, buf] of over.made) span.syntheticBlobs.set(oid, buf);
        }
        const keep = async (): Promise<boolean> => {
            if (this.stopped || span.unread || Date.now() >= deadline) return false;
            try {
                await this.view.keepBlobs(entries, span.syntheticBlobs, turn.start.root ?? this.repo.root ?? this.cwd, deadline);
            } catch {
                return false;
            }
            if (this.stopped) return false;
            turn.own = own;
            if (!inQueue) this.persist(turn);
            return true;
        };
        if (inQueue ? await keep() : await this.queued(keep)) return { own };
        return { own, made: span.syntheticBlobs, ...(span.unread ? { unread: true } : {}) };
    }

    /**
     * The files Git couldn't merge while a merge or rebase was stopped (`c`), over every turn from the one that began it
     * to `turn`, which ended it: as one turn from the first one's start to this one's end would be told (computeSpan),
     * with all their moves of HEAD. Only where that is the same thing: nothing moved HEAD between the turns, and each
     * file is, where one of them ends and the next begins, the same. A file that isn't is left as the turns told it
     * (`paths` may be none). `aside`: the moves of HEAD left out over all those turns, each said once.
     */
    private async concluded(turn: SnapshotTurn, c: Stops, deadline: number): Promise<{ since: number; paths: string[]; changes: { path: string; old?: Entry; now?: Entry }[]; raws: Map<string, Entry>; conflicts: string[]; whole: boolean; aside: MoveKind[]; left: { at: string; on?: string; files: Map<string, { old?: Entry; now?: Entry }> }[]; made: Map<string, Buffer> } | undefined> {
        const all = [...this.turns.values()];
        const from = all.findIndex((t) => t.id === c.since), to = all.findIndex((t) => t.id === turn.id);
        if (from < 0 || to <= from || !turn.end) return undefined;
        const run = [...all.slice(from, to), turn];
        if (run.some((t) => !t.end || t.rewound || !t.start.tree || !t.end.tree || t.start.incomplete || t.end.incomplete)) return undefined;
        for (let i = 1; i < run.length; i++) {
            const a = run[i - 1]!.end!.reflog, b = run[i]!.start.reflog;
            if (!a || !b || a.gitDir !== b.gitDir || a.size !== b.size) return undefined;
        }
        // (A turn with more moves than are kept with it: read from the reflog each time, and not told here.)
        if (run.some((t) => !t.moved && t.start.reflog && t.end!.reflog && t.start.reflog.size !== t.end!.reflog.size)) return undefined;
        let paths = c.unmerged;
        for (let i = 1; i < run.length && paths.length; i++) {
            const [was, is] = await Promise.all([this.entriesIn(run[i - 1]!.end!, paths), this.entriesIn(run[i]!.start, paths)]);
            paths = paths.filter((p) => sameEntry(was.get(p), is.get(p)));
        }
        const moved = run.flatMap((t) => t.moved ?? []);
        const notOurs = [...new Set(run.flatMap((t) => t.notOurs ?? []))];
        const whole: SnapshotTurn = { version: 2, id: turn.id, prompt: "", startedAt: run[0]!.startedAt, endedAt: turn.endedAt, start: run[0]!.start, end: turn.end, ...(moved.length ? { moved } : {}), ...(notOurs.length ? { notOurs } : {}) };
        const span = await this.computeSpan(whole, deadline);
        if (span.unread) return undefined;
        // (One that couldn't be captured stays as the turns said.)
        const noted = new Set(span.changes.filter((ch) => ch.note).map((ch) => ch.path));
        paths = paths.filter((p) => !noted.has(p) && !theirsIn(run, p));
        const set = new Set(paths);
        const left = span.left.map((l) => ({ ...l, files: new Map([...l.files].filter(([p]) => set.has(p))) })).filter((l) => l.files.size);
        return { since: c.since, paths, changes: span.changes.filter((ch) => set.has(ch.path)), raws: span.raws, conflicts: span.conflicts.filter((p) => set.has(p)), whole: paths.length > 0 && paths.length === c.unmerged.length, aside: span.aside, left, made: span.syntheticBlobs };
    }

    /** The notes a turn's answer carries: what may be in it that isn't its own. */
    private ownNotes(owns: readonly TurnOwn[], unread: boolean): string[] {
        const conflicts = [...new Set(owns.flatMap((o) => o.conflicts ?? []))];
        return [
            ...(conflicts.length === 1 ? [`May include merged-in lines in ${conflicts[0]}.`] : conflicts.length > 1 ? [`May include merged-in lines in ${conflicts.length} files.`] : []),
            ...(owns.some((o) => o.ambiguous) ? ["May include changes from a reset."] : []),
            ...(unread ? [NOTE_UNREAD] : []),
        ];
    }

    private async collect(req: { scope: GitScope; turnId?: number; path?: string; ignoreWhitespace?: boolean; full?: boolean }): Promise<GitChangesInfo> {
        // A turn's closing capture may still be under way.
        await this.settled();
        const turns = this.shown();
        if (req.scope === "session") return this.collectSession(req, turns);
        const turn = req.scope === "last-turn" ? turns.at(-1) : this.turns.get(req.turnId!);
        const out: GitChangesInfo = { repo: true, scope: req.scope, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, turns: turns.map(({ id, prompt, startedAt, endedAt }) => ({ id, prompt, startedAt, endedAt })), turnId: turn?.id, snapshotAvailable: false, notes: [] };
        if (!turn) {
            const repo = await git(this.cwd, ["rev-parse", "--show-toplevel"], { privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
            out.repo = repo.code === 0;
            out.notes!.push("No snapshot was recorded for this turn.");
            out.incomplete = true;
            return out;
        }
        out.incomplete = partial(turn) || !!this.failure;
        if (turn.places?.length) out.places = turn.places;
        if (turn.others?.length) out.others = turn.others;
        if (turn.editsSeen) out.editsSeen = true;
        out.notes!.push(...turn.start.notes, ...(turn.end?.notes ?? []), ...(this.failure ? [this.failure] : []));
        const omissions = leftOut(turn);
        for (const { path, reason } of omissions.slice(0, 20)) out.notes!.push(`Not captured: ${path}: ${reason}`);
        if (omissions.length > 20) out.notes!.push(`${omissions.length - 20} other paths were not captured.`);
        if (!turn.end) { out.notes!.push("The turn is still running, or ended without a closing snapshot."); return out; }
        const deadline = Date.now() + 20_000;
        try {
            if (!turn.start.tree || !turn.end.tree) throw new Error("This turn has an incomplete snapshot with no tree.");
            await this.repo.ensureLocated(deadline);
            const a = await this.answer(turn, deadline);
            const setAside = setAsideLine(a.own.aside ?? []);
            if (setAside) out.setAside = setAside;
            out.notes!.push(...this.ownNotes([a.own], !!a.unread));
            const root = turn.start.root ?? this.cwd, here = canonical(this.cwd);
            const shown = (path: string) => relative(here, join(root, path)) || ".";
            await this.view.renderListed(out, await this.view.renamed(this.view.turnListed(a.own), root, a.made, deadline), { root, folder: root, shown, wanted: req.path && isAbsolute(req.path) ? relative(here, req.path) : req.path, req, deadline, made: a.made ?? new Map(), own: !a.made, missing: "Snapshot object is missing; this turn is incomplete.", marks: "left" });
        } catch (e) {
            out.incomplete = true;
            out.notes!.push((e as Error).message);
        }
        out.notes = [...new Set(out.notes)];
        return out;
    }

    /** The session's view as last drawn (newest last), by what it's made of; the folder is compared again each time. */
    private drawn = new Map<string, { out: GitChangesInfo; listed: Listed[] }>();

    /**
     * The session's view: what its turns wrote, as recorded. Its finished turns' own answers, combined in order (fold):
     * so it adds up to what their cards say, lists no file that no turn's answer lists, and stays as it is whatever is
     * done to the folder between turns. Each file is then compared with the folder as it is now, and marked where the
     * two differ (GitFileDiff.since).
     */
    private async collectSession(req: { path?: string; ignoreWhitespace?: boolean; full?: boolean }, turns: SnapshotTurn[]): Promise<GitChangesInfo> {
        const out: GitChangesInfo = { repo: true, scope: "session", files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, turns: turns.map(({ id, prompt, startedAt, endedAt }) => ({ id, prompt, startedAt, endedAt })), snapshotAvailable: false, notes: [] };
        const ended = turns.filter((t) => t.end);
        if (!ended.length) {
            const repo = await git(this.cwd, ["rev-parse", "--show-toplevel"], { privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
            out.repo = repo.code === 0;
            out.notes!.push("No turn of this session has finished with a snapshot yet.");
            return out;
        }
        const nth = (t: SnapshotTurn) => turns.indexOf(t) + 1;
        // A turn with no capture at one end has no answer, and one cut off before its end none either (not the one
        // that's running): nothing of theirs is listed, and the view says which.
        const without = turns.filter((t) => (t.end ? !t.start.tree || !t.end.tree : t.id !== this.active?.id)).map(nth);
        const whole = ended.filter((t) => t.start.tree && t.end!.tree);
        if (!whole.length) {
            out.incomplete = true;
            out.notes!.push("No turn of this session has a complete snapshot to compare.", ...(this.failure ? [this.failure] : []));
            return out;
        }
        const root = whole[0]!.start.root ?? this.cwd;
        const here = canonical(this.cwd);
        const shown = (path: string) => relative(here, join(root, path)) || ".";
        const wanted = req.path && isAbsolute(req.path) ? relative(here, req.path) : req.path;
        // Each turn's own answer has a budget of its own: a session from before answers were kept works them all out once.
        const until = Date.now() + 60_000;
        const parts: { n: number; id: number; own: TurnOwn }[] = [];
        const made = new Map<string, Buffer>();
        const errors: string[] = [];
        let unread = false, kept = true;
        for (const t of whole) {
            try {
                if (Date.now() >= until) throw new Error("Looking for changes took too long in this folder.");
                const a = await this.answer(t, Math.min(until, Date.now() + 20_000));
                parts.push({ n: nth(t), id: t.id, own: a.own });
                for (const [oid, buf] of a.made ?? []) made.set(oid, buf);
                if (a.unread) unread = true;
                if (!t.own) kept = false;
            } catch (e) {
                without.push(nth(t));
                errors.push((e as Error).message.replace("this turn is incomplete", "this view is incomplete"));
            }
        }
        without.sort((a, b) => a - b);
        out.incomplete = whole.some(partial) || !!this.failure || without.length > 0;
        if (without.length) out.notes!.push(`${without.length === 1 ? `Turn ${without[0]} has` : `Turns ${without.join(", ")} have`} no complete snapshot: not listed.`);
        // What a turn said of a merge or rebase it left stopped is settled once a later one ended it and tells its files (TurnOwn.over).
        const told = overridden(parts.map((p) => ({ id: p.id, over: p.own.over })));
        const settled = new Set([...told.by].filter((i) => parts[i]!.own.over!.whole).flatMap((i) => { const from = parts.findIndex((p) => p.id === parts[i]!.own.over!.since); return parts.slice(from, i).map((p) => p.id); }));
        // (A conflict it named is no longer one once a later turn ended that merge or rebase, however its files are told.)
        // Nor once the last turn ended with none of its files in conflict any more (settled by hand, say).
        const over = new Set(whole.flatMap((t) => (t.concludes ? whole.filter((u) => u.id >= t.concludes!.since && u.id < t.id).map((u) => u.id) : [])));
        const last = whole.at(-1), stuck = new Set(last?.stuck?.paths);
        const gone = (t: SnapshotTurn) => over.has(t.id) || (t !== last && !t.stuck?.paths.some((p) => stuck.has(p)));
        out.notes!.push(...whole.flatMap((t) => [...t.start.notes, ...t.end!.notes.filter((n) => !(settled.has(t.id) && STOP_NOTES.includes(n)) && !(isConflictNote(n) && gone(t)))]), ...(this.failure ? [this.failure] : []), ...errors);
        const omissions = [...new Map(whole.flatMap(leftOut).map((o) => [o.path, o.reason]))];
        for (const [path, reason] of omissions.slice(0, 20)) out.notes!.push(`Not captured: ${path}: ${reason}`);
        if (omissions.length > 20) out.notes!.push(`${omissions.length - 20} other paths were not captured.`);
        // (The moves of a merge or rebase that ran through several turns: as one turn that did it all would say them.)
        const setAside = setAsideLine(parts.flatMap((p, i) => (told.moves[i] === undefined ? (p.own.aside ?? []) : told.moves[i] === i ? p.own.over!.aside! : [])));
        if (setAside) out.setAside = setAside;
        // (What a turn said of a file that's told over several turns instead goes with it: what that telling says stands.)
        out.notes!.push(...this.ownNotes(parts.map((p, i) => (told.cut[i] ? { ...p.own, conflicts: [...(p.own.conflicts ?? []).filter((c) => !told.cut[i]!.has(c)), ...(told.by.has(i) ? (p.own.over!.conflicts ?? []) : [])] } : p.own)), unread));
        out.notes = [...new Set(out.notes)];
        const deadline = Math.max(until, Date.now() + 20_000);
        const key = JSON.stringify([parts.map((p) => [p.n, whole.find((t) => nth(t) === p.n)!.id]), without, !!req.ignoreWhitespace, !!req.full, wanted ?? null, this.failure ?? null]);
        const had = wanted === undefined ? this.drawn.get(key) : undefined;
        let fine = kept && !unread;
        try {
            await this.repo.ensureLocated(deadline);
            const asked = this.view.unanswered;
            const listed = had?.listed ?? (await this.view.renamed(await this.view.fold(parts.map((p) => ({ n: p.n, id: p.id, files: p.own.files, left: p.own.left, over: p.own.over })), deadline, made), root, made, deadline));
            if (this.view.unanswered !== asked) fine = false;
            if (had) {
                // Drawn before from the same answers: only the folder is looked at again.
                Object.assign(out, { files: had.out.files.map((f) => { const { since: _, ...rest } = f; return rest; }), added: had.out.added, removed: had.out.removed, more: had.out.more, snapshotAvailable: true });
                await this.view.markSince(out.files, listed, root, shown, deadline);
            } else {
                await this.view.renderListed(out, listed, { root, folder: root, shown, wanted, req, deadline, made, own: kept, missing: "Snapshot object is missing.", marks: "all", onMissing: () => { fine = false; } });
                if (wanted === undefined && fine) {
                    this.drawn.delete(key);
                    this.drawn.set(key, { out: { ...out, files: out.files.map((f) => ({ ...f })) }, listed });
                    // Two: with whitespace shown and without.
                    if (this.drawn.size > 2) this.drawn.delete(this.drawn.keys().next().value!);
                }
            }
        } catch (e) {
            out.incomplete = true;
            out.notes!.push((e as Error).message.replace("this turn is incomplete", "this view is incomplete"));
        }
        out.notes = [...new Set(out.notes)];
        return out;
    }
}
