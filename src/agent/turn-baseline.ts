// What a turn changed on its own, separate from external Git history brought in while it ran: fast-forwards, merge
// commits, pulls, rebases, branch switches and working-tree resets.
//
// Rather than filtering the file list after diffing start -> end (which over-counts lines when a turn also edits
// a brought-in file, or drops files edited on both sides), this transports the opening baseline across each
// external HEAD transition in chronological order:
//   - Files untouched before a transition advance directly to the transition's target commit (0 blob reads).
//   - Files modified before AND touched by the transition use a clean three-way line merge (in-process, no
//     filters or hooks) so the diff from transported baseline to closing snapshot shows only this turn's edits.
//   - Own commits (commit, amend, initial, cherry-pick, revert), aborted rebases, soft/mixed resets, and resets
//     undoing commits made within the same span leave the baseline alone.

import { realpathSync } from "fs";
import { join, resolve } from "path";
import { blobId, blobs, git, readRegular, type Entry } from "../git/changes";
import { MAX_DIFF_INPUT, textOf } from "../git/diffs";
import { DIFF_DISTANCE_CAP, diffLines } from "../util/diff";
import type { ReflogMark } from "./turn-places";

/** A reflog line: old oid, new oid, who, timestamp (unix seconds), zone, tab, message. */
const REFLOG_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [^\t]*> (\d+) [+-]\d{4}\t(.*)$/;
const REFLOG_MAX = 16 * 1024 * 1024;
/** Reflog entries that represent the turn's own commits rather than external history brought in. */
const OWN_COMMIT = /^(?:commit(?: \((?:amend|initial|cherry-pick|reword)\))?|cherry-pick|revert|am):/;
/** A merge the turn concluded itself (`git commit` after resolving conflicts, or after `--no-commit`). */
const HAND_MERGE = /^commit \(merge\):/;
/** Rebase block boundaries in Git's HEAD reflog (including `pull --rebase`, `pull -r`, `pull` with `pull.rebase=true`). */
const REBASE_START = /^(?:rebase|pull\b[^:]*)\s+\(start\):/;
const REBASE_FINISH = /^(?:rebase|pull\b[^:]*)\s+\(finish\):/;
const REBASE_ABORT = /^(?:rebase|pull\b[^:]*)\s+\(abort\):/;
/**
 * A step inside such a block. Git writes `rebase: fast-forward` (so, whatever began the rebase) where a commit to
 * replay is on where the rebase has got to already: after one it made again just as it was (the same second), or one
 * `rebase -i` keeps.
 */
const REBASE_STEP = /^(?:(?:rebase|pull\b[^:]*)\s+\((?:pick|reword|edit|squash|fixup|continue|merge|skip|finish|abort)\):|rebase: fast-forward$)/;
/** Standalone rebase steps (continuing a rebase begun in an earlier turn): the turn's own commit work. */
const REBASE_REPLAY = /^(?:rebase|pull\b[^:]*)\s+\((?:pick|reword|edit|squash|fixup|merge)\):/;
const REBASE_CONTINUE = /^(?:rebase|pull\b[^:]*)\s+\((?:pick|reword|edit|squash|fixup|continue|merge)\):/;
const ZERO_OID = /^0+$/;
/** At most this many external transitions processed for a single turn. */
const MAX_TRANSITIONS = 64;

export type MoveKind = "merge" | "pull" | "rebase" | "checkout" | "reset";

export interface ReflogEntry {
    from: string;
    to: string;
    time: number;
    msg: string;
    /** Index into `ranges` when read via `readReflogEntries({ ranges })`, identifying the enclosing turn. */
    rangeIndex?: number;
}

/** An external Git history transition to transport the baseline across. */
export interface BroughtMove {
    kind: MoveKind;
    /** Base commit for three-way transport. */
    base: string;
    /** Incoming target commit for three-way transport. */
    theirs: string;
    /**
     * For a merge commit (P1 -> M): only paths differing between P1 and M are transported, and if
     * merge3(base, X, theirs) conflicts, merge3(P1, X, M) is tried as fallback.
     */
    restrict?: [string, string];
    /**
     * With `restrict`: the one branch merged, in a commit Git made by itself. What that did to a file is what P1 and
     * M differ in, where none of the turn's own commits changed it on either side.
     */
    whole?: true;
    /** True for `reset`: checked against the closing tree so `--soft` and `--mixed` resets are skipped. */
    isReset?: boolean;
    /** Index of the enclosing turn range (from `ReflogEntry.rangeIndex`) so resets check that turn's closing tree. */
    rangeIndex?: number;
    /**
     * A branch switch or hard reset: the folder becomes `theirs`. What the turn committed in `base` stays behind there,
     * and what it committed in `theirs` is its work still: both commits are taken without the turn's own commits
     * (`baseRoot`, `root`), and what changed between those is carried into the start state. What wasn't committed as
     * the turn began and came along (a stash put back, `switch --merge`) is merged onto it; where that can't be done
     * the file starts as `theirs` has it. Back at a commit HEAD was at before in the turn, the start state is what it
     * was there.
     */
    replace?: true;
    /**
     * The commit the turn's own commits in `theirs` were made on top of (unset when it holds none). Of any move: a
     * merge, a fast-forward or a rebase onto a commit that holds the turn's own brings those in without its lines.
     */
    root?: string;
    /** The commit the turn's own commits in `base` were made on top of (unset when it holds none). */
    baseRoot?: string;
    /**
     * A rebase: where HEAD was and where it ended. What the folder's files changed by is what those two differ in: not
     * always what came in by the history (commits it had copies of are dropped). `clean`: no step was settled by
     * hand, so nothing between the two is the turn's own writing.
     */
    rebased?: { from: string; to: string; clean: boolean; root?: string };
    /** The commit HEAD was at before the move (on the first of a merge's several): where the start state is kept for a way back. */
    leaves?: string;
    /**
     * The turn's own commits made since the move before, oldest first. A commit holds the file whole: the turn's lines,
     * and whatever of it wasn't the turn's then (left uncommitted before it). So the
     * start state as it was when each was made is kept: that, not the commit, is what such a commit would hold had
     * the turn written nothing.
     */
    owns?: string[];
    /** A merge the turn concluded by hand: where both sides changed the same lines, its resolution is the turn's work. */
    byHand?: true;
    /** Files the move leaves as they are (a merge not finished yet: those it couldn't merge). */
    skip?: string[];
    /** Part of the move before it (the commit a rebase stopped on): not said again as one more. */
    part?: true;
    /**
     * The move made the commit `makes` out of `onto`, which holds the turn's own commits on `root`: a merge made on
     * them, or their rebase. What `makes` would hold of a file had the turn written nothing is worked out with the
     * move: what `onto` would, with what the move brought in. Not the start state as the move leaves it, which has
     * what isn't committed too.
     */
    settles?: { makes: string; onto: string; root: string };
}

/**
 * Commits of the turn's own that HEAD left with nothing coming in: `at`, the one they were made on (`root`), and the
 * move it came before. `after`: `root` is one of them too, which the folder has (a rebase stopped on it): only what
 * the commits after it did is left, from that commit's files.
 */
export interface Left { at: string; root: string; before: number; after?: true; also?: { root: string; paths: string[] } }

/** One of the turn's own commits, and where among the moves it was made: before the move at index `before`. */
export interface OwnCommit {
    commit: string;
    before: number;
    rangeIndex?: number;
}

/** One file's entry as diff-tree reports it, before and after a commit transition. */
export interface TreeChange {
    path: string;
    old?: Entry;
    now?: Entry;
}

/** Current baseline state for a single path while transporting across external transitions. */
export interface BaselineEntry {
    entry?: Entry;
    /** Synthetic content when produced by an in-process three-way merge (not in git's object store). */
    buf?: Buffer;
    /** True once the entry came from a Git commit (canonical EOLs rather than raw working-tree bytes). */
    fromCommit?: boolean;
    /** True if three-way merge conflicted and baseline could not be advanced for this file. */
    conflict?: boolean;
}

export type ResetDecision = "apply" | "skip" | "ambiguous";

export interface TransportResult {
    /** Updated baseline for every path touched by any applied external transition. */
    baseline: Map<string, BaselineEntry>;
    /** Synthetic buffers keyed by their Git blob oid (for diff rendering without writing to disk). */
    syntheticBlobs: Map<string, Buffer>;
    /** External transitions that actually touched files and were applied. */
    applied: MoveKind[];
    /** Paths whose three-way baseline merge conflicted (baseline left unadvanced). */
    conflicts: string[];
    /** True when a reset to an ancestor could not be distinguished between `--soft`/`--mixed` and `--hard`. */
    ambiguousReset?: boolean;
    /** Git couldn't say what a move brought in (the repository can't be read, or time ran out): it may be counted. */
    unread?: boolean;
    /** Recorded reset mode decisions (`base:theirs` -> apply/skip/ambiguous). */
    resets?: Record<string, ResetDecision>;
    /** Paths committed by the turn's own commits (after external moves) — used for filtered files that can't be byte-compared. */
    ownCommitBlobs?: Map<string, Entry>;
    /** Work the turn committed and then switched or reset away from, in the order it left it (LeftWork). */
    left?: LeftWork[];
}

/**
 * Work a turn committed and then left: a branch switch or a reset took HEAD off its own commits. `at`: the commit HEAD
 * was on. Each file those commits changed whose change the commit the folder ended on (`head`) hasn't: as the commit left
 * would hold it had the turn written nothing but what both commits have (`old`), and as it holds it (`now`). It isn't
 * in the folder, so the folder's own comparison can't show it.
 */
export interface LeftWork {
    at: string;
    /**
     * `under`: the file as the commit those were made on has it. `shared`: the turn's work in the file that both commits
     * have, by their merge base (`was` had the turn written nothing, `has` as that commit holds it), which `old` has
     * in it; `head`, the file in the commit the folder ended on, and `alone`, what `old` is without that work. A later
     * commit there may have taken that work out again: the caller says whether `head` still has it, and where it
     * hasn't the file is left as `alone` has it.
     */
    files: Map<string, { old?: Entry; now?: Entry; under?: Entry; shared?: { was?: Entry; has?: Entry; head?: Entry; alone?: Entry } }>;
}

const isZero = (oid: string) => ZERO_OID.test(oid);

export function sameEntry(a: Entry | undefined, b: Entry | undefined): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.mode === b.mode && a.oid === b.oid;
}

function canonicalPath(p: string): string {
    try { return realpathSync(p); } catch { return resolve(p); }
}

export interface ReflogRange {
    start?: ReflogMark;
    end?: ReflogMark;
    span?: readonly [number, number];
    /** Not read (its entries are had already): it keeps its place, so the others' `rangeIndex` is theirs. */
    skip?: true;
}

/**
 * Reads HEAD reflog entries for `gitDir` within either exact byte offsets (`start`..`end`), timestamp spans,
 * or a chronological list of per-turn `ranges` (reading the reflog file once and skipping gaps between ranges).
 * Keeps `from === to` lines so rebase finish markers stay intact for grouping.
 */
export async function readReflogEntries(
    gitDir: string,
    o: {
        start?: ReflogMark;
        end?: ReflogMark;
        spans?: readonly (readonly [number, number])[];
        ranges?: readonly ReflogRange[];
        /** Called where the reflog is there and wasn't read (it's larger than is read), and a stretch of it was asked for. */
        onUnread?: () => void;
    },
): Promise<ReflogEntry[]> {
    const log = await readRegular(join(gitDir, "logs", "HEAD"), REFLOG_MAX).catch(() => undefined);
    if (!log?.buf) {
        const asked: readonly { start?: ReflogMark; end?: ReflogMark }[] = o.ranges ? o.ranges.filter((r) => !r.skip) : [o];
        if (log !== null && asked.some((r) => !(r.start && r.end && r.start.size === r.end.size))) o.onUnread?.();
        return [];
    }
    const buf = log.buf;
    const realDir = canonicalPath(gitDir);
    const validMark = (m?: ReflogMark) => m && (m.gitDir === gitDir || canonicalPath(m.gitDir) === realDir) && Number.isSafeInteger(m.size) && m.size >= 0 && m.size <= buf.length;

    const readRange = (start: ReflogMark | undefined, end: ReflogMark | undefined, spans: readonly (readonly [number, number])[] | undefined, seen?: Set<number>, rangeIndex?: number): ReflogEntry[] => {
        const hasStart = validMark(start);
        const hasEnd = validMark(end) && (!hasStart || end!.size >= start!.size);
        if (hasStart && hasEnd && start!.size === end!.size) return [];
        const baseOff = hasStart ? start!.size : 0;
        const limit = hasEnd ? end!.size : buf.length;
        const firstSec = spans?.length ? Math.min(...spans.map(([a]) => Math.floor(a / 1000))) : undefined;
        const lastSec = spans?.length ? Math.max(...spans.map(([, b]) => Math.floor(b / 1000))) : undefined;
        const inSpan = (at: number) => {
            if (hasStart && hasEnd) return true;
            if (hasStart) return lastSec === undefined || at <= lastSec;
            if (hasEnd) return firstSec === undefined || at >= firstSec;
            return !!spans?.some(([a, b]) => at >= Math.floor(a / 1000) && at <= Math.floor(b / 1000));
        };
        const out: ReflogEntry[] = [];
        let pos = baseOff;
        while (pos < limit) {
            let nl = buf.indexOf(0x0a, pos);
            if (nl === -1 || nl > limit) nl = limit;
            const lineOff = pos;
            pos = nl + 1;
            if (seen?.has(lineOff)) continue;
            const line = buf.subarray(lineOff, nl).toString("utf-8");
            const m = REFLOG_LINE.exec(line);
            if (!m) continue;
            const time = Number(m[3]);
            if (!inSpan(time)) continue;
            seen?.add(lineOff);
            out.push({ from: m[1]!, to: m[2]!, time, msg: m[4]!, ...(rangeIndex !== undefined ? { rangeIndex } : {}) });
        }
        return out;
    };

    if (o.ranges) {
        const seen = new Set<number>();
        const out: ReflogEntry[] = [];
        for (let i = 0; i < o.ranges.length; i++) {
            const r = o.ranges[i]!;
            if (r.skip) continue;
            out.push(...readRange(r.start, r.end, r.span ? [r.span] : undefined, seen, i));
        }
        return out;
    }
    return readRange(o.start, o.end, o.spans);
}

function runGit(cwd: string, args: string[], deadline: number, pin?: { gitDir: string; real: string }) {
    const privateEnv: Record<string, string> = { GIT_NO_REPLACE_OBJECTS: "1", ...(pin ? { GIT_DIR: pin.gitDir, GIT_WORK_TREE: pin.real } : {}) };
    return git(cwd, args, { deadline, maxBytes: 16 * 1024 * 1024, privateEnv });
}

/**
 * What Git said of commits by their ids (two commits' merge base, a commit's parents), kept a minute: a card, its
 * turn's view and the session's ask the same ones one after the other, and in a long history each answer takes Git a
 * while. Not kept where Git gave none.
 */
const KEPT_MS = 60_000;
/** How many files (named alike, or in its folder) are compared with one taken away, to find it under its new name. */
const RENAME_CANDIDATES = 16;
const KEPT_MAX = 512;
const kept = new Map<string, { at: number; answer: Promise<unknown> }>();
function keptOr<T>(key: string, ask: () => Promise<T>, none: (v: T) => boolean): Promise<T> {
    const hit = kept.get(key);
    if (hit && Date.now() - hit.at < KEPT_MS) return hit.answer as Promise<T>;
    const answer = ask();
    kept.delete(key);
    kept.set(key, { at: Date.now(), answer });
    if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value!);
    const drop = () => {
        if (kept.get(key)?.answer === answer) kept.delete(key);
    };
    void answer.then((v) => none(v) && drop(), drop);
    return answer;
}

/** The tree with no files, which every repository has: what two histories with no commit in common both started from. */
const emptyTree = (like: string) => (like.length === 64 ? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321" : "4b825dc642cb6eb9a060e54bf8d69288fbee4904");

/** Two commits' merge base; the empty tree where they have no commit in common; undefined where Git couldn't say. */
function mergeBase(cwd: string, a: string, b: string, deadline: number, pin?: { gitDir: string; real: string }): Promise<string | undefined> {
    return keptOr(`base\0${pin?.gitDir ?? cwd}\0${a}\0${b}`, async () => {
        const r = await runGit(cwd, ["merge-base", a, b], deadline, pin).catch(() => undefined);
        if (!r || r.cut) return undefined;
        const oid = r.out.toString("utf-8").trim();
        // Git answers "none" with status 1 and no output; anything else it couldn't read.
        if (r.code) return r.code === 1 && !oid ? emptyTree(a) : undefined;
        return oid || undefined;
    }, (oid) => !oid);
}

function parentsOf(cwd: string, oid: string, deadline: number, pin?: { gitDir: string; real: string }): Promise<string[]> {
    return keptOr(`parents\0${pin?.gitDir ?? cwd}\0${oid}`, async () => {
        const r = await runGit(cwd, ["rev-list", "--parents", "-n", "1", oid], deadline, pin).catch(() => undefined);
        if (!r || r.code || r.cut) return [];
        return r.out.toString("utf-8").trim().split(/\s+/).slice(1);
    }, (parents) => !parents.length);
}

export async function isAncestor(cwd: string, ancestor: string, descendant: string, deadline: number, pin?: { gitDir: string; real: string }): Promise<boolean> {
    const r = await runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], deadline, pin).catch(() => undefined);
    return !!r && r.code === 0;
}

/**
 * Classifies a chronological sequence of HEAD reflog entries into external `BroughtMove` transitions
 * (and records any commits made by the turn itself).
 */
/**
 * A merge under way that moved no branch: `head`, where HEAD was; `with`, the commit being merged (MERGE_HEAD);
 * `unmerged`, the files Git couldn't merge (they hold its conflict blocks).
 */
/** The last rebase begun in these moves: where HEAD was (its branch's commit then), and the commit it was moved onto. */
export function rebaseBegun<E extends { msg: string }>(entries: readonly E[]): E | undefined {
    return entries.findLast((e) => REBASE_START.test(e.msg));
}

/** Whether the moves of HEAD have a rebase that began and neither finished nor was given up in them. */
export function rebaseLeftOpen(entries: readonly { msg: string }[]): boolean {
    const at = entries.findLastIndex((e) => REBASE_START.test(e.msg));
    return at >= 0 && !entries.slice(at + 1).some((e) => REBASE_FINISH.test(e.msg) || REBASE_ABORT.test(e.msg));
}

export interface Merging { head: string; with: string; unmerged: string[] }
/** A rebase stopped on a conflict: the commit it was replaying (REBASE_HEAD), and the files Git couldn't merge. */
export interface Stopped { stopped: string; unmerged: string[]; /** The branch being rebased (its ref), where the rebase's own record named one. */ on?: string }

export function classifyReflogMoves(
    cwd: string,
    entries: readonly ReflogEntry[],
    deadline: number,
    pin?: { gitDir: string; real: string },
    /**
     * `began`: a merge the turn began and left unfinished as it ended. What Git merged by itself is in the folder as
     * it will be in the merge's commit: brought in, as that commit would bring it. `gone`: a merge an earlier turn left
     * so, still under way as this one began and not as it ended: unless the turn concluded it (a commit, read below),
     * it gave it up, and what the merge had brought went out with it.
     */
    /**
     * `stopped`: a rebase stopped on a conflict as the turn ended. The commit it stopped on is in the folder as far as
     * Git got with it: what it merged of it by itself came in with it (unless the commit is the turn's own: then
     * that is the turn's work, in the folder), and of the turn's own commits only those after it are left on the branch.
     */
    merges: { began?: Merging; gone?: Merging; stopped?: Stopped } = {},
): Promise<{
    moves: BroughtMove[];
    ownCommits: [string, string][];
    owns: OwnCommit[];
    /**
     * Where HEAD left the turn's own commits and nothing came in (no move): a reset that only undid them, a switch to a
     * new branch on the same commit. The commit left, the one its own were made on, and the move it came before.
     */
    undone?: Left[];
    /** Some of what moved HEAD wasn't read (a turn with more moves than are read, or Git couldn't say): it may be counted. */
    unread?: boolean;
}> {
    return new ReflogMoves(cwd, entries, deadline, pin, merges).classify();
}

class ReflogMoves {
    constructor(
        private readonly cwd: string,
        private readonly entries: readonly ReflogEntry[],
        private readonly deadline: number,
        private readonly pin: { gitDir: string; real: string } | undefined,
        private readonly merges: { began?: Merging; gone?: Merging; stopped?: Stopped },
    ) {}

    private readonly moves: BroughtMove[] = [];
    private readonly ownCommits: [string, string][] = [];
    private readonly owns: OwnCommit[] = [];
    private readonly undone: Left[] = [];
    /** Its own commits since the last move: the next one's (BroughtMove.owns). */
    private since: string[] = [];
    private readonly visited = new Set<string>();
    private readonly created = new Set<string>();
    /** Each of the turn's own commits, and the commit it was made on. */
    private readonly madeOn = new Map<string, string>();
    /** A merge commit made on one of those: it holds their lines too, with what the merge brought. */
    private readonly mergedOn = new Map<string, string>();
    /** A move of the entry `e`: its turn, and (on its first) where HEAD was. */
    private left: ReflogEntry | undefined;
    /** The moves read so far of each turn: each has its own MAX_TRANSITIONS. */
    private readonly read = new Map<number, number>();

    /** The turns that began a rebase which stopped part-way. */
    private readonly begun = new Set<number>();
    private unread = false;

    /** Whether the commit a rebase stopped on (merges.stopped) has been told: in its block, else once all is read. */
    private stopTold = false;

    private async stoppedOn(e: ReflogEntry, kind: MoveKind) {
        const at = this.merges.stopped!;
        this.stopTold = true;
        if (this.madeOn.has(at.stopped)) return;
        const [parent] = await parentsOf(this.cwd, at.stopped, this.deadline, this.pin);
        if (!parent) return void (this.unread = true);
        this.add(e, { kind, base: parent, theirs: at.stopped, part: true, ...(at.unmerged.length ? { skip: at.unmerged } : {}) });
    }

    /** The commit `c` holds the turn's own commits on top of: `c` itself when it isn't one of them. */
    private rootOf(c: string) {
        let r = c;
        for (let n = 0; n < 4096 && (this.madeOn.has(r) || this.mergedOn.has(r)); n++) r = this.madeOn.get(r) ?? this.mergedOn.get(r)!;
        return r;
    }

    private turnOf(e: ReflogEntry) {
        return e.rangeIndex ?? 0;
    }

    private full(e: ReflogEntry) {
        return (this.read.get(this.turnOf(e)) ?? 0) >= MAX_TRANSITIONS;
    }

    private add(e: ReflogEntry, move: BroughtMove, from = e.from) {
        this.read.set(this.turnOf(e), (this.read.get(this.turnOf(e)) ?? 0) + 1);
        this.moves.push({ ...move, ...(this.left !== e ? { leaves: from } : {}), ...(e.rangeIndex !== undefined ? { rangeIndex: e.rangeIndex } : {}), ...(this.since.length ? { owns: this.since } : {}) });
        this.since = [];
        this.left = e;
    }

    private rootsOf(base: string, theirs: string) {
        return { ...(this.rootOf(theirs) !== theirs ? { root: this.rootOf(theirs) } : {}), ...(this.rootOf(base) !== base ? { baseRoot: this.rootOf(base) } : {}) };
    }

    private roots(e: ReflogEntry) {
        return this.rootsOf(e.from, e.to);
    }

    /** A merge under way, as a move: the reflog has no entry for it. */
    private async unfinished(m: Merging, back: boolean) {
        const mb = await mergeBase(this.cwd, m.head, m.with, this.deadline, this.pin);
        if (!mb) this.unread = true;
        if (!mb || mb === m.with) return;
        const at: ReflogEntry = { from: m.head, to: m.head, time: 0, msg: "merge (unfinished)", rangeIndex: this.entries[0]?.rangeIndex };
        this.add(at, { kind: "merge", ...(back ? { base: m.with, theirs: mb } : { base: mb, theirs: m.with, ...this.rootsOf(mb, m.with) }), ...(m.unmerged.length ? { skip: m.unmerged } : {}) });
    }

    private async rebase(e: ReflogEntry, i: number) {
        const rStart = e.from;
        const rOnto = e.to;
        const kind: MoveKind = /^pull\b/.test(e.msg) ? "pull" : "rebase";
        let aborted = false;
        let j = i + 1;
        while (j < this.entries.length && REBASE_STEP.test(this.entries[j]!.msg)) {
            if (REBASE_ABORT.test(this.entries[j]!.msg)) {
                aborted = true;
                break;
            }
            if (REBASE_FINISH.test(this.entries[j]!.msg)) break;
            j++;
        }
        const endIdx = j < this.entries.length && REBASE_STEP.test(this.entries[j]!.msg) ? j : j - 1;
        const finalTo = this.entries[endIdx]!.to;
        // Stopped (on a conflict, to edit) and not taken up again in what's read: its branch is still where it
        // was, with the turn's commits on it, and HEAD has left them as with a switch.
        const ends = (s: ReflogEntry) => s.rangeIndex === e.rangeIndex && (REBASE_FINISH.test(s.msg) || REBASE_ABORT.test(s.msg));
        const open = !this.entries.slice(i + 1).some(ends);
        // (The commit it stopped on, where that's one of the turn's own: in the folder, as far as Git got with it.
        // Those after it are the ones left.)
        const on = open && this.merges.stopped && this.madeOn.has(this.merges.stopped.stopped) ? this.merges.stopped.stopped : undefined;
        // (The files Git couldn't merge of it aren't in the folder either: its change to them is left as well.)
        const also = on && this.merges.stopped!.unmerged.length ? { also: { root: this.madeOn.get(on)!, paths: this.merges.stopped!.unmerged } } : {};
        if (open && this.rootOf(rStart) !== rStart && (on !== rStart || "also" in also)) this.undone.push({ at: rStart, root: on ?? this.rootOf(rStart), before: this.moves.length, ...(on ? { after: true as const } : {}), ...also });
        if (!ends(this.entries[endIdx]!)) this.begun.add(this.turnOf(e));
        if (!aborted) {
            const mb = await mergeBase(this.cwd, rStart, rOnto, this.deadline, this.pin);
            if (!mb) this.unread = true;
            // HEAD held commits of the turn's own: moved, the new ones hold them too, with what they were moved onto.
            // Or what it was moved onto holds them, and other commits were moved onto those.
            const held = !!mb && finalTo !== rStart && finalTo !== rOnto && (this.rootOf(rStart) !== rStart || this.rootOf(rOnto) !== rOnto);
            const settles = held ? { settles: { makes: finalTo, onto: rStart, root: this.rootOf(rStart) } } : {};
            const rebased = finalTo !== rStart ? { rebased: { from: rStart, to: finalTo, clean: !this.entries.slice(i, endIdx + 1).some((s) => /\((?:continue|skip|edit|squash|fixup|reword)\):/.test(s.msg)), ...(this.rootOf(rStart) !== rStart ? { root: this.rootOf(rStart) } : {}) } } : {};
            if (mb && mb !== rOnto) this.add(e, { kind, base: mb, theirs: rOnto, ...this.rootsOf(mb, rOnto), ...settles, ...rebased }, rStart);
            // Onto what they were on already: nothing comes in by the history. Its commits are made again in one
            // line, though, and a merge among them made that way can leave the files otherwise (`rebased`).
            else if (held || (mb && rebased.rebased)) this.add(e, { kind, base: rOnto, theirs: rOnto, ...settles, ...rebased }, rStart);
            if (this.created.has(rStart)) this.created.add(finalTo);
            if (held && mb === rOnto) this.mergedOn.set(finalTo, rStart);
            else if (held) {
                // Only its own, straight on where they left what they're moved onto: a reset back down the new ones
                // only undoes its own. Not with a merge among them.
                let own: string | undefined = rStart;
                for (let n = 0; n < 4096 && own !== undefined && own !== mb; n++) own = this.madeOn.get(own);
                (own === mb ? this.madeOn : this.mergedOn).set(finalTo, rOnto);
            }
            if (open && this.merges.stopped && !this.stopTold) await this.stoppedOn(e, kind);
        }
        this.visited.add(rOnto);
        this.visited.add(finalTo);
        return endIdx;
    }

    private async merge(e: ReflogEntry, kind: MoveKind) {
        const parents = await parentsOf(this.cwd, e.to, this.deadline, this.pin);
        if (parents.length >= 2 && parents[0] === e.from) {
            // On its own commits, or bringing some in: the commit made holds them.
            const holds = parents.some((pk) => this.rootOf(pk) !== pk);
            for (let p = 1; p < parents.length; p++) {
                const pk = parents[p]!;
                const mb = this.full(e) ? undefined : await mergeBase(this.cwd, e.from, pk, this.deadline, this.pin);
                if (!mb) this.unread = true;
                if (mb && mb !== pk) this.add(e, { kind, base: mb, theirs: pk, restrict: [e.from, e.to], ...(parents.length === 2 && /: Merge made by /.test(e.msg) ? { whole: true as const } : {}), ...this.rootsOf(mb, pk), ...(HAND_MERGE.test(e.msg) ? { byHand: true as const } : {}), ...(holds ? { settles: { makes: e.to, onto: e.from, root: this.rootOf(e.from) } } : {}) });
            }
            if (holds) this.mergedOn.set(e.to, e.from);
        } else {
            this.add(e, { kind, base: e.from, theirs: e.to, ...this.roots(e) });
        }
    }

    async classify() {
        if (!this.entries.length && !this.merges.began && !this.merges.gone) return { moves: this.moves, ownCommits: this.ownCommits, owns: this.owns };
        if (this.entries.length && !isZero(this.entries[0]!.from)) this.visited.add(this.entries[0]!.from);
        if (this.merges.gone && !this.entries.some((e) => HAND_MERGE.test(e.msg))) await this.unfinished(this.merges.gone, true);
        for (let i = 0; i < this.entries.length; i++) {
            const e = this.entries[i]!;
            if (this.full(e)) {
                if (e.from !== e.to) this.unread = true;
                continue;
            }
            if (isZero(e.from)) {
                this.created.add(e.to);
                this.visited.add(e.to);
                continue;
            }

            // Rebase block: `rebase (start)` ... `rebase (finish)` or `rebase (abort)`.
            if (REBASE_START.test(e.msg)) {
                i = await this.rebase(e, i);
                continue;
            }

            if (e.from === e.to) {
                // A switch that stays on the commit (`switch -c`) brings nothing in: but it leaves the branch, with the
                // turn's commits on it.
                if (/^checkout:/.test(e.msg) && this.rootOf(e.from) !== e.from) this.undone.push({ at: e.from, root: this.rootOf(e.from), before: this.moves.length });
                continue;
            }

            // A rebase begun before the turn (in an earlier one, or by hand), taken up again: each commit it goes on to
            // replay was there before, and comes in with it. (The one it stopped on, made with what the turn settled, is
            // the turn's own: below. So are those of a rebase the turn began itself, stopped and went on with after a
            // commit of its own: some of what it replays is the turn's, and the reflog doesn't say which.)
            if (REBASE_REPLAY.test(e.msg) && !this.begun.has(this.turnOf(e))) {
                // One after the other: one move.
                let last = e;
                while (i + 1 < this.entries.length && REBASE_REPLAY.test(this.entries[i + 1]!.msg) && this.entries[i + 1]!.from === last.to && this.entries[i + 1]!.rangeIndex === e.rangeIndex) last = this.entries[++i]!;
                this.add(e, { kind: /^pull\b/.test(e.msg) ? "pull" : "rebase", base: e.from, theirs: last.to, ...this.rootsOf(e.from, last.to) });
                this.visited.add(last.to);
                continue;
            }

            // Turn's own commits (and continuing a rebase started in an earlier turn).
            if (OWN_COMMIT.test(e.msg) || REBASE_CONTINUE.test(e.msg)) {
                this.ownCommits.push([e.from, e.to]);
                this.owns.push({ commit: e.to, before: this.moves.length, ...(e.rangeIndex !== undefined ? { rangeIndex: e.rangeIndex } : {}) });
                this.since.push(e.to);
                this.created.add(e.to);
                this.madeOn.set(e.to, e.from);
                this.visited.add(e.to);
                continue;
            }

            // Rebase abort without a start in this span: HEAD moved back to pre-rebase commit.
            if (REBASE_ABORT.test(e.msg)) {
                this.add(e, { kind: "rebase", base: e.from, theirs: e.to });
                this.visited.add(e.to);
                continue;
            }

            // Reset: one that only undoes the turn's own commits (back down the commits it made, one on the other) brings
            // nothing in. Not one that also drops what came in under them (a merge or a rebase it committed on top of).
            if (/^reset:/.test(e.msg)) {
                let under: string | undefined = e.from;
                for (let n = 0; n < 4096 && under !== undefined && under !== e.to; n++) under = this.madeOn.get(under);
                if (under === e.to) {
                    // Nothing came in: but the commits it went back down are left, where a branch still has them.
                    if (e.from !== e.to) this.undone.push({ at: e.from, root: this.rootOf(e.from), before: this.moves.length });
                    this.visited.add(e.to);
                    continue;
                }
                this.add(e, { kind: "reset", base: e.from, theirs: e.to, isReset: true, replace: true, ...this.roots(e) });
                this.visited.add(e.to);
                continue;
            }

            // Branch switch / checkout.
            if (/^checkout:/.test(e.msg)) {
                this.add(e, { kind: "checkout", base: e.from, theirs: e.to, replace: true, ...this.roots(e) });
                this.visited.add(e.to);
                continue;
            }

            // Merge, pull, `commit (merge):`, or any other non-committing HEAD move.
            // Fast-forwards move HEAD onto an existing commit (which may itself be a merge commit whose first parent is `e.from`);
            // always transport the full `e.from -> e.to` delta so an earlier merge's conflict resolution isn't credited here.
            const kind: MoveKind = /^pull\b/.test(e.msg) ? "pull" : "merge";
            if (/: Fast-forward$/.test(e.msg)) {
                this.add(e, { kind, base: e.from, theirs: e.to, ...this.roots(e) });
            } else {
                await this.merge(e, kind);
            }
            this.visited.add(e.to);
        }

        // A rebase begun before the turn that stopped again in it: what Git merged of that commit by itself came in too.
        if (this.merges.stopped && !this.stopTold && this.entries.length) await this.stoppedOn(this.entries.at(-1)!, "rebase");
        if (this.merges.began) await this.unfinished(this.merges.began, false);
        return { moves: this.moves, ownCommits: this.ownCommits, owns: this.owns, ...(this.undone.length ? { undone: this.undone } : {}), ...(this.unread ? { unread: true } : {}) };
    }
}

/**
 * Raw tree diff between two commits (`git diff-tree -r -z --no-renames --raw a b`), returning old and new Entry per path.
 * Never runs repository filters or hooks.
 */
/** `paths` as the commit `treeish` has them: those it has. */
export async function entriesAt(cwd: string, treeish: string, paths: readonly string[], deadline: number, pin?: { gitDir: string; real: string }): Promise<Map<string, Entry>> {
    const out = new Map<string, Entry>();
    const privateEnv: Record<string, string> = { GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1", ...(pin ? { GIT_DIR: pin.gitDir, GIT_WORK_TREE: pin.real } : {}) };
    const r = await git(cwd, ["ls-tree", "-z", "-r", treeish, "--", ...paths], { deadline, maxBytes: 16 * 1024 * 1024, privateEnv }).catch(() => undefined);
    if (!r || r.code || r.cut) return out;
    for (const line of r.out.toString("utf-8").split("\0")) {
        const tab = line.indexOf("\t");
        const [mode, , oid] = line.slice(0, Math.max(tab, 0)).split(" ");
        if (tab > 0 && mode && oid) out.set(line.slice(tab + 1), { mode, oid });
    }
    return out;
}

export async function diffTreeEntries(
    cwd: string,
    a: string,
    b: string,
    deadline: number,
    pin?: { gitDir: string; real: string },
    /** Called where Git couldn't say (the answer is then empty, as for two commits alike). */
    onFail?: () => void,
): Promise<Map<string, TreeChange>> {
    const out = new Map<string, TreeChange>();
    if (a === b) return out;
    const r = await runGit(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--raw", "--no-abbrev", a, b], deadline, pin).catch(() => undefined);
    if (!r || r.code || r.cut) {
        onFail?.();
        return out;
    }
    const parts = r.out.toString("utf-8").split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) {
        const meta = parts[i]!;
        const path = parts[i + 1]!;
        if (!meta.startsWith(":") || !path) continue;
        // Format: `:<oldMode> <newMode> <oldOid> <newOid> <status>`
        const fields = meta.slice(1).split(" ");
        if (fields.length < 5) continue;
        const [oldMode, newMode, oldOid, newOid] = fields as [string, string, string, string];
        const old: Entry | undefined = oldMode !== "000000" && !isZero(oldOid) ? { mode: oldMode, oid: oldOid } : undefined;
        const now: Entry | undefined = newMode !== "000000" && !isZero(newOid) ? { mode: newMode, oid: newOid } : undefined;
        out.set(path, { path, old, now });
    }
    return out;
}

/**
 * Pure three-way line merge of UTF-8 text: applies both `base -> ours` and `base -> theirs`.
 * Returns `undefined` on any overlapping divergent edit (conflict).
 */
export function mergeText3(
    base: string,
    ours: string,
    theirs: string,
    o: {
        /**
         * Where both changed the same lines, ours stand. Theirs' lines beside them in the same change come in, line for
         * line, where it put as many lines as it took; where it didn't, they can't be placed and stay as the base has
         * them (`onLost`).
         */
        keepOurs?: boolean;
        onLost?: () => void;
    } = {},
): string | undefined {
    if (base === theirs) return ours;
    if (base === ours) return theirs;
    if (ours === theirs) return ours;

    const baseLines = splitLines(base);
    const opsA = diffLines(base, ours, { anchored: true }), opsB = diffLines(base, theirs, { anchored: true });
    // One side's changes are all among the other's (the same commit reached both, and one has more since): the other,
    // whole. That is so when the lines changed from the base to it are those changed to the first and from there on,
    // and no fewer. Edit by edit below, the same change may be read as two (settleEdits) and put in twice.
    const changed = (ops: ReturnType<typeof diffLines>) => ops.reduce((n, op) => n + (op.type === "equal" ? 0 : 1), 0);
    const a = changed(opsA), b = changed(opsB);
    if (a && b && a !== b) {
        // (Only of comparisons that are the shortest: one past the cap counts lines both sides have as changed.)
        const apart = Math.max(a, b) > DIFF_DISTANCE_CAP ? Infinity : changed(diffLines(ours, theirs));
        // And the lines the first added or took out are in the other, or out of it, as often: a block moved in the
        // other can be compared two ways that count the same, one of which takes a line out and puts it back.
        const within = (inner: ReturnType<typeof diffLines>, outer: ReturnType<typeof diffLines>) => {
            const net = (ops: ReturnType<typeof diffLines>) => {
                const by = new Map<string, number>();
                for (const op of ops) if (op.type !== "equal") by.set(op.line, (by.get(op.line) ?? 0) + (op.type === "add" ? 1 : -1));
                return by;
            };
            const far = net(outer);
            for (const [line, n] of net(inner)) if (n > 0 ? (far.get(line) ?? 0) < n : n < 0 && (far.get(line) ?? 0) > n) return false;
            return true;
        };
        if (apart <= DIFF_DISTANCE_CAP && b === a + apart && within(opsA, opsB)) return theirs;
        if (apart <= DIFF_DISTANCE_CAP && a === b + apart && within(opsB, opsA)) return ours;
    }
    const editsA = settleEdits(extractEdits(opsA), baseLines);
    const editsB = settleEdits(extractEdits(opsB), baseLines);

    const out: string[] = [];
    let cursor = 0;
    let ia = 0;
    let ib = 0;

    while (ia < editsA.length || ib < editsB.length) {
        const a = editsA[ia];
        const b = editsB[ib];
        if (!b || (a && a.end <= b.start && !(a.start === a.end && a.start === b.start && b.start === b.end))) {
            while (cursor < a!.start) out.push(baseLines[cursor++]!);
            out.push(...a!.lines);
            cursor = a!.end;
            ia++;
            continue;
        }
        if (!a || (b.end <= a.start && !(b.start === b.end && b.start === a.start && a.start === a.end))) {
            while (cursor < b.start) out.push(baseLines[cursor++]!);
            out.push(...b.lines);
            cursor = b.end;
            ib++;
            continue;
        }
        // Overlapping or co-located edits: clean only if identical.
        if (a.start === b.start && a.end === b.end && sameLines(a.lines, b.lines)) {
            while (cursor < a.start) out.push(baseLines[cursor++]!);
            out.push(...a.lines);
            cursor = a.end;
            ia++;
            ib++;
            continue;
        }
        if (!o.keepOurs) return undefined;
        // Every edit of either side that reaches into these lines, as one stretch of the base.
        const as = [a], bs = [b];
        const lo = Math.min(a.start, b.start);
        let hi = Math.max(a.end, b.end);
        ia++;
        ib++;
        for (;;) {
            if (ia < editsA.length && editsA[ia]!.start < hi) {
                hi = Math.max(hi, editsA[ia]!.end);
                as.push(editsA[ia++]!);
            } else if (ib < editsB.length && editsB[ib]!.start < hi) {
                hi = Math.max(hi, editsB[ib]!.end);
                bs.push(editsB[ib++]!);
            } else break;
        }
        while (cursor < lo) out.push(baseLines[cursor++]!);
        for (let pos = lo, next = 0; ; ) {
            const mine = as[next];
            if (mine && mine.start <= pos) {
                out.push(...mine.lines);
                pos = Math.max(pos, mine.end);
                next++;
                continue;
            }
            if (pos >= hi) break;
            // A line only theirs changed.
            const their = bs.find((x) => x.start <= pos && pos < x.end);
            if (their && their.end - their.start === their.lines.length) out.push(their.lines[pos - their.start]!);
            else {
                if (their) o.onLost?.();
                out.push(baseLines[pos]!);
            }
            pos++;
        }
        cursor = hi;
    }

    while (cursor < baseLines.length) out.push(baseLines[cursor++]!);
    if (!out.length) return "";
    const baseNl = base.endsWith("\n");
    const oursNl = ours.endsWith("\n");
    const theirsNl = theirs.endsWith("\n");
    const nl = oursNl === theirsNl ? oursNl : oursNl === baseNl ? theirsNl : oursNl;
    return out.join("\n") + (nl ? "\n" : "");
}

/**
 * `ours` is a start state and `base` the file over it, with the lines the turn added and without the ones it took
 * out. What `theirs` (another commit's side of a move) did to the base, done to ours, line by line of the base:
 *
 * - a line theirs added comes in where it put it, and one of ours it took out goes;
 * - a line the turn added that it changed (as many lines put as taken, so line for line) is its own from then on,
 *   and comes in. One it took out is gone, and nothing changes in ours for it;
 * - a line the turn put in place of one of ours that it changed again is still the turn's change, as it is now: ours
 *   keeps the line that was there;
 * - the rest of ours stays, the lines the turn took out among it.
 *
 * mergeText3 gives up where a change of theirs touches lines the turn changed, which is every change inside a file
 * it made. This always has an answer: it never has to weigh one side's lines against the other's.
 */
export function carryOnto(base: string, ours: string, theirs: string): string {
    const lines = splitLines(base), n = lines.length;
    /** Per line of the base: whether ours has it, or has others in its place. Before each (and after the last): the lines only ours has there. */
    const kept = new Array<boolean>(n).fill(false), instead = new Array<boolean>(n).fill(false);
    const only: string[][] = Array.from({ length: n + 1 }, () => []);
    let at = 0;
    let mine: { gone: number[]; put: number } | undefined;
    const closeMine = () => {
        if (mine?.put) for (const i of mine.gone) instead[i] = true;
        mine = undefined;
    };
    for (const op of diffLines(base, ours, { anchored: true })) {
        if (op.type === "equal") {
            closeMine();
            kept[at++] = true;
            continue;
        }
        mine ??= { gone: [], put: 0 };
        if (op.type === "del") mine.gone.push(at++);
        else {
            only[mine.gone[0] ?? at]!.push(op.line);
            mine.put++;
        }
    }
    closeMine();
    const taken = new Array<boolean>(n).fill(false);
    const added: string[][] = Array.from({ length: n + 1 }, () => []);
    at = 0;
    let run: { gone: number[]; put: { line: string; at: number }[] } | undefined;
    const close = () => {
        // Put in place of as many: each for the line it stands where.
        const paired = run && run.gone.length === run.put.length;
        run?.put.forEach((x, j) => {
            if (!paired || !instead[run!.gone[j]!]) added[x.at]!.push(x.line);
        });
        run = undefined;
    };
    for (const op of diffLines(base, theirs, { anchored: true })) {
        if (op.type === "equal") {
            close();
            at++;
            continue;
        }
        run ??= { gone: [], put: [] };
        if (op.type === "del") {
            run.gone.push(at);
            taken[at++] = true;
        } else run.put.push({ line: op.line, at });
    }
    close();
    const out: string[] = [];
    for (let i = 0; i <= n; i++) {
        out.push(...only[i]!, ...added[i]!);
        if (i < n && kept[i] && !taken[i]) out.push(lines[i]!);
    }
    if (!out.length) return "";
    const oursNl = ours.endsWith("\n"), theirsNl = theirs.endsWith("\n");
    return out.join("\n") + ((ours === "" || oursNl === theirsNl || oursNl === base.endsWith("\n") ? theirsNl : oursNl) ? "\n" : "");
}

interface EditSpan {
    /** 0-based start line index in `base`. */
    start: number;
    /** 0-based exclusive end line index in `base`. */
    end: number;
    /** Replacement lines. */
    lines: string[];
}

function splitLines(s: string): string[] {
    if (s === "") return [];
    const lines = s.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines;
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((l, i) => l === b[i]);
}

function extractEdits(ops: ReturnType<typeof diffLines>): EditSpan[] {
    const edits: EditSpan[] = [];
    let baseIdx = 0;
    let cur: EditSpan | undefined;
    for (const op of ops) {
        if (op.type === "equal") {
            if (cur) {
                edits.push(cur);
                cur = undefined;
            }
            baseIdx++;
        } else if (op.type === "del") {
            cur ??= { start: baseIdx, end: baseIdx, lines: [] };
            cur.end = ++baseIdx;
        } else {
            cur ??= { start: baseIdx, end: baseIdx, lines: [] };
            cur.lines.push(op.line);
        }
    }
    if (cur) edits.push(cur);
    return edits;
}

/**
 * Lines put in or taken out among lines like them (blank lines, closing braces) can be said to be any of several: the
 * diff picks one, and not the same one for the same change in two files that differ elsewhere. Each such edit is moved
 * as far up as it goes, so that a change both sides made is the same edit on both, and is merged once.
 */
function settleEdits(edits: EditSpan[], base: readonly string[]): EditSpan[] {
    let floor = 0;
    for (const e of edits) {
        if (e.start === e.end) {
            while (e.start > floor && e.lines.length && base[e.start - 1] === e.lines[e.lines.length - 1]) {
                e.lines.unshift(e.lines.pop()!);
                e.start--;
                e.end--;
            }
        } else if (!e.lines.length) {
            while (e.start > floor && base[e.start - 1] === base[e.end - 1]) {
                e.start--;
                e.end--;
            }
        }
        floor = e.end;
    }
    return edits;
}

/** Normalizes CRLF line endings to LF for EOL-converted file comparisons against Git commit blobs. */
export function normalizeLf(buf: Buffer): Buffer {
    if (!buf.includes(0x0d)) return buf;
    return Buffer.from(buf.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
}

/** Checks which of `paths` have a filter, ident, or working-tree-encoding attribute (cannot be byte-compared against commits). */
export async function nonByteComparable(cwd: string, paths: readonly string[], deadline: number, pin?: { gitDir: string; real: string }): Promise<Set<string>> {
    const out = new Set<string>();
    if (!paths.length) return out;
    const privateEnv: Record<string, string> = { GIT_NO_REPLACE_OBJECTS: "1", ...(pin ? { GIT_DIR: pin.gitDir, GIT_WORK_TREE: pin.real } : {}) };
    const attrs = await git(cwd, ["check-attr", "-z", "--stdin", "filter", "ident", "working-tree-encoding"], {
        input: paths.join("\0") + "\0",
        deadline,
        privateEnv,
    }).catch(() => undefined);
    if (!attrs || attrs.code || attrs.cut) return out;
    const fields = attrs.out.toString("utf-8").split("\0");
    for (let i = 0; i + 2 < fields.length; i += 3) {
        if (fields[i + 2] !== "unset" && fields[i + 2] !== "unspecified") out.add(fields[i]!);
    }
    return out;
}

interface TransportOptions {
    root: string;
    algo: "sha1" | "sha256";
    moves: readonly BroughtMove[];
    ownCommits?: readonly [string, string][];
    getStart: (paths: readonly string[]) => Promise<Map<string, Entry | undefined>>;
    getEnd: (paths: readonly string[], rangeIndex?: number) => Promise<Map<string, Entry | undefined>>;
    /** The files that differ between the span's two ends. */
    changed?: readonly string[];
    readEnv: Record<string, string>;
    extraBlobs?: ReadonlyMap<string, Buffer>;
    isUnreadable?: (path: string, rangeIndex?: number) => boolean;
    /** Where HEAD was as the span ended: with it, the work committed and then left is worked out (TransportResult.left). */
    head?: string;
    /** With `head`: where HEAD left the turn's own commits with no move, and its own commits in the order made (classifyReflogMoves). */
    undone?: readonly Left[];
    owns?: readonly OwnCommit[];
    resetDecisions?: ReadonlyMap<string, ResetDecision>;
    storedAsIs: (paths: readonly string[], deadline: number) => Promise<Set<string>>;
    pin?: { gitDir: string; real: string };
    deadline: number;
}

/**
 * Transports an opening baseline across a chronological list of external `BroughtMove` transitions.
 *
 * `getStart` returns the opening snapshot's entry for a path; `getEnd` returns the closing snapshot's entry
 * (used only for reset `--soft`/`--mixed` vs `--hard` detection); `readBlobs` reads from session + repo objects;
 * `storedAsIs` reports which paths Git stores without EOL/filter conversion.
 */
export async function transportBaseline(o: TransportOptions): Promise<TransportResult> {
    return new BaselineTransport(o).run();
}

type Incoming = ReadonlyMap<string, TreeChange>;
type CarriedAway = Map<string, { would?: Entry; has: Entry }>;
const isFileMode = (m?: string) => m === "100644" || m === "100755";
/** The start state's entry is the folder's bytes, and what comes in a commit's: one may be stored converted. */
const mixed = (cur: BaselineEntry) => !cur.fromCommit;

class BaselineTransport {
    /** Per commit of the turn's (its own, or one a move made on them): how many of the moves came before it was made. */
    private readonly madeBefore: Map<string, number>;
    private readonly madeFrom: Map<string, string>;
    private readonly repoEnv: Record<string, string>;

    private readonly baseline = new Map<string, BaselineEntry>();
    private readonly syntheticBlobs = new Map<string, Buffer>();
    private readonly applied: MoveKind[] = [];
    private readonly conflicts = new Set<string>();
    private ambiguousReset = false;
    private unread = false;
    private readonly resets: Record<string, ResetDecision> = {};
    private readonly left: LeftWork[] = [];
    /** Each switch or reset away from the turn's own commits: the commit left, the one its own were made on, and what they changed. */
    private readonly leaves: { at: string; root: string; changed: Map<string, TreeChange>; held: Map<string, Entry | undefined>; /** The moves worked out before HEAD left it. */ before: number }[] = [];
    private readonly lookedUp = new Map<string, Promise<Entry | undefined>>();

    /** What two commits differ in, asked once. */
    private readonly asked = new Map<string, Promise<Map<string, TreeChange>>>();

    private readonly blobCache = new Map<string, Buffer>();
    /** Each transported path as the turn began. */
    private readonly startOf = new Map<string, Entry | undefined>();
    /** The paths a move of HEAD changed. */
    private moved = new Set<string>();
    /** The start state as HEAD left each commit, within one turn: back there, it's that again. */
    private readonly leftAt = new Map<string, { baseline: Map<string, BaselineEntry>; conflicts: Set<string>; applied: number; moved: Set<string> }>();
    private done = 0;
    private turnOf: number | undefined;
    /** The start state as each of the turn's own commits was made (BroughtMove.owns). */
    private readonly madeAt = new Map<string, Map<string, BaselineEntry>>();
    /** BroughtMove.settles, per commit made: the files worked out, the rest as `onto` would hold them. */
    private readonly settled = new Map<string, { onto: string; files: Map<string, Entry | undefined> }>();
    /** Files a move settles as the start state comes out of it: set once it has. */
    private settle: (() => void) | undefined;

    constructor(private readonly options: TransportOptions) {
        this.madeBefore = new Map<string, number>((options.owns ?? []).map((own) => [own.commit, own.before]));
        this.repoEnv = { GIT_NO_REPLACE_OBJECTS: "1", ...(options.pin ? { GIT_DIR: options.pin.gitDir, GIT_WORK_TREE: options.pin.real } : {}) };
        this.madeFrom = new Map((options.ownCommits ?? []).map(([from, to]) => [to, from]));
    }

    /** What `commit` would hold of `p` had the turn written nothing; or the commit that says, where it's none of the turn's: that one holds it as it is. */
    private heldAt(commit: string, p: string): { entry: Entry | undefined } | { at: string } {
        // Not for ever: a rebase there and back within a second makes the very commit it began from again.
        let c = commit;
        for (let n = 0; n < 1024; n++) {
            const made = this.settled.get(c);
            if (!made) {
                const then = this.madeAt.get(c);
                return then ? { entry: then.has(p) ? then.get(p)!.entry : this.startOf.get(p) } : { at: c };
            }
            if (made.files.has(p)) return { entry: made.files.get(p) };
            c = made.onto;
        }
        return { at: c };
    }

    /** A file as one of its own commits would hold it had the turn written nothing; `otherwise` where that isn't known. */
    private heldBy(commit: string, p: string, otherwise: Entry | undefined): Entry | undefined {
        const held = this.heldAt(commit, p);
        return "at" in held ? otherwise : held.entry;
    }

    /**
     * The same where the turn's commits there are known to lie on `root`. A commit that says and is neither holds the
     * file as it is: another's, which a rebase put the turn's commits onto (`otherwise` is as the root has it).
     */
    private async heldOn(commit: string, p: string, root: string | undefined, otherwise: Entry | undefined): Promise<Entry | undefined> {
        const held = this.heldAt(commit, p);
        if (!("at" in held)) return held.entry;
        if (held.at === commit || held.at === root) return otherwise;
        const key = `${held.at}\0${p}`, at = held.at;
        let found = this.lookedUp.get(key);
        if (!found) this.lookedUp.set(key, (found = entriesAt(this.options.root, at, [p], this.options.deadline, this.options.pin).then((all) => all.get(p))));
        return found;
    }

    private async loadBlobs(oids: readonly string[], env: Record<string, string>): Promise<void> {
        const missing = [...new Set(oids.filter((id) => !this.blobCache.has(id) && !this.syntheticBlobs.has(id) && !this.options.extraBlobs?.has(id)))];
        if (!missing.length) return;
        const found = await blobs(this.options.root, missing, this.options.deadline, env).catch(() => new Map<string, Buffer>());
        for (const [id, buf] of found) this.blobCache.set(id, buf);
    }

    private getBuf(entry: Entry | undefined, buf?: Buffer): Buffer | undefined {
        return buf ?? (entry ? (this.syntheticBlobs.get(entry.oid) ?? this.options.extraBlobs?.get(entry.oid) ?? this.blobCache.get(entry.oid)) : undefined);
    }
    private treeDiff(a: string, b: string): Promise<Map<string, TreeChange>> {
        const key = `${a}:${b}`;
        let d = this.asked.get(key);
        if (!d) this.asked.set(key, (d = diffTreeEntries(this.options.root, a, b, this.options.deadline, this.options.pin, () => (this.unread = true))));
        return d;
    }

    /**
     * `made`: the file wasn't there as the turn began (it made it). The side that hasn't it is taken as the file with
     * no lines: what someone else added to it since is theirs, and the rest stays the turn's.
     */
    private tryMerge(base: Entry | undefined, cur: BaselineEntry, theirs: Entry | undefined, eolNorm: boolean, keepOurs = false, onLost?: () => void, made = false): BaselineEntry | undefined {
        if (sameEntry(base, theirs)) return cur;
        if (sameEntry(cur.entry, base)) return { entry: theirs, fromCommit: true };
        if (sameEntry(cur.entry, theirs)) return { entry: cur.entry, buf: cur.buf, fromCommit: true };
        if (made && base && !cur.entry !== !theirs) {
            const has = cur.entry ?? theirs!;
            if (!isFileMode(base.mode) || !isFileMode(has.mode)) return undefined;
            const bBuf = this.getBuf(base), hBuf = this.getBuf(has, cur.entry ? cur.buf : undefined);
            if (!bBuf || !hBuf || bBuf.length > MAX_DIFF_INPUT || hBuf.length > MAX_DIFF_INPUT) return undefined;
            const bText = textOf(bBuf), hText = textOf(hBuf);
            if (bText === undefined || hText === undefined) return undefined;
            const merged = cur.entry ? mergeText3(bText, hText, "", { keepOurs, onLost }) : mergeText3(bText, "", hText, { keepOurs, onLost });
            if (merged === undefined) return undefined;
            if (!merged.length) return { entry: undefined, fromCommit: true };
            const buf = Buffer.from(merged.endsWith("\n") || !hText.endsWith("\n") ? merged : `${merged}\n`, "utf-8");
            const oid = blobId(buf, this.options.algo);
            this.syntheticBlobs.set(oid, buf);
            return { entry: { mode: has.mode, oid, size: buf.length }, buf, fromCommit: true };
        }
        if (!base || !cur.entry || !theirs) return undefined;
        if (!isFileMode(base.mode) || !isFileMode(cur.entry.mode) || !isFileMode(theirs.mode)) return undefined;
        const bBuf = this.getBuf(base);
        const oBuf = this.getBuf(cur.entry, cur.buf);
        const tBuf = this.getBuf(theirs);
        if (!bBuf || !oBuf || !tBuf) return undefined;
        if (bBuf.length > MAX_DIFF_INPUT || oBuf.length > MAX_DIFF_INPUT || tBuf.length > MAX_DIFF_INPUT) return undefined;
        const bText = textOf(eolNorm ? normalizeLf(bBuf) : bBuf);
        const oText = textOf(eolNorm ? normalizeLf(oBuf) : oBuf);
        const tText = textOf(eolNorm ? normalizeLf(tBuf) : tBuf);
        if (bText === undefined || oText === undefined || tText === undefined) return undefined;
        const merged = mergeText3(bText, oText, tText, { keepOurs, onLost });
        if (merged === undefined) return undefined;
        const buf = Buffer.from(merged, "utf-8");
        const mode = cur.entry.mode === base.mode ? theirs.mode : cur.entry.mode;
        const oid = blobId(buf, this.options.algo);
        this.syntheticBlobs.set(oid, buf);
        return { entry: { mode, oid, size: buf.length }, buf, fromCommit: true };
    }

    /**
     * Which of `come` (files that come in) each of `gone` (files taken away) is under its new name: the same file; or
     * the one most like it among those named alike (Git's own measure is of bytes kept, at least half: here of lines).
     */
    private async renamedTo(gone: readonly string[], come: readonly string[], oldOf: (p: string) => Entry | undefined, nowOf: (q: string) => Entry, envs: Record<string, string>[]): Promise<Map<string, string>> {
        const pairs = new Map<string, string>();
        if (!gone.length || !come.length) return pairs;
        const taken = new Set<string>();
        const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
        const stem = (p: string) => (name(p).includes(".") ? p.slice(0, p.lastIndexOf(".")) : p);
        const lines = (e: Entry) => {
            const buf = this.getBuf(e);
            const text = buf && buf.length <= MAX_DIFF_INPUT ? textOf(normalizeLf(buf)) : undefined;
            return text === undefined ? undefined : splitLines(text);
        };
        for (const from of gone) {
            const old = oldOf(from)!;
            const free = come.filter((q) => !taken.has(q));
            let to = free.find((q) => nowOf(q).oid === old.oid && name(q) === name(from)) ?? free.find((q) => nowOf(q).oid === old.oid);
            if (!to) {
                // Named alike first, then the others in its folder.
                const dir = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
                const alike = [...free.filter((q) => name(q) === name(from) || stem(q) === stem(from)), ...free.filter((q) => dir(q) === dir(from) && name(q) !== name(from) && stem(q) !== stem(from))].slice(0, RENAME_CANDIDATES);
                const oids = [old.oid, ...alike.map((q) => nowOf(q).oid)];
                if (alike.length) for (const env of envs) await this.loadBlobs(oids, env);
                const was = alike.length ? lines(old) : undefined;
                let best = 0;
                for (const q of was ? alike : []) {
                    const now = lines(nowOf(q));
                    if (!now) continue;
                    const left = new Map<string, number>();
                    for (const l of was!) left.set(l, (left.get(l) ?? 0) + 1);
                    let same = 0;
                    for (const l of now) {
                        const n = left.get(l) ?? 0;
                        if (!n) continue;
                        same++;
                        left.set(l, n - 1);
                    }
                    const share = same / Math.max(was!.length, now.length, 1);
                    if (share >= 0.5 && share > best) {
                        best = share;
                        to = q;
                    }
                }
            }
            if (!to) continue;
            taken.add(to);
            pairs.set(from, to);
        }
        return pairs;
    }

    /** Where the lines the turn added are in the way of a merge: see carryOnto. */
    private tryCarry(base: Entry | undefined, cur: BaselineEntry, theirs: Entry | undefined, made: boolean): BaselineEntry | undefined {
        if (!base || !theirs || (!cur.entry && !made)) return undefined;
        if (!isFileMode(base.mode) || !isFileMode(theirs.mode) || (cur.entry && !isFileMode(cur.entry.mode))) return undefined;
        const bBuf = this.getBuf(base), tBuf = this.getBuf(theirs), oBuf = cur.entry ? this.getBuf(cur.entry, cur.buf) : Buffer.alloc(0);
        if (!bBuf || !tBuf || !oBuf || bBuf.length > MAX_DIFF_INPUT || tBuf.length > MAX_DIFF_INPUT || oBuf.length > MAX_DIFF_INPUT) return undefined;
        const bText = textOf(bBuf), tText = textOf(tBuf), oText = textOf(oBuf);
        if (bText === undefined || tText === undefined || oText === undefined) return undefined;
        const carried = carryOnto(bText, oText, tText);
        // A file the turn made, with nothing in it that isn't its own: not there.
        if (!carried.length && !cur.entry) return { entry: undefined, fromCommit: true };
        const buf = Buffer.from(carried, "utf-8");
        const oid = blobId(buf, this.options.algo);
        this.syntheticBlobs.set(oid, buf);
        return { entry: { mode: cur.entry?.mode === base.mode || !cur.entry ? theirs.mode : cur.entry.mode, oid, size: buf.length }, buf, fromCommit: true };
    }

    /**
     * A reset away from the turn's own commits, or a switch that stays on the commit, leaves them as any switch does.
     * What the commit would hold of a file the start state has carried so far is said as HEAD leaves (the start state
     * then, where none of its commits say); of the others, below, once all moves are worked out.
     */
    private async leave(at: string, root: string, before: number, after = false, also?: Left["also"]) {
        const changed = new Map(root === at ? [] : await this.treeDiff(root, at)), held = new Map<string, Entry | undefined>();
        // After a commit of its own that the folder has: from that commit's files.
        if (after) for (const [p, d] of changed) held.set(p, d.old);
        else {
            await this.between(at, root, changed);
            for (const p of changed.keys()) if (this.baseline.has(p)) held.set(p, await this.heldOn(at, p, root, this.baseline.get(p)!.entry));
        }
        // And of that commit itself, the files the folder hasn't its change to (Git couldn't merge them as it was made
        // again): from the files of the commit it was made on.
        if (also) {
            const since = await this.treeDiff(also.root, at);
            // (The turn's own commits under it, which the folder has made again: what they changed is the folder's to say.)
            let first = also.root;
            for (let n = 0; n < 4096 && this.madeFrom.has(first); n++) first = this.madeFrom.get(first)!;
            const under = first === also.root ? undefined : await this.treeDiff(first, also.root);
            const same = also.paths.filter((p) => !since.has(p) && !under?.has(p));
            const tip = same.length ? await entriesAt(this.options.root, at, same, this.options.deadline, this.options.pin) : new Map<string, Entry>();
            for (const p of also.paths) {
                const d = since.get(p);
                held.delete(p);
                changed.delete(p);
                if (under?.has(p)) {
                    if (!d) continue;
                    changed.set(p, d);
                    held.set(p, d.old);
                    continue;
                }
                // Else from the file as the turn began: less what was uncommitted in it then, and none where a commit on top took the change out again.
                changed.set(p, d ?? { path: p, old: tip.get(p), now: tip.get(p) });
                if (this.baseline.has(p)) held.set(p, await this.heldOn(at, p, also.root, this.baseline.get(p)!.entry));
            }
        }
        this.leaves.push({ at, root, changed, held, before });
    }

    /**
     * Files the turn's own commits under `at` changed that it has as `root` does all the same: one of them took what
     * was uncommitted in the file as the turn began, and a later one took that out again. The commit would hold those
     * lines had the turn written nothing, so the file is one to look at (as `changed` has the others).
     */
    private async between(at: string, root: string, changed: Map<string, TreeChange>) {
        const more = new Set<string>();
        for (let c = at, n = 0; c !== root && n < 256; n++) {
            const from = this.madeFrom.get(c) ?? this.settled.get(c)?.onto;
            if (from === undefined) break;
            if (this.madeFrom.has(c)) for (const p of (await this.treeDiff(from, c)).keys()) if (!changed.has(p)) more.add(p);
            c = from;
        }
        if (!more.size) return;
        const has = await entriesAt(this.options.root, at, [...more], this.options.deadline, this.options.pin);
        for (const p of more) changed.set(p, { path: p, old: has.get(p), now: has.get(p) });
    }
    private async leavingCheckout(move: BroughtMove, incoming: Incoming, onTopNow: () => Promise<boolean>) {
        /**
         * Of a switch away from the turn's own commits: files those commits have as the commit before them does, which
         * they'd hold otherwise had the turn written nothing (below): what each would hold, and what it holds.
         */
        let carriedAway: CarriedAway | undefined;
        // A switch away from the turn's own commits. A file that had something uncommitted in it before, which the
        // turn's writes took out again before committing, is the same in both commits: but its commit would hold those
        // lines had the turn written nothing, and they'd stay behind with it.
        const more = [...new Set([...(this.options.changed ?? []), ...this.baseline.keys()])].filter((p) => !incoming.has(p));
        const has = more.length && more.length <= 4096 ? await entriesAt(this.options.root, move.theirs, more, this.options.deadline, this.options.pin) : new Map<string, Entry>();
        const fresh = [...has.keys()].filter((p) => !this.baseline.has(p));
        const started = fresh.length ? await this.options.getStart(fresh) : new Map<string, Entry | undefined>();
        // Only where what was uncommitted in it is gone as the turn ends: a commit of some files only would have
        // left it in the folder, and it would be there still.
        const ended = has.size ? await this.options.getEnd([...has.keys()], move.rangeIndex) : new Map<string, Entry | undefined>();
        const lines = (x: Entry) => {
            const buf = isFileMode(x.mode) ? this.getBuf(x) : undefined;
            const text = buf && buf.length <= MAX_DIFF_INPUT ? textOf(normalizeLf(buf)) : undefined;
            return text === undefined ? undefined : new Set(splitLines(text));
        };
        /** Whether the folder as the turn ends says the commit took those lines (`would` to `entry`): see above. */
        const took = async (would: Entry | undefined, entry: Entry, end: Entry | undefined): Promise<boolean> => {
            if (sameEntry(end, entry)) return true;
            if (!would || !end) return false;
            const oids = [would.oid, entry.oid, end.oid];
            await this.loadBlobs(oids, this.options.readEnv);
            await this.loadBlobs(oids, this.repoEnv);
            const was = lines(would), now = lines(entry), last = lines(end);
            if (!was || !now || !last) return false;
            return ![...was].some((l) => !now.has(l) && last.has(l)) && ![...now].some((l) => !was.has(l) && !last.has(l));
        };
        let also: Map<string, TreeChange> | undefined;
        for (const [p, entry] of has) {
            const end = ended.get(p);
            if (!this.baseline.has(p)) {
                if (sameEntry(started.get(p), entry)) continue;
                this.baseline.set(p, { entry: started.get(p) });
                this.startOf.set(p, started.get(p));
            }
            // Each as it would be had the turn written nothing: the commit come to may be one of its own too, and
            // would hold those lines as well.
            const would = this.heldBy(move.base, p, entry), comes = this.heldBy(move.theirs, p, entry);
            if (sameEntry(would, comes)) continue;
            if (!(await took(would, entry, end))) continue;
            (also ??= new Map(incoming)).set(p, { path: p, old: would, now: comes });
            if (!sameEntry(would, entry)) (carriedAway ??= new Map()).set(p, { would, has: entry });
        }
        // So is one that the commit come to has otherwise: those lines stay behind with the commit left all the same,
        // and don't come along. (Not one the turn's commits there changed: that one goes by what they did, below.)
        const under = incoming.size && move.baseRoot !== move.base ? await this.treeDiff(move.baseRoot!, move.base) : undefined;
        const owned = [...incoming].filter(([p, d]) => !!d.old && !under?.has(p) && "entry" in this.heldAt(move.base, p));
        // (Nor where the commit come to was made on top of the one left, elsewhere: it holds what that one does.)
        if (owned.length && !(await onTopNow())) {
            const fresh = owned.map(([p]) => p).filter((p) => !this.baseline.has(p));
            const started = fresh.length ? await this.options.getStart(fresh) : new Map<string, Entry | undefined>();
            for (const p of fresh) {
                this.baseline.set(p, { entry: started.get(p) });
                this.startOf.set(p, started.get(p));
            }
            const differs = owned.filter(([p, d]) => !sameEntry(this.heldBy(move.base, p, d.old), d.old));
            const ended = differs.length ? await this.options.getEnd(differs.map(([p]) => p), move.rangeIndex) : new Map<string, Entry | undefined>();
            for (const [p, d] of differs) {
                const would = this.heldBy(move.base, p, d.old);
                if (!(await took(would, d.old!, ended.get(p)))) continue;
                (also ??= new Map(incoming)).set(p, { path: p, old: would, now: d.now });
                (carriedAway ??= new Map()).set(p, { would, has: d.old! });
            }
        }
        if (also) incoming = also;
        return { incoming, carriedAway };
    }

    private async rebaseChanges(move: BroughtMove, incoming: Incoming, byHistory: Set<string>) {
        // The turn's own lines in a file are on both sides, moved with their commits; those of its commits where
        // HEAD was moved onto are taken out of the side it ended on, below. Where the turn settled a step by
        // hand, a file something came in for goes by that instead: how it settled it is its work.
        const whole = await this.treeDiff(move.rebased!.from, move.rebased!.to);
        const all = new Map<string, TreeChange>();
        if (move.rebased!.clean) {
            // By what the rebase did to the folder: a commit it dropped or made twice isn't in the history's account.
            // But a file the turn's own commits under HEAD changed goes by what came in for it by the history, where
            // that, merged into the file as it was, gives the file the rebase made: a commit of the turn's that had
            // made the same change already hides it in the folder's files.
            const own = move.rebased!.root ? await this.treeDiff(move.rebased!.root, move.rebased!.from) : undefined;
            for (const p of new Set([...(own ? incoming.keys() : []), ...whole.keys()])) {
                const came = incoming.get(p), did = whole.get(p), mine = own?.get(p);
                if (came && mine) {
                    const from = did ? did.old : mine.now, to = did ? did.now : from;
                    const oids = [came.old, came.now, from].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                    await this.loadBlobs(oids, this.repoEnv);
                    const merged = this.tryMerge(came.old, { entry: from }, came.now, false);
                    if (merged && sameEntry(merged.entry, to)) {
                        all.set(p, came);
                        byHistory.add(p);
                        continue;
                    }
                }
                if (did) all.set(p, did);
            }
        } else {
            const onto = move.root ? await this.treeDiff(move.root, move.theirs) : undefined;
            for (const [p, d] of incoming) all.set(p, d);
            for (const [p, d] of whole) if (!onto?.has(p) && !all.has(p)) all.set(p, d);
        }
        return all;
    }

    private async mergePaths(move: BroughtMove, incoming: Incoming, landed: Set<string>) {
        const restrictDiff = await this.treeDiff(move.restrict![0], move.restrict![1]);
        const paths = [...incoming.keys()].filter((p) => restrictDiff!.has(p));
        // A merge Git made by itself that put a change at another path than it came in at (a folder renamed on one
        // side, a project merged in as a subfolder): what it did to the folder there came in with it all the same.
        if (move.whole) {
            const elsewhere = [...restrictDiff.keys()].filter((p) => !incoming.has(p));
            if (elsewhere.length) {
                // Not what is the turn's own in it, though: its commit on the branch merged, to a file renamed
                // here since. That file takes what came in for it under its old name, without the turn's lines.
                const there = new Map<string, TreeChange>();
                if (move.root) {
                    const file = (e: Entry | undefined): e is Entry => !!e && isFileMode(e.mode);
                    const from = [...incoming.keys()].filter((p) => !restrictDiff!.has(p) && file(incoming.get(p)!.old) && file(incoming.get(p)!.now));
                    const to = elsewhere.filter((q) => file(restrictDiff!.get(q)!.old) && file(restrictDiff!.get(q)!.now));
                    for (const [p, q] of await this.renamedTo(from, to, (x) => incoming.get(x)!.old, (x) => restrictDiff!.get(x)!.old!, [this.repoEnv, this.options.readEnv])) {
                        const inc = incoming.get(p)!, did = restrictDiff.get(q)!;
                        const theirs = this.heldBy(move.theirs, p, inc.now);
                        if (sameEntry(theirs, inc.now)) continue;
                        let now = did.old;
                        if (!sameEntry(theirs, inc.old)) {
                            const oids = [inc.old, did.old, theirs].flatMap((x) => (file(x) ? [x.oid] : []));
                            await this.loadBlobs(oids, this.options.readEnv);
                            await this.loadBlobs(oids, this.repoEnv);
                            const merged = this.tryMerge(inc.old, { entry: did.old }, theirs, false);
                            if (!merged) continue;
                            now = merged.entry;
                        }
                        there.set(q, { path: q, old: did.old, now });
                        landed.add(q);
                    }
                }
                incoming = new Map([...incoming, ...elsewhere.map((p): [string, TreeChange] => [p, there.get(p) ?? restrictDiff!.get(p)!])]);
                paths.push(...elsewhere);
            }
        }
        return { paths, restrictDiff, incoming };
    }

    // A file with lines of its own in the start state (the person's, uncommitted, or an earlier turn's) that is
    // taken away, and comes in under another name: Git carries such lines over to the new name (a merge follows a
    // rename, and so does `git stash pop` after a pull or a switch). The start state goes with them: the file
    // under its new name, without the lines that aren't the start state's. `oldOf`: the file as the side left has
    // it. Answers the paths it settled.
    private async carryRenamed(paths: string[], incoming: Incoming, oldOf: (p: string) => Entry | undefined): Promise<Set<string>> {
        const settledHere = new Set<string>();
        const gone = paths.filter((p) => {
            const inc = incoming.get(p)!, cur = this.baseline.get(p)!, old = oldOf(p);
            return !!old && !inc.now && isFileMode(old.mode) && !!cur.entry && isFileMode(cur.entry.mode) && !cur.conflict && !sameEntry(cur.entry, old);
        });
        const come = gone.length ? paths.filter((p) => !oldOf(p) && !!incoming.get(p)!.now && isFileMode(incoming.get(p)!.now!.mode) && !this.baseline.get(p)!.entry) : [];
        const pairs = await this.renamedTo(gone, come, oldOf, (q) => incoming.get(q)!.now!, [this.repoEnv, this.options.readEnv]);
        for (const from of gone) {
            const old = oldOf(from)!, cur = this.baseline.get(from)!;
            const to = pairs.get(from);
            if (!to) continue;
            const now = incoming.get(to)!.now!;
            let next: BaselineEntry | undefined;
            if (now.oid === old.oid) next = { entry: { ...cur.entry!, mode: now.mode }, buf: cur.buf, fromCommit: cur.fromCommit };
            else {
                const oids = [old.oid, now.oid, cur.entry!.oid];
                await this.loadBlobs(oids, this.repoEnv);
                await this.loadBlobs(oids, this.options.readEnv);
                next = this.tryMerge(old, cur, now, false) ?? this.tryCarry(old, cur, now, false);
            }
            if (!next) continue;
            this.baseline.set(to, next);
            this.baseline.set(from, { entry: undefined, fromCommit: true });
            this.conflicts.delete(from);
            settledHere.add(to);
            settledHere.add(from);
        }
        return settledHere;
    }

    // For `reset`, distinguish `--soft` / `--mixed` (working tree untouched) from `--hard` (working tree reset).
    private async shouldApplyReset(move: BroughtMove, paths: string[], incoming: Incoming) {
        const resetKey = `${move.base}:${move.theirs}`;
        const decided = this.options.resetDecisions?.get(`${move.rangeIndex ?? ""}:${resetKey}`);
        if (decided !== undefined) {
            this.resets[resetKey] = decided;
            if (decided === "ambiguous") this.ambiguousReset = true;
            if (decided !== "apply") return false;
        } else {
            const ended = await this.options.getEnd(paths, move.rangeIndex);
            // A file a later move of the turn changed too (the branch merged again after the reset) says nothing of
            // this one: it's as that move left it.
            const later = new Set<string>();
            for (let i = this.options.moves.indexOf(move) + 1; i < this.options.moves.length && this.options.moves[i]!.rangeIndex === move.rangeIndex; i++) {
                const then = this.options.moves[i]!;
                for (const p of (await (then.rebased?.clean ? this.treeDiff(then.rebased.from, then.rebased.to) : this.treeDiff(then.base, then.theirs))).keys()) later.add(p);
            }
            const readable = paths.filter((p) => !later.has(p) && !this.options.isUnreadable?.(p, move.rangeIndex));
            let matchesTarget = 0;
            let matchesSource = 0;
            for (const p of readable) {
                const inc = incoming.get(p)!;
                const end = ended.get(p);
                if (sameEntry(end, inc.now)) matchesTarget++;
                else if (sameEntry(end, inc.old)) matchesSource++;
            }
            if (matchesTarget === 0) {
                if (matchesSource > 0) {
                    this.resets[resetKey] = "skip";
                    return false;
                }
                // Every readable reset path differs from both source and target (e.g. a single affected file edited after reset):
                // compare line distance from target vs source to separate `--hard` + edit from `--soft`/`--mixed` + edit.
                const sample = readable.slice(0, 32);
                const endOids: string[] = [];
                const refOids: string[] = [];
                for (const p of sample) {
                    const inc = incoming.get(p)!;
                    const end = ended.get(p);
                    if (end && isFileMode(end.mode)) endOids.push(end.oid);
                    if (inc.old && isFileMode(inc.old.mode)) refOids.push(inc.old.oid);
                    if (inc.now && isFileMode(inc.now.mode)) refOids.push(inc.now.oid);
                }
                await Promise.all([this.loadBlobs(endOids, this.options.readEnv), this.loadBlobs(refOids, this.repoEnv)]);
                const toText = (entry: Entry | undefined): string | undefined => {
                    if (!entry) return "";
                    if (!isFileMode(entry.mode)) return undefined;
                    const buf = this.getBuf(entry);
                    if (!buf || buf.length > MAX_DIFF_INPUT) return undefined;
                    return textOf(normalizeLf(buf));
                };
                const dist = (a: string, b: string) => (a === b ? 0 : diffLines(a, b).reduce((n, l) => n + (l.type === "equal" ? 0 : 1), 0));
                let distTarget = 0;
                let distSource = 0;
                let compared = 0;
                for (const p of sample) {
                    const inc = incoming.get(p)!;
                    const endText = toText(ended.get(p));
                    const srcText = toText(inc.old);
                    const tgtText = toText(inc.now);
                    if (endText === undefined || srcText === undefined || tgtText === undefined) continue;
                    distTarget += dist(tgtText, endText);
                    distSource += dist(srcText, endText);
                    compared++;
                }
                // Clearly nearer what was there (soft or mixed) or what it was reset to (hard): at most half as far.
                // Anything between is a guess, and isn't made.
                if (compared > 0 && distSource * 2 <= distTarget) {
                    this.resets[resetKey] = "skip";
                    return false;
                }
                if (!(compared > 0 && distTarget * 2 <= distSource) && (await isAncestor(this.options.root, move.theirs, move.base, this.options.deadline, this.options.pin))) {
                    this.ambiguousReset = true;
                    this.resets[resetKey] = "ambiguous";
                    return false;
                }
            }
            this.resets[resetKey] = "apply";
        }
        return true;
    }

    private async withoutOwnCommits(move: BroughtMove, paths: string[], raw: Incoming, byHistory: Set<string>, landed: Set<string>, restrictDiff?: Map<string, TreeChange>) {
        let incoming = raw;
        if (move.rebased?.clean && move.root) {
            let without: Map<string, TreeChange> | undefined;
            for (const [p, d] of await this.treeDiff(move.root, move.theirs)) {
                const inc = raw.get(p);
                if (!inc || byHistory.has(p)) continue;
                const lines = this.heldBy(move.theirs, p, d.old);
                if (sameEntry(lines, d.now)) continue;
                const oids = [inc.now, d.now, lines].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                await this.loadBlobs(oids, this.options.readEnv);
                await this.loadBlobs(oids, this.repoEnv);
                // (Where the moved commits changed lines beside the turn's: what they did to the commit's file, done
                // to it without the turn's lines.)
                const merged = this.tryMerge(d.now, { entry: inc.now }, lines, false) ?? this.tryCarry(d.now, { entry: lines }, inc.now, this.startOf.has(p) && !this.startOf.get(p));
                if (merged) (without ??= new Map(raw)).set(p, { ...inc, now: merged.entry });
                else {
                    // Its lines and the moved commits' side by side can't be told apart in the file: then by what came
                    // in for it by the history, as the commit moved onto would hold it.
                    const came = (await this.treeDiff(move.base, move.theirs)).get(p);
                    if (came) (without ??= new Map(raw)).set(p, { path: p, old: came.old, now: lines });
                }
            }
            if (without) incoming = without;
        }
        // A merge Git made by itself, in a file none of the turn's own commits changed on either side, likewise by what
        // it did to the folder: what was uncommitted in the file is as it was against the commit HEAD was on, and may
        // undo a line both branches have alike.
        const byFolder = new Set<string>();
        if (restrictDiff && move.whole) {
            const from = move.settles && move.settles.root !== move.restrict![0] ? await this.treeDiff(move.settles.root, move.restrict![0]) : undefined;
            const under = move.baseRoot && move.baseRoot !== move.base ? await this.treeDiff(move.baseRoot, move.base) : undefined;
            const onto = move.root && move.root !== move.theirs ? await this.treeDiff(move.root, move.theirs) : undefined;
            // So is one that changed under the commit HEAD was on, but by no commit of the turn's (others' commits, put
            // onto the turn's by a rebase): that commit holds it as it would had the turn written nothing. What comes in
            // may bring the same change again, which Git merges and a second merge here wouldn't.
            const plain = (p: string) => {
                const held = this.heldAt(move.restrict![0], p);
                return "entry" in held && sameEntry(held.entry, from!.get(p)!.now);
            };
            for (const p of paths) if (!landed.has(p) && !under?.has(p) && !onto?.has(p) && (!from?.has(p) || plain(p))) byFolder.add(p);
            if (byFolder.size) incoming = new Map(paths.map((p) => [p, byFolder.has(p) ? restrictDiff!.get(p)! : raw.get(p)!]));
        }
        if (!move.replace && (!move.rebased?.clean || byHistory.size) && (move.root || move.baseRoot)) {
            const here = move.baseRoot && move.baseRoot !== move.base ? await this.treeDiff(move.baseRoot, move.base) : undefined;
            const there = move.root && move.root !== move.theirs ? await this.treeDiff(move.root, move.theirs) : undefined;
            // Where HEAD was, what isn't known of a commit is as the start state has it; of one under it, as before its own.
            const headWas = move.restrict?.[0] ?? move.leaves;
            if (here?.size || there?.size) {
                const sofar = incoming;
                incoming = new Map(await Promise.all(paths.map(async (p): Promise<[string, TreeChange]> => {
                    if ((move.rebased?.clean && !byHistory.has(p)) || byFolder.has(p)) return [p, sofar.get(p)!];
                    const d = raw.get(p)!;
                    // What comes in was made on top of the base, so it holds the base's own lines too: where it isn't
                    // known to (a commit made elsewhere on top of the turn's, after a push), both sides are left as
                    // they are, with those lines in each.
                    const old = here?.has(p) && (there?.has(p) || !move.baseRoot || move.root) ? await this.heldOn(move.base, p, move.baseRoot, move.base === headWas ? this.baseline.get(p)!.entry : here.get(p)!.old) : d.old;
                    return [p, { path: p, old, now: there?.has(p) ? await this.heldOn(move.theirs, p, move.root, there.get(p)!.old) : d.now }];
                })));
            }
        }
        return { incoming, byFolder };
    }

    private async settleCommit(move: BroughtMove, paths: string[], raw: Incoming, incoming: Incoming, byFolder: Set<string>, restrictDiff?: Map<string, TreeChange>) {
        const { makes, onto, root } = move.settles!;
        const made = this.settled.get(makes)!;
        const under = root === onto ? new Map<string, TreeChange>() : await this.treeDiff(root, onto);
        // A file its commits there didn't touch is as the commit made has it. A rebase's: with what the other commits
        // it moved did to it (another branch's, under the turn's own).
        const replayed = restrictDiff ? undefined : await this.treeDiff(move.theirs, makes);
        const after: string[] = [];
        /** Such a file, where what came in holds the turn's own lines: as the commit made has it, without those. */
        const without = async (p: string, has: Entry | undefined): Promise<Entry | undefined | null> => {
            const inc = incoming.get(p), was = raw.get(p);
            if (!inc || !was || byFolder.has(p) || sameEntry(inc.now, was.now)) return has;
            const oids = [has, was.now, inc.now].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
            await this.loadBlobs(oids, this.options.readEnv);
            await this.loadBlobs(oids, this.repoEnv);
            const merged = this.tryMerge(was.now, { entry: has }, inc.now, false);
            return merged ? merged.entry : null;
        };
        // A file the turn's commits there changed, which comes in under another name: Git carried their lines over
        // to it (carryRenamed). The commit made holds it under the new name: without those lines, as this.
        {
            const goneHere = paths.filter((p) => under.has(p) && !made.files.has(p) && !!incoming.get(p)!.old && isFileMode(incoming.get(p)!.old!.mode) && !incoming.get(p)!.now);
            const comeHere = goneHere.length ? paths.filter((p) => !under.has(p) && !made.files.has(p) && !incoming.get(p)!.old && !!incoming.get(p)!.now && isFileMode(incoming.get(p)!.now!.mode)) : [];
            for (const [from, to] of await this.renamedTo(goneHere, comeHere, (p) => incoming.get(p)!.old, (q) => incoming.get(q)!.now!, [this.repoEnv, this.options.readEnv])) {
                const there = under.get(from)!.now, was = this.heldBy(onto, from, this.baseline.get(from)!.entry);
                const has = restrictDiff ? restrictDiff.get(to)?.now : replayed?.has(to) ? replayed.get(to)!.now : incoming.get(to)!.now;
                if (!there || !was || !has || sameEntry(there, was)) continue;
                const oids = [there, was, has].flatMap((x) => (isFileMode(x.mode) ? [x.oid] : []));
                await this.loadBlobs(oids, this.options.readEnv);
                await this.loadBlobs(oids, this.repoEnv);
                const merged = this.tryMerge(there, { entry: was }, has, false) ?? this.tryCarry(there, { entry: was }, has, false);
                if (!merged) continue;
                made.files.set(to, merged.entry);
                made.files.set(from, undefined);
                // And so it comes into the start state: the file under its new name without the turn's lines,
                // as the one under its old name goes out of it without them.
                incoming = new Map(incoming).set(to, { path: to, old: incoming.get(to)!.old, now: merged.entry });
            }
        }
        for (const [p, d] of replayed ?? []) {
            if (under.has(p) || made.files.has(p)) continue;
            const has = await without(p, d.now);
            if (has === null) after.push(p);
            else made.files.set(p, has);
        }
        for (const p of paths) {
            // Each file once: a merge of several branches is taken by the first that changed it.
            if (made.files.has(p) || after.includes(p)) continue;
            const inc = incoming.get(p)!;
            if (!under.has(p)) {
                const has = await without(p, restrictDiff ? restrictDiff.get(p)!.now : raw.get(p)!.now);
                if (has === null) after.push(p);
                else made.files.set(p, has);
                continue;
            }
            const was = this.heldBy(onto, p, this.baseline.get(p)!.entry);
            // Nothing uncommitted in it: as the start state comes out of the move.
            if (sameEntry(was, this.baseline.get(p)!.entry)) {
                after.push(p);
                continue;
            }
            // What `onto` would hold of it, with what came in: not what's uncommitted in it.
            const oids = [was, inc.old, inc.now].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
            await this.loadBlobs(oids, this.options.readEnv);
            await this.loadBlobs(oids, this.repoEnv);
            const merged = this.tryMerge(inc.old, { entry: was }, inc.now, false);
            if (merged) made.files.set(p, merged.entry);
            else after.push(p);
        }
        this.settle = () => {
            for (const p of after) made.files.set(p, this.baseline.get(p)?.entry);
        };
        return incoming;
    }

    private async replace(move: BroughtMove, paths: string[], incoming: Incoming, onTopNow: () => Promise<boolean>, carriedAway?: CarriedAway) {
        // Each side without the turn's own commits there: what those did to a file stays the turn's work. A file its
        // commits changed is taken as they'd hold it had the turn written nothing (heldBy): with what of it wasn't
        // the turn's when it was committed, which stays behind there too, and without what changed in it since.
        // One side holds the turn's own commits and the other isn't known to: it does too where it was made on top
        // of that one (elsewhere, after a push), and then both are left as they are, with those lines in each.
        const onTop = await onTopNow();
        const here = !onTop && move.baseRoot && move.baseRoot !== move.base ? await this.treeDiff(move.baseRoot, move.base) : undefined;
        const held = new Map<string, Entry | undefined>();
        for (const p of here ? paths : []) if (here!.has(p)) held.set(p, await this.heldOn(move.base, p, move.baseRoot, this.baseline.get(p)?.entry));
        // A switch away from them: what they hold of the turn's stays behind (worked out once all moves are, below).
        if (move.kind === "checkout" && this.options.head && move.baseRoot && move.baseRoot !== move.base) {
            const changed = new Map(here), would = new Map(held);
            for (const [p, x] of carriedAway ?? []) {
                if (changed.has(p)) continue;
                changed.set(p, { path: p, old: x.has, now: x.has });
                would.set(p, x.would);
            }
            const before = new Set(changed.keys());
            await this.between(move.base, move.baseRoot, changed);
            for (const p of changed.keys()) if (!before.has(p) && this.baseline.has(p)) would.set(p, await this.heldOn(move.base, p, move.baseRoot, this.baseline.get(p)!.entry));
            if (changed.size) this.leaves.push({ at: move.base, root: move.baseRoot, changed, held: would, before: this.done - 1 });
        }
        // Back at a commit HEAD left earlier in the turn: nothing came in since, on balance. But in a file with
        // nothing uncommitted left in it where HEAD was (a commit of the turn's took it, and it stays there): that
        // one is as the commit come back to has it.
        const back = this.leftAt.get(move.theirs);
        if (back) {
            // (A file whose uncommitted lines come back with it under the name it has there: carried, not taken
            // as that commit has it.)
            const renamed = await this.carryRenamed(paths, incoming, (p) => (held.has(p) ? held.get(p) : incoming.get(p)!.old));
            const gone = paths.filter((p) => !renamed.has(p) && sameEntry(this.baseline.get(p)!.entry, held.has(p) ? held.get(p) : incoming.get(p)!.old));
            const kept = [...gone, ...renamed].map((p) => [p, this.baseline.get(p)!] as const);
            // So is one the two commits have alike, where what was uncommitted in it as HEAD left went with a
            // commit made since and stayed on its branch: it has nothing uncommitted in it now.
            const since = [...this.baseline.keys()].filter((p) => !incoming.has(p) && !sameEntry(this.baseline.get(p)!.entry, back.baseline.has(p) ? back.baseline.get(p)!.entry : this.startOf.get(p)));
            const has = since.length && since.length <= 4096 ? await entriesAt(this.options.root, move.theirs, since, this.options.deadline, this.options.pin) : undefined;
            // (As that commit would hold it had the turn written nothing: it may be one of the session's own.)
            for (const p of has ? since : []) if (sameEntry(this.baseline.get(p)!.entry, this.heldBy(move.theirs, p, has!.get(p)))) kept.push([p, this.baseline.get(p)!]);
            this.baseline.clear();
            for (const [p, b] of back.baseline) this.baseline.set(p, b);
            for (const [p, b] of kept) this.baseline.set(p, b);
            this.conflicts.clear();
            for (const p of back.conflicts) this.conflicts.add(p);
            this.applied.length = back.applied;
            this.moved = new Set(back.moved);
            for (const [p] of kept) this.moved.add(p);
            if (!gone.length) return;
            paths = gone;
            for (const p of paths) this.moved.add(p);
        }
        const there = !onTop && move.root && move.root !== move.theirs ? await this.treeDiff(move.root, move.theirs) : undefined;
        // A file the turn's commits there hold as the commit under them does, which one of them would hold otherwise
        // had the turn written nothing: what was uncommitted in it as the turn began, which the turn took out before
        // committing. The commit's files can't say so; it comes back with those lines.
        const would = new Map<string, Entry | undefined>();
        if (!onTop && move.root && move.root !== move.theirs) {
            for (const p of paths) {
                if (there?.has(p) || !this.startOf.has(p)) continue;
                const held = this.heldAt(move.theirs, p);
                if ("entry" in held && !sameEntry(held.entry, incoming.get(p)!.now)) would.set(p, held.entry);
            }
        }
        if (there?.size || held.size || would.size) {
            const raw = incoming;
            incoming = new Map(await Promise.all(paths.map(async (p): Promise<[string, TreeChange]> => [p, { path: p, old: held.has(p) ? held.get(p) : raw.get(p)!.old, now: there?.has(p) ? await this.heldOn(move.theirs, p, move.root, there.get(p)!.old) : would.has(p) ? would.get(p) : raw.get(p)!.now }])));
        }
        return { paths, incoming };
    }

    private async mergeFiles(move: BroughtMove, paths: string[], raw: Incoming, incoming: Incoming, restrictDiff?: Map<string, TreeChange>) {
        // Check EOL / filter conversion once per batch for paths where raw start.tree bytes differ from commit base.
        const rawDiffers = paths.filter((p) => {
            const cur = this.baseline.get(p)!;
            const inc = incoming.get(p)!;
            return mixed(cur) && cur.entry && inc.old && cur.entry.mode === inc.old.mode && cur.entry.oid !== inc.old.oid;
        });
        let asIs: Set<string> | undefined;
        let filtered: Set<string> | undefined;
        if (rawDiffers.length) {
            asIs = await this.options.storedAsIs(rawDiffers, this.options.deadline);
            const converted = rawDiffers.filter((p) => !asIs!.has(p));
            if (converted.length) {
                filtered = await nonByteComparable(this.options.root, converted, this.options.deadline, this.options.pin);
                const eolPaths = converted.filter((p) => !filtered!.has(p));
                if (eolPaths.length) {
                    const oursOids = eolPaths.map((p) => this.baseline.get(p)!.entry!.oid);
                    const baseOids = eolPaths.map((p) => incoming.get(p)!.old!.oid);
                    await Promise.all([this.loadBlobs(oursOids, this.options.readEnv), this.loadBlobs(baseOids, this.repoEnv)]);
                }
            }
        }

        const renamed = await this.carryRenamed(paths, incoming, (p) => incoming.get(p)!.old);
        if (renamed.size) {
            paths = paths.filter((p) => !renamed.has(p));
            for (const p of renamed) this.moved.add(p);
        }

        // First pass: fast paths (0 blob reads for untouched files) and collect files needing a 3-way merge.
        const needMerge: string[] = [];
        for (const p of paths) {
            const cur = this.baseline.get(p)!;
            const inc = incoming.get(p)!;
            const ours = cur.entry;
            const base = inc.old;
            const theirs = inc.now;

            if (sameEntry(base, theirs)) continue;
            if (sameEntry(ours, base) || (move.replace && cur.conflict)) {
                this.baseline.set(p, { entry: theirs, fromCommit: true });
                if (move.replace) this.conflicts.delete(p);
                continue;
            }
            if (sameEntry(ours, theirs)) {
                this.baseline.set(p, { entry: ours, buf: cur.buf, fromCommit: true });
                continue;
            }
            // Raw working-tree entry differing from commit base only by EOL or filter conversion: treat as matching base.
            if (mixed(cur) && ours && base && ours.mode === base.mode && asIs && !asIs.has(p)) {
                if (filtered?.has(p)) {
                    this.baseline.set(p, { entry: theirs, fromCommit: true });
                    continue;
                }
                const oursBuf = this.getBuf(ours, cur.buf);
                const baseBuf = this.getBuf(base);
                if (oursBuf && baseBuf && normalizeLf(oursBuf).equals(normalizeLf(baseBuf))) {
                    this.baseline.set(p, { entry: theirs, fromCommit: true });
                    continue;
                }
            }
            needMerge.push(p);
        }

        if (!needMerge.length) return;

        // Load all blobs needed for three-way merges in two batched calls (one for session+repo, one for repo).
        const sessionOids: string[] = [];
        const commitOids: string[] = [];
        for (const p of needMerge) {
            const cur = this.baseline.get(p)!;
            const inc = incoming.get(p)!;
            if (cur.entry && !cur.buf && isFileMode(cur.entry.mode)) sessionOids.push(cur.entry.oid);
            if (inc.old && isFileMode(inc.old.mode)) commitOids.push(inc.old.oid);
            if (inc.now && isFileMode(inc.now.mode)) commitOids.push(inc.now.oid);
            const r = restrictDiff?.get(p);
            if (r?.old && isFileMode(r.old.mode)) commitOids.push(r.old.oid);
            if (r?.now && isFileMode(r.now.mode)) commitOids.push(r.now.oid);
        }
        await Promise.all([this.loadBlobs(sessionOids, this.options.readEnv), this.loadBlobs(commitOids, this.repoEnv)]);
        // A side taken without the turn's own lines may be the file as the folder had it, not as a commit does.
        if (incoming !== raw) await this.loadBlobs(commitOids, this.options.readEnv);

        for (const p of needMerge) {
            const cur = this.baseline.get(p)!;
            const inc = incoming.get(p)!;
            const eolNorm = mixed(cur) && !!asIs && !asIs.has(p) && !filtered?.has(p);
            const made = this.startOf.has(p) && !this.startOf.get(p);
            let next = this.tryMerge(inc.old, cur, inc.now, eolNorm, false, undefined, made);
            // Concluded by hand: what came in beside the lines both changed is set aside; how the turn settled those
            // lines is its work, shown against what was there.
            // Lines that came in beside them and couldn't be placed are counted with the turn's: said (conflicts).
            let lost = false;
            if (!next && move.byHand) next = this.tryMerge(inc.old, cur, inc.now, eolNorm, true, () => (lost = true), made);
            if (next && lost) this.conflicts.add(p);
            // Not where what came in holds the turn's own lines: the merge's commit has them too.
            if (!next && restrictDiff && sameEntry(raw.get(p)?.now, inc.now) && sameEntry(raw.get(p)?.old, inc.old)) {
                const r = restrictDiff.get(p);
                if (r) next = this.tryMerge(r.old, cur, r.now, eolNorm);
            }
            if (next || move.replace) {
                // A switch or hard reset over what can't be merged onto it: the file as it has it.
                this.baseline.set(p, next ?? { entry: inc.now, fromCommit: true });
                if (move.replace) this.conflicts.delete(p);
            } else {
                this.baseline.set(p, { ...cur, conflict: true });
                this.conflicts.add(p);
            }
        }
    }

    private async apply(move: BroughtMove) {
        this.settle?.();
        this.settle = undefined;
        // One of its own commits made again (as above) is known as it was made.
        if (move.settles && !this.settled.has(move.settles.makes) && !this.madeAt.has(move.settles.makes)) this.settled.set(move.settles.makes, { onto: move.settles.onto, files: new Map() });
        if (move.settles && !this.madeBefore.has(move.settles.makes)) this.madeBefore.set(move.settles.makes, this.done + 1);
        if (move.owns) {
            const now = new Map(this.baseline);
            for (const commit of move.owns) this.madeAt.set(commit, now);
        }
        if (this.options.head) for (const u of this.options.undone ?? []) if (u.before === this.done) await this.leave(u.at, u.root, this.done, u.after, u.also);
        this.done++;
        if (this.options.head && move.isReset && move.baseRoot && move.baseRoot !== move.base) await this.leave(move.base, move.baseRoot, this.done - 1);
        if (move.rangeIndex !== this.turnOf) this.leftAt.clear();
        this.turnOf = move.rangeIndex;
        if (move.leaves) this.leftAt.set(move.leaves, { baseline: new Map(this.baseline), conflicts: new Set(this.conflicts), applied: this.applied.length, moved: new Set(this.moved) });
        let incoming: ReadonlyMap<string, TreeChange> = await this.treeDiff(move.base, move.theirs);
        if (move.skip?.length) {
            const skip = new Set(move.skip);
            incoming = new Map([...incoming].filter(([p]) => !skip.has(p)));
        }
        let carriedAway: CarriedAway | undefined;
        /** A switch or reset where one side holds the turn's own commits: the other was made on top of it, elsewhere (asked once). */
        let onTopOf: Promise<boolean> | undefined;
        const onTopNow = () => (onTopOf ??= move.baseRoot && !move.root ? isAncestor(this.options.root, move.base, move.theirs, this.options.deadline, this.options.pin) : move.root && !move.baseRoot ? isAncestor(this.options.root, move.theirs, move.base, this.options.deadline, this.options.pin) : Promise.resolve(false));
        /** Of a rebase that ran through: the files that go by what came in by the history (below). */
        const byHistory = new Set<string>();
        if (move.kind === "checkout" && move.replace && move.baseRoot) {
            ({ incoming, carriedAway } = await this.leavingCheckout(move, incoming, onTopNow));
        }
        if (move.rebased) incoming = await this.rebaseChanges(move, incoming, byHistory);
        // Nothing came in. A rebase that moved commits onto the turn's own still made commits to work out.
        if (!incoming.size && !(move.settles && !move.restrict && move.base !== move.theirs)) return;

        // For a merge commit (P1 -> M): restrict to paths that actually changed in P1 -> M.
        let restrictDiff: Map<string, TreeChange> | undefined;
        let paths: string[];
        /** Files a merge changed under another name than the change came in at, taken without the turn's own lines. */
        const landed = new Set<string>();
        if (move.restrict) {
            ({ paths, restrictDiff, incoming } = await this.mergePaths(move, incoming, landed));
            if (!paths.length) return;
        } else {
            paths = [...incoming.keys()];
        }

        if (move.isReset && !(await this.shouldApplyReset(move, paths, incoming))) return;

        // Initialize baseline entries from start snapshot for any paths not yet seen.
        const unseen = paths.filter((p) => !this.baseline.has(p));
        if (unseen.length) {
            const started = await this.options.getStart(unseen);
            for (const p of unseen) {
                this.baseline.set(p, { entry: started.get(p) });
                this.startOf.set(p, started.get(p));
            }
        }

        // A merge, a fast-forward or a rebase onto a commit that holds the turn's own commits (made on a branch it
        // left, say): each side as it would be had the turn written nothing, as a switch takes them below.
        const raw = incoming;
        const adjusted = await this.withoutOwnCommits(move, paths, raw, byHistory, landed, restrictDiff);
        incoming = adjusted.incoming;

        // Not one that brought nothing but the turn's own commits: nothing was left out for it.
        if (paths.length && (incoming === raw || paths.some((p) => !sameEntry(incoming.get(p)!.old, incoming.get(p)!.now)))) {
            if (!(move.part && this.applied.at(-1) === move.kind)) this.applied.push(move.kind);
            for (const p of paths) this.moved.add(p);
        }
        if (move.settles && this.settled.has(move.settles.makes)) {
            incoming = await this.settleCommit(move, paths, raw, incoming, adjusted.byFolder, restrictDiff);
        }
        if (move.replace) {
            const replacement = await this.replace(move, paths, incoming, onTopNow, carriedAway);
            if (!replacement) return;
            ({ paths, incoming } = replacement);
        }
        return this.mergeFiles(move, paths, raw, incoming, restrictDiff);
    }

    async run(): Promise<TransportResult> {
        for (const move of this.options.moves) {
            if (Date.now() >= this.options.deadline) break;
            await this.apply(move);
        }

        // For filtered/encoded files that can't be byte-compared on disk, record the latest blob from the turn's own commits.
        let ownCommitBlobs: Map<string, Entry> | undefined;
        if (this.applied.length && this.options.ownCommits?.length) {
            ownCommitBlobs = new Map<string, Entry>();
            for (const [a, b] of this.options.ownCommits.slice(0, MAX_TRANSITIONS)) {
                const changed = await this.treeDiff(a, b);
                for (const [p, c] of changed) if (c.now) ownCommitBlobs.set(p, c.now);
            }
        }

        // What the turn committed and then left (LeftWork). Per commit left: the files its own commits there changed, each
        // from what the commit would hold had the turn written nothing to what it holds. Not the part of that which the
        // commit the folder ended on has too (its own commits under both: the two commits' merge base): that is in the
        // folder, and is the folder's comparison to show.
        if (this.options.head) {
            this.settle?.();
            this.settle = undefined;
            // Its commits made after the last move: the start state was then what it is now.
            const now = this.leaves.length || this.options.undone?.some((u) => u.before >= this.done) ? new Map(this.baseline) : undefined;
            for (const own of now ? (this.options.owns ?? []) : []) if (own.before >= this.options.moves.length && !this.madeAt.has(own.commit)) this.madeAt.set(own.commit, now!);
            for (const u of this.options.undone ?? []) if (u.before >= this.done) await this.leave(u.at, u.root, this.done, u.after, u.also);
        }
        for (const l of this.options.head ? this.leaves : []) {
            if (Date.now() >= this.options.deadline) { this.unread = true; break; }
            /** As the turn began, for a file no move carried. */
            const fresh = [...l.changed.keys()].filter((p) => !this.startOf.has(p));
            const began = fresh.length ? await this.options.getStart(fresh) : new Map<string, Entry | undefined>();
            /** What `commit` (one of the turn's own, or made on them) would hold of `p` had the turn written nothing. */
            const would = async (commit: string, p: string): Promise<Entry | undefined> => {
                // A submodule's entry is told by the commits alone (below).
                const d = l.changed.get(p);
                if (d && (d.old?.mode === "160000" || d.now?.mode === "160000")) return uncarried(commit, p);
                if (commit === l.at && l.held.has(p)) return l.held.get(p);
                if (this.startOf.has(p)) return this.heldOn(commit, p, l.root, this.startOf.get(p));
                // As heldAt has it, with the file's own start in place of a carried one.
                let c = commit;
                for (let n = 0; n < 1024; n++) {
                    const made = this.settled.get(c);
                    if (!made) {
                        const then = this.madeAt.get(c);
                        return then?.has(p) ? then.get(p)!.entry : uncarried(commit, p);
                    }
                    if (made.files.has(p)) return made.files.get(p);
                    c = made.onto;
                }
                return uncarried(commit, p);
            };
            /**
             * A file no move carried (the folder's files don't differ in it between the turn's two ends), which the commits
             * the moves brought in changed all the same: as the turn began, then as each move before `commit` was made left
             * it in the commits. A submodule's entry always goes this way, from the commit the turn's own were made on: a
             * merge moves it and its folder stays where it was, so the folder doesn't say which commit it is at.
             */
            const uncarried = async (commit: string, p: string): Promise<Entry | undefined> => {
                const d = l.changed.get(p);
                let cur = d && (d.old?.mode === "160000" || d.now?.mode === "160000") ? d.old : began.get(p);
                const upTo = Math.min(this.madeBefore.get(commit) ?? l.before, this.done);
                for (let i = 0; i < upTo; i++) {
                    const came = (await this.treeDiff(this.options.moves[i]!.base, this.options.moves[i]!.theirs)).get(p);
                    if (came && sameEntry(cur, came.old)) cur = came.now;
                }
                return cur;
            };
            const both = l.at === this.options.head ? undefined : await mergeBase(this.options.root, l.at, this.options.head!, this.options.deadline, this.options.pin);
            const shared = both && both !== l.root && (this.settled.has(both) || this.madeAt.has(both)) ? await entriesAt(this.options.root, both, [...l.changed.keys()], this.options.deadline, this.options.pin) : undefined;
            const inHead = shared && both !== this.options.head ? await entriesAt(this.options.root, this.options.head!, [...l.changed.keys()], this.options.deadline, this.options.pin) : shared;
            const files: LeftWork["files"] = new Map();
            for (const [p, d] of l.changed) {
                const alone = await would(l.at, p);
                let from = alone, both_: { was?: Entry; has?: Entry; head?: Entry; alone?: Entry } | undefined;
                if (shared) {
                    // The turn's own work in what both have, put onto it.
                    const was = await would(both!, p), has = shared.get(p);
                    if (!sameEntry(was, has)) {
                        const oids = [was, has, from].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                        await this.loadBlobs(oids, this.options.readEnv);
                        await this.loadBlobs(oids, this.repoEnv);
                        const with_ = this.tryMerge(was, { entry: from }, has, false);
                        if (with_) {
                            from = with_.entry;
                            both_ = { was, has, head: inHead!.get(p), alone };
                        }
                    }
                }
                if (both_ ? !sameEntry(alone, d.now) : !sameEntry(from, d.now)) files.set(p, { old: from, now: d.now, under: d.old, ...(both_ ? { shared: both_ } : {}) });
            }
            if (files.size) this.left.push({ at: l.at, files });
        }

        // Moves that cancel out (away and back) left nothing out: nothing is said.
        if (this.applied.length && !this.conflicts.size && [...this.moved].every((p) => sameEntry(this.baseline.get(p)?.entry, this.startOf.get(p)))) this.applied.length = 0;

        return { baseline: this.baseline, syntheticBlobs: this.syntheticBlobs, applied: this.applied, conflicts: [...this.conflicts].sort(), ...(this.ambiguousReset ? { ambiguousReset: true } : {}), ...(this.unread ? { unread: true } : {}), ...(Object.keys(this.resets).length ? { resets: this.resets } : {}), ownCommitBlobs, ...(this.left.length ? { left: this.left } : {}) };
    }
}

/**
 * Formats a short, plain-language note naming what external Git history was set aside (e.g. "Excludes changes from a merge.").
 * Returns `undefined` when nothing was set aside.
 */
export function setAsideLine(kinds: readonly MoveKind[]): string | undefined {
    if (!kinds.length) return undefined;
    const counts = new Map<MoveKind, number>();
    for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1);
    const label = (k: MoveKind, n: number): string => {
        switch (k) {
            case "merge": return n === 1 ? "a merge" : `${n} merges`;
            case "pull": return n === 1 ? "a pull" : `${n} pulls`;
            case "rebase": return n === 1 ? "a rebase" : `${n} rebases`;
            case "checkout": return n === 1 ? "a branch switch" : `${n} branch switches`;
            case "reset": return n === 1 ? "a reset" : `${n} resets`;
        }
    };
    const parts = (["merge", "pull", "rebase", "checkout", "reset"] as MoveKind[])
        .filter((k) => counts.has(k))
        .map((k) => label(k, counts.get(k)!));
    if (!parts.length) return undefined;
    const joined = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
    return `Excludes changes from ${joined}.`;
}
