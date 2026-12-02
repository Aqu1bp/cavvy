// What a turn (or a session's span of turns) changed on its own, separate from external Git history brought in
// while it ran: fast-forwards, merge commits, pulls, rebases, branch switches and working-tree resets.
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
import { blobId, blobs, git, readRegular, type Entry } from "../server/git-changes";
import { MAX_DIFF_INPUT, textOf } from "../server/diffs";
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
const REBASE_STEP = /^(?:rebase|pull\b[^:]*)\s+\((?:pick|reword|edit|squash|fixup|continue|merge|skip|finish|abort)\):/;
/** Standalone rebase steps (continuing a rebase begun in an earlier turn): the turn's own commit work. */
const REBASE_CONTINUE = /^(?:rebase|pull\b[^:]*)\s+\((?:pick|reword|edit|squash|fixup|continue|merge)\):/;
const ZERO_OID = /^0+$/;
/** At most this many external transitions processed for a single turn, or for one stretch between two turns. */
const MAX_TRANSITIONS = 64;

export type MoveKind = "merge" | "pull" | "rebase" | "checkout" | "reset";

export interface ReflogEntry {
    from: string;
    to: string;
    time: number;
    msg: string;
    /** Index into `ranges` when read via `readReflogEntries({ ranges })`, identifying the enclosing turn. */
    rangeIndex?: number;
    /** Not a turn's: made by hand after the turn at this place among a session's (madeIn). */
    gap?: number;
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
     * With `between`: the commit HEAD was on as that stretch began (`old`) and as it ended (`now`), where it holds the
     * turns' own lines (those of commits made on its `root`). They went or came with the commit and are the turns'
     * still: each side is read without them.
     */
    gapStrip?: { old?: Held; now: Held[] };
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
     * and whatever of it wasn't the turn's then (left uncommitted before it, changed by hand between turns). So the
     * start state as it was when each was made is kept: that, not the commit, is what such a commit would hold had
     * the turn written nothing.
     */
    owns?: string[];
    /** A merge the turn concluded by hand: where both sides changed the same lines, its resolution is the turn's work. */
    byHand?: true;
    /**
     * Not a move of HEAD: what changed in the folder between two of a session's turns, as their captures have it
     * (`base` and `theirs` aren't read). It's nobody's turn's work, so it's carried into the start state as what a
     * move brings in is, and nothing is said of it. Where it changed lines the session had changed, those stay the
     * session's (as they are now, against how the session found them).
     */
    between?: ReadonlyMap<string, TreeChange>;
    /**
     * The move made the commit `makes` out of `onto`, which holds the turn's own commits on `root`: a merge made on
     * them, or their rebase. What `makes` would hold of a file had the turn written nothing is worked out with the
     * move: what `onto` would, with what the move brought in. Not the start state as the move leaves it, which has
     * what isn't committed too.
     */
    settles?: { makes: string; onto: string; root: string };
    /**
     * A merge the person made between two turns (after the one at `gap`), over a commit that holds the turns' lines:
     * read only for what its commit holds (`settles`). What it did to the folder is among what changed between the
     * turns (`between`).
     */
    settleOnly?: true;
    gap?: number;
    /** With `gap`: where it came among everything read, for its place among the person's commits there (HandCommit.order). */
    order?: number;
    /**
     * With `between`: the stretch up to a commit the person made (`makes`, on `onto`). The files it changed are in the
     * commit as the folder had them then: what it would hold of them had the turns written nothing is the start state
     * as this leaves it. Its other files it holds as `onto` does.
     */
    handMade?: { makes: string; onto: string };
}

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

/** Quick reflog stamp (size + mtime) for cache keying without starting git. */
export async function reflogStamp(gitDir: string): Promise<string> {
    const log = await readRegular(join(gitDir, "logs", "HEAD"), 1).catch(() => undefined);
    return log ? `${log.size}` : "-";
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
/** A merge that made a commit: not a fast-forward, nor a step of a rebase. */
const mergeMade = (e: ReflogEntry) => /^(?:merge|pull)\b|^commit \(merge\):/.test(e.msg) && !/: Fast-forward$/.test(e.msg) && !REBASE_START.test(e.msg) && !REBASE_STEP.test(e.msg);
/** Where the person moved HEAD between two turns, among `entries`: commits, merges, rebases, switches, resets. Each marked as after the turn `gap`. */
/** A commit that holds the turns' own commits, and the commit those were made on top of. */
export interface Held {
    commit: string;
    root: string;
}
/** A commit the person made between two turns: on which commit, after which turn, and where among what's read (BroughtMove.order). */
export interface HandCommit {
    commit: string;
    on: string;
    gap: number;
    order: number;
}

export const madeIn = (entries: readonly ReflogEntry[], gap: (e: ReflogEntry) => number): ReflogEntry[] =>
    entries.filter((e) => !isZero(e.from) && (e.from !== e.to || REBASE_START.test(e.msg) || REBASE_STEP.test(e.msg))).map((e) => ({ from: e.from, to: e.to, time: e.time, msg: e.msg, gap: gap(e) }));

/**
 * Entries with `gap` are where the person moved HEAD between the turns (madeIn), in their place among the turns'. A
 * commit of theirs holds what the folder had then, the turns' own lines with it, and so does a merge or a rebase made on
 * one: where a move takes a side "without the turns' own commits" (`root`, `baseRoot`), it's without these too. Nothing
 * of theirs brings anything in here: what it did to the folder is among what changed between the turns. `hand` lists
 * their commits, and `held` says of a commit whether it holds the turns' own lines and from which commit on: for those
 * to be read out of what changed in the folder as HEAD was moved to or from it (BroughtMove.gapStrip).
 */
export async function classifyReflogMoves(
    cwd: string,
    entries: readonly ReflogEntry[],
    deadline: number,
    pin?: { gitDir: string; real: string },
): Promise<{ moves: BroughtMove[]; ownCommits: [string, string][]; owns: OwnCommit[]; hand: HandCommit[]; held: (commit: string) => Held | undefined; /** Some of what moved HEAD wasn't read (a turn with more moves than are read, or Git couldn't say): it may be counted. */ unread?: boolean }> {
    const moves: BroughtMove[] = [];
    const ownCommits: [string, string][] = [];
    const owns: OwnCommit[] = [];
    const hand: HandCommit[] = [];
    /** Its own commits since the last move: the next one's (BroughtMove.owns). */
    let since: string[] = [];
    if (!entries.length) return { moves, ownCommits, owns, hand, held: () => undefined };

    const visited = new Set<string>();
    const created = new Set<string>();
    /** Each of the turn's own commits, and the commit it was made on. */
    const madeOn = new Map<string, string>();
    /** The commit `c` holds the turn's own commits on top of: `c` itself when it isn't one of them. */
    /** The person's commits between the turns, and the commit each was made on. */
    const handOn = new Map<string, string>();
    /** A merge commit made on one of those: it holds their lines too, with what the merge brought. */
    const mergedOn = new Map<string, string>();
    const rootOf = (c: string) => {
        let r = c;
        for (let n = 0; n < 4096 && (madeOn.has(r) || handOn.has(r) || mergedOn.has(r)); n++) r = madeOn.get(r) ?? handOn.get(r) ?? mergedOn.get(r)!;
        return r;
    };
    if (!isZero(entries[0]!.from)) visited.add(entries[0]!.from);
    /** A move of the entry `e`: its turn, and (on its first) where HEAD was. */
    let left: ReflogEntry | undefined;
    /** The moves read so far of each turn, and of each stretch between two: each has its own MAX_TRANSITIONS. */
    const read = new Map<string, number>();
    const turnOf = (e: ReflogEntry) => (e.gap !== undefined ? `gap ${e.gap}` : `turn ${e.rangeIndex ?? 0}`);
    const full = (e: ReflogEntry) => (read.get(turnOf(e)) ?? 0) >= MAX_TRANSITIONS;
    let unread = false;
    const add = (e: ReflogEntry, move: BroughtMove, from = e.from) => {
        read.set(turnOf(e), (read.get(turnOf(e)) ?? 0) + 1);
        moves.push({ ...move, ...(left !== e ? { leaves: from } : {}), ...(e.rangeIndex !== undefined ? { rangeIndex: e.rangeIndex } : {}), ...(since.length ? { owns: since } : {}), ...(move.gap !== undefined ? { order: entries.indexOf(e) } : {}) });
        since = [];
        left = e;
    };
    const rootsOf = (base: string, theirs: string) => ({ ...(rootOf(theirs) !== theirs ? { root: rootOf(theirs) } : {}), ...(rootOf(base) !== base ? { baseRoot: rootOf(base) } : {}) });
    const roots = (e: ReflogEntry) => rootsOf(e.from, e.to);
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (full(e)) {
            if (e.from !== e.to) unread = true;
            continue;
        }
        if (e.gap !== undefined && !REBASE_START.test(e.msg)) {
            if (REBASE_STEP.test(e.msg) || e.from === e.to) continue;
            if (OWN_COMMIT.test(e.msg)) {
                handOn.set(e.to, e.from);
                hand.push({ commit: e.to, on: e.from, gap: e.gap, order: i });
            } else if (mergeMade(e)) {
                // No commit known to hold the turns' lines: nor does this one.
                if (!madeOn.size && !handOn.size && !mergedOn.size) continue;
                const parents = await parentsOf(cwd, e.to, deadline, pin);
                if (parents.length < 2 || parents[0] !== e.from) continue;
                if (rootOf(e.from) === e.from && !parents.some((pk) => rootOf(pk) !== pk)) continue;
                for (let p = 1; p < parents.length; p++) {
                    const mb = full(e) ? undefined : await mergeBase(cwd, e.from, parents[p]!, deadline, pin);
                    if (!mb) unread = true;
                    if (mb && mb !== parents[p]) add(e, { kind: "merge", base: mb, theirs: parents[p]!, restrict: [e.from, e.to], ...rootsOf(mb, parents[p]!), settles: { makes: e.to, onto: e.from, root: rootOf(e.from) }, settleOnly: true, gap: e.gap });
                }
                mergedOn.set(e.to, e.from);
            }
            continue;
        }
        if (isZero(e.from)) {
            created.add(e.to);
            visited.add(e.to);
            continue;
        }

        // Rebase block: `rebase (start)` ... `rebase (finish)` or `rebase (abort)`.
        if (REBASE_START.test(e.msg)) {
            const rStart = e.from;
            const rOnto = e.to;
            const i0 = i;
            const kind: MoveKind = /^pull\b/.test(e.msg) ? "pull" : "rebase";
            let aborted = false;
            let j = i + 1;
            while (j < entries.length && REBASE_STEP.test(entries[j]!.msg) && entries[j]!.gap === e.gap) {
                if (REBASE_ABORT.test(entries[j]!.msg)) {
                    aborted = true;
                    break;
                }
                if (REBASE_FINISH.test(entries[j]!.msg)) break;
                j++;
            }
            const endIdx = j < entries.length && REBASE_STEP.test(entries[j]!.msg) && entries[j]!.gap === e.gap ? j : j - 1;
            const finalTo = entries[endIdx]!.to;
            i = endIdx;
            if (!aborted) {
                const mb = await mergeBase(cwd, rStart, rOnto, deadline, pin);
                if (!mb) unread = true;
                // HEAD held commits of the turn's own (or the person's, with its lines): moved, the new ones hold them
                // too, with what they were moved onto.
                // Or what it was moved onto holds them, and other commits were moved onto those.
                const held = !!mb && finalTo !== rStart && finalTo !== rOnto && (rootOf(rStart) !== rStart || rootOf(rOnto) !== rOnto);
                const settles = held ? { settles: { makes: finalTo, onto: rStart, root: rootOf(rStart) } } : {};
                // By hand between turns: what it did to the folder is among what changed between them. Only what the
                // commits it made hold is worked out, and the turns' lines it brought are taken out again.
                const byHand = e.gap !== undefined ? { settleOnly: true as const, gap: e.gap } : {};
                const rebased = e.gap === undefined && finalTo !== rStart ? { rebased: { from: rStart, to: finalTo, clean: !entries.slice(i0, endIdx + 1).some((s) => /\((?:continue|skip|edit|squash|fixup|reword)\):/.test(s.msg)), ...(rootOf(rStart) !== rStart ? { root: rootOf(rStart) } : {}) } } : {};
                if (e.gap !== undefined && !held) {
                    // Nothing of the turns' in what it made.
                } else if (mb && mb !== rOnto) add(e, { kind, base: mb, theirs: rOnto, ...rootsOf(mb, rOnto), ...settles, ...byHand, ...rebased }, rStart);
                // Onto what they were on already: nothing comes in by the history. Its commits are made again in one
                // line, though, and a merge among them made that way can leave the files otherwise (`rebased`).
                else if (held || (mb && rebased.rebased)) add(e, { kind, base: rOnto, theirs: rOnto, ...settles, ...byHand, ...rebased }, rStart);
                if (created.has(rStart)) created.add(finalTo);
                if (held && mb === rOnto) mergedOn.set(finalTo, rStart);
                else if (held) {
                    // Only its own, straight on where they left what they're moved onto: a reset back down the new ones
                    // only undoes its own. Not with the person's (`byHand`) or a merge among them.
                    let own: string | undefined = rStart;
                    for (let n = 0; n < 4096 && own !== undefined && own !== mb; n++) own = madeOn.get(own);
                    (own === mb ? madeOn : mergedOn).set(finalTo, rOnto);
                }
            }
            visited.add(rOnto);
            visited.add(finalTo);
            continue;
        }

        if (e.from === e.to) continue;

        // Turn's own commits (and continuing a rebase started in an earlier turn).
        if (OWN_COMMIT.test(e.msg) || REBASE_CONTINUE.test(e.msg)) {
            ownCommits.push([e.from, e.to]);
            owns.push({ commit: e.to, before: moves.length, ...(e.rangeIndex !== undefined ? { rangeIndex: e.rangeIndex } : {}) });
            since.push(e.to);
            created.add(e.to);
            madeOn.set(e.to, e.from);
            visited.add(e.to);
            continue;
        }

        // Rebase abort without a start in this span: HEAD moved back to pre-rebase commit.
        if (REBASE_ABORT.test(e.msg)) {
            add(e, { kind: "rebase", base: e.from, theirs: e.to });
            visited.add(e.to);
            continue;
        }

        // Reset: one that only undoes the turn's own commits (back down the commits it made, one on the other) brings
        // nothing in. Not one that also drops what came in under them (a merge or a rebase it committed on top of).
        if (/^reset:/.test(e.msg)) {
            let under: string | undefined = e.from;
            for (let n = 0; n < 4096 && under !== undefined && under !== e.to; n++) under = madeOn.get(under);
            if (under === e.to) {
                visited.add(e.to);
                continue;
            }
            add(e, { kind: "reset", base: e.from, theirs: e.to, isReset: true, replace: true, ...roots(e) });
            visited.add(e.to);
            continue;
        }

        // Branch switch / checkout.
        if (/^checkout:/.test(e.msg)) {
            add(e, { kind: "checkout", base: e.from, theirs: e.to, replace: true, ...roots(e) });
            visited.add(e.to);
            continue;
        }

        // Merge, pull, `commit (merge):`, or any other non-committing HEAD move.
        // Fast-forwards move HEAD onto an existing commit (which may itself be a merge commit whose first parent is `e.from`);
        // always transport the full `e.from -> e.to` delta so an earlier merge's conflict resolution isn't credited here.
        const kind: MoveKind = /^pull\b/.test(e.msg) ? "pull" : "merge";
        if (/: Fast-forward$/.test(e.msg)) {
            add(e, { kind, base: e.from, theirs: e.to, ...roots(e) });
        } else {
            const parents = await parentsOf(cwd, e.to, deadline, pin);
            if (parents.length >= 2 && parents[0] === e.from) {
                // On its own commits, or bringing some in: the commit made holds them.
                const holds = parents.some((pk) => rootOf(pk) !== pk);
                for (let p = 1; p < parents.length; p++) {
                    const pk = parents[p]!;
                    const mb = full(e) ? undefined : await mergeBase(cwd, e.from, pk, deadline, pin);
                    if (!mb) unread = true;
                    if (mb && mb !== pk) add(e, { kind, base: mb, theirs: pk, restrict: [e.from, e.to], ...(parents.length === 2 && /: Merge made by /.test(e.msg) ? { whole: true as const } : {}), ...rootsOf(mb, pk), ...(HAND_MERGE.test(e.msg) ? { byHand: true as const } : {}), ...(holds ? { settles: { makes: e.to, onto: e.from, root: rootOf(e.from) } } : {}) });
                }
                if (holds) mergedOn.set(e.to, e.from);
            } else {
                add(e, { kind, base: e.from, theirs: e.to, ...roots(e) });
            }
        }
        visited.add(e.to);
    }

    return { moves, ownCommits, owns, hand, held: (c) => (rootOf(c) !== c ? { commit: c, root: rootOf(c) } : undefined), ...(unread ? { unread: true } : {}) };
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
 * `ours` is a start state and `base` the file over it, with the lines the turns added and without the ones they took
 * out. What `theirs` (the person, between turns) did to the base, done to ours, line by line of the base:
 *
 * - a line theirs added comes in where it put it, and one of ours it took out goes;
 * - a line the turns added that it changed (as many lines put as taken, so line for line) is its own from then on,
 *   and comes in. One it took out is gone, and nothing changes in ours for it;
 * - a line the turns put in place of one of ours that it changed again is still the turns' change, as it is now: ours
 *   keeps the line that was there;
 * - the rest of ours stays, the lines the turns took out among it.
 *
 * mergeText3 gives up where a change of theirs touches lines the turns changed, which is every change inside a file
 * they made. This always has an answer: it never has to weigh one side's lines against the other's.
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

/**
 * Transports an opening baseline across a chronological list of external `BroughtMove` transitions.
 *
 * `getStart` returns the opening snapshot's entry for a path; `getEnd` returns the closing snapshot's entry
 * (used only for reset `--soft`/`--mixed` vs `--hard` detection); `readBlobs` reads from session + repo objects;
 * `storedAsIs` reports which paths Git stores without EOL/filter conversion.
 */
export async function transportBaseline(o: {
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
    resetDecisions?: ReadonlyMap<string, ResetDecision>;
    storedAsIs: (paths: readonly string[], deadline: number) => Promise<Set<string>>;
    pin?: { gitDir: string; real: string };
    deadline: number;
}): Promise<TransportResult> {
    const baseline = new Map<string, BaselineEntry>();
    const syntheticBlobs = new Map<string, Buffer>();
    const applied: MoveKind[] = [];
    const conflicts = new Set<string>();
    let ambiguousReset = false;
    let unread = false;
    const resets: Record<string, ResetDecision> = {};
    const blobCache = new Map<string, Buffer>();
    /** Each transported path as the turn began. */
    const startOf = new Map<string, Entry | undefined>();
    /** The paths a move of HEAD changed (not those only changed between turns). */
    let moved = new Set<string>();
    /** The start state as HEAD left each commit, within one turn: back there, it's that again. */
    const leftAt = new Map<string, { baseline: Map<string, BaselineEntry>; conflicts: Set<string>; applied: number; moved: Set<string> }>();
    let turnOf: number | undefined;
    /** The start state as each of the turn's own commits was made (BroughtMove.owns). */
    const madeAt = new Map<string, Map<string, BaselineEntry>>();
    /** A file as one of its own commits would hold it had the turn written nothing; `otherwise` where that isn't known. */
    /** BroughtMove.settles, per commit made: the files worked out, the rest as `onto` would hold them. */
    const settled = new Map<string, { onto: string; files: Map<string, Entry | undefined> }>();
    /** Files a move settles as the start state comes out of it: set once it has. */
    let settle: (() => void) | undefined;
    /** The same of moves the person made between turns: set once that whole stretch is carried. */
    let late: (() => void)[] = [];
    /** What `commit` would hold of `p` had the turn written nothing; or the commit that says, where it's none of the turn's: that one holds it as it is. */
    const heldAt = (commit: string, p: string): { entry: Entry | undefined } | { at: string } => {
        // Not for ever: a rebase there and back within a second makes the very commit it began from again.
        let c = commit;
        for (let n = 0; n < 1024; n++) {
            const made = settled.get(c);
            if (!made) {
                const then = madeAt.get(c);
                return then ? { entry: then.has(p) ? then.get(p)!.entry : startOf.get(p) } : { at: c };
            }
            if (made.files.has(p)) return { entry: made.files.get(p) };
            c = made.onto;
        }
        return { at: c };
    };
    const heldBy = (commit: string, p: string, otherwise: Entry | undefined): Entry | undefined => {
        const held = heldAt(commit, p);
        return "at" in held ? otherwise : held.entry;
    };
    /**
     * The same where the turns' commits there are known to lie on `root`. A commit that says and is neither holds the
     * file as it is: another's, which a rebase by hand put the turns' commits onto (`otherwise` is as the root has it).
     */
    const lookedUp = new Map<string, Promise<Entry | undefined>>();
    const heldOn = async (commit: string, p: string, root: string | undefined, otherwise: Entry | undefined): Promise<Entry | undefined> => {
        const held = heldAt(commit, p);
        if (!("at" in held)) return held.entry;
        if (held.at === commit || held.at === root) return otherwise;
        const key = `${held.at}\0${p}`, at = held.at;
        let found = lookedUp.get(key);
        if (!found) lookedUp.set(key, (found = entriesAt(o.root, at, [p], o.deadline, o.pin).then((all) => all.get(p))));
        return found;
    };

    const loadBlobs = async (oids: readonly string[], env: Record<string, string>): Promise<void> => {
        const missing = [...new Set(oids.filter((id) => !blobCache.has(id) && !syntheticBlobs.has(id) && !o.extraBlobs?.has(id)))];
        if (!missing.length) return;
        const found = await blobs(o.root, missing, o.deadline, env).catch(() => new Map<string, Buffer>());
        for (const [id, buf] of found) blobCache.set(id, buf);
    };
    const getBuf = (entry: Entry | undefined, buf?: Buffer): Buffer | undefined => buf ?? (entry ? (syntheticBlobs.get(entry.oid) ?? o.extraBlobs?.get(entry.oid) ?? blobCache.get(entry.oid)) : undefined);
    const repoEnv: Record<string, string> = { GIT_NO_REPLACE_OBJECTS: "1", ...(o.pin ? { GIT_DIR: o.pin.gitDir, GIT_WORK_TREE: o.pin.real } : {}) };
    /** What two commits differ in, asked once. */
    const asked = new Map<string, Promise<Map<string, TreeChange>>>();
    const treeDiff = (a: string, b: string): Promise<Map<string, TreeChange>> => {
        const key = `${a}:${b}`;
        let d = asked.get(key);
        if (!d) asked.set(key, (d = diffTreeEntries(o.root, a, b, o.deadline, o.pin, () => (unread = true))));
        return d;
    };

    const isFileMode = (m?: string) => m === "100644" || m === "100755";

    /**
     * `made`: the file wasn't there as the span began (one of its turns made it). The side that hasn't it is taken as
     * the file with no lines: what someone else added to it since is theirs, and the rest stays the turns'.
     */
    const tryMerge = (base: Entry | undefined, cur: BaselineEntry, theirs: Entry | undefined, eolNorm: boolean, keepOurs = false, onLost?: () => void, made = false): BaselineEntry | undefined => {
        if (sameEntry(base, theirs)) return cur;
        if (sameEntry(cur.entry, base)) return { entry: theirs, fromCommit: true };
        if (sameEntry(cur.entry, theirs)) return { entry: cur.entry, buf: cur.buf, fromCommit: true };
        if (made && base && !cur.entry !== !theirs) {
            const has = cur.entry ?? theirs!;
            if (!isFileMode(base.mode) || !isFileMode(has.mode)) return undefined;
            const bBuf = getBuf(base), hBuf = getBuf(has, cur.entry ? cur.buf : undefined);
            if (!bBuf || !hBuf || bBuf.length > MAX_DIFF_INPUT || hBuf.length > MAX_DIFF_INPUT) return undefined;
            const bText = textOf(bBuf), hText = textOf(hBuf);
            if (bText === undefined || hText === undefined) return undefined;
            const merged = cur.entry ? mergeText3(bText, hText, "", { keepOurs, onLost }) : mergeText3(bText, "", hText, { keepOurs, onLost });
            if (merged === undefined) return undefined;
            if (!merged.length) return { entry: undefined, fromCommit: true };
            const buf = Buffer.from(merged.endsWith("\n") || !hText.endsWith("\n") ? merged : `${merged}\n`, "utf-8");
            const oid = blobId(buf, o.algo);
            syntheticBlobs.set(oid, buf);
            return { entry: { mode: has.mode, oid, size: buf.length }, buf, fromCommit: true };
        }
        if (!base || !cur.entry || !theirs) return undefined;
        if (!isFileMode(base.mode) || !isFileMode(cur.entry.mode) || !isFileMode(theirs.mode)) return undefined;
        const bBuf = getBuf(base);
        const oBuf = getBuf(cur.entry, cur.buf);
        const tBuf = getBuf(theirs);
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
        const oid = blobId(buf, o.algo);
        syntheticBlobs.set(oid, buf);
        return { entry: { mode, oid, size: buf.length }, buf, fromCommit: true };
    };

    /**
     * Which of `come` (files that come in) each of `gone` (files taken away) is under its new name: the same file; or
     * the one most like it among those named alike (Git's own measure is of bytes kept, at least half: here of lines).
     */
    const renamedTo = async (gone: readonly string[], come: readonly string[], oldOf: (p: string) => Entry | undefined, nowOf: (q: string) => Entry, envs: Record<string, string>[]): Promise<Map<string, string>> => {
        const pairs = new Map<string, string>();
        if (!gone.length || !come.length) return pairs;
        const taken = new Set<string>();
        const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
        const stem = (p: string) => (name(p).includes(".") ? p.slice(0, p.lastIndexOf(".")) : p);
        const lines = (e: Entry) => {
            const buf = getBuf(e);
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
                if (alike.length) for (const env of envs) await loadBlobs(oids, env);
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
    };

    /** By hand between turns, where the lines the turns added are in the way of a merge: see carryOnto. */
    const tryCarry = (base: Entry | undefined, cur: BaselineEntry, theirs: Entry | undefined, made: boolean): BaselineEntry | undefined => {
        if (!base || !theirs || (!cur.entry && !made)) return undefined;
        if (!isFileMode(base.mode) || !isFileMode(theirs.mode) || (cur.entry && !isFileMode(cur.entry.mode))) return undefined;
        const bBuf = getBuf(base), tBuf = getBuf(theirs), oBuf = cur.entry ? getBuf(cur.entry, cur.buf) : Buffer.alloc(0);
        if (!bBuf || !tBuf || !oBuf || bBuf.length > MAX_DIFF_INPUT || tBuf.length > MAX_DIFF_INPUT || oBuf.length > MAX_DIFF_INPUT) return undefined;
        const bText = textOf(bBuf), tText = textOf(tBuf), oText = textOf(oBuf);
        if (bText === undefined || tText === undefined || oText === undefined) return undefined;
        const carried = carryOnto(bText, oText, tText);
        // A file the turns made, with nothing in it that isn't theirs: not there.
        if (!carried.length && !cur.entry) return { entry: undefined, fromCommit: true };
        const buf = Buffer.from(carried, "utf-8");
        const oid = blobId(buf, o.algo);
        syntheticBlobs.set(oid, buf);
        return { entry: { mode: cur.entry?.mode === base.mode || !cur.entry ? theirs.mode : cur.entry.mode, oid, size: buf.length }, buf, fromCommit: true };
    };

    for (const move of o.moves) {
        if (Date.now() >= o.deadline) break;
        settle?.();
        settle = undefined;
        // Back in a turn: what the stretch before it left to settle (below) is settled now, with all of it carried.
        if (move.gap === undefined && !move.between && late.length) {
            for (const done of late) done();
            late = [];
        }
        // One of its own commits made again (as above) is known as it was made.
        if (move.settles && !settled.has(move.settles.makes) && !madeAt.has(move.settles.makes)) settled.set(move.settles.makes, { onto: move.settles.onto, files: new Map() });
        if (move.owns) {
            const now = new Map(baseline);
            for (const commit of move.owns) madeAt.set(commit, now);
        }
        if (move.handMade && move.between) {
            // The files the person's commit changed: it holds them as the start state has them once this is carried.
            if (!settled.has(move.handMade.makes)) settled.set(move.handMade.makes, { onto: move.handMade.onto, files: new Map() });
            const files = settled.get(move.handMade.makes)!.files, paths = [...move.between.keys()];
            settle = () => {
                for (const p of paths) files.set(p, baseline.get(p)?.entry);
            };
        }
        if (move.between || move.rangeIndex !== turnOf) leftAt.clear();
        turnOf = move.rangeIndex;
        if (move.leaves) leftAt.set(move.leaves, { baseline: new Map(baseline), conflicts: new Set(conflicts), applied: applied.length, moved: new Set(moved) });
        let incoming: ReadonlyMap<string, TreeChange> = move.between ?? (await treeDiff(move.base, move.theirs));
        /** Of a rebase that ran through: the files that go by what came in by the history (below). */
        const byHistory = new Set<string>();
        // A switch away from the turn's own commits. A file that had something uncommitted in it before, which the
        // turn's writes took out again before committing, is the same in both commits: but its commit would hold those
        // lines had the turn written nothing, and they'd stay behind with it.
        if (move.kind === "checkout" && move.replace && move.baseRoot) {
            const more = [...new Set([...(o.changed ?? []), ...baseline.keys()])].filter((p) => !incoming.has(p));
            const has = more.length && more.length <= 4096 ? await entriesAt(o.root, move.theirs, more, o.deadline, o.pin) : new Map<string, Entry>();
            const fresh = [...has.keys()].filter((p) => !baseline.has(p));
            const started = fresh.length ? await o.getStart(fresh) : new Map<string, Entry | undefined>();
            // Only where what was uncommitted in it is gone as the turn ends: a commit of some files only would have
            // left it in the folder, and it would be there still.
            const ended = has.size ? await o.getEnd([...has.keys()], move.rangeIndex) : new Map<string, Entry | undefined>();
            const lines = (x: Entry) => {
                const buf = isFileMode(x.mode) ? getBuf(x) : undefined;
                const text = buf && buf.length <= MAX_DIFF_INPUT ? textOf(normalizeLf(buf)) : undefined;
                return text === undefined ? undefined : new Set(splitLines(text));
            };
            let also: Map<string, TreeChange> | undefined;
            for (const [p, entry] of has) {
                const end = ended.get(p);
                if (!baseline.has(p)) {
                    if (sameEntry(started.get(p), entry)) continue;
                    baseline.set(p, { entry: started.get(p) });
                    startOf.set(p, started.get(p));
                }
                // Each as it would be had the turn written nothing: the commit come to may be one of its own too, and
                // would hold those lines as well.
                const would = heldBy(move.base, p, entry), comes = heldBy(move.theirs, p, entry);
                if (sameEntry(would, comes)) continue;
                if (!sameEntry(end, entry)) {
                    if (!would || !end) continue;
                    const oids = [would.oid, entry.oid, end.oid];
                    await loadBlobs(oids, o.readEnv);
                    await loadBlobs(oids, repoEnv);
                    const was = lines(would), now = lines(entry), last = lines(end);
                    if (!was || !now || !last) continue;
                    if ([...was].some((l) => !now.has(l) && last.has(l)) || [...now].some((l) => !was.has(l) && !last.has(l))) continue;
                }
                (also ??= new Map(incoming)).set(p, { path: p, old: would, now: comes });
            }
            if (also) incoming = also;
        }
        if (move.rebased) {
            // The turn's own lines in a file are on both sides, moved with their commits; those of its commits where
            // HEAD was moved onto are taken out of the side it ended on, below. Where the turn settled a step by
            // hand, a file something came in for goes by that instead: how it settled it is its work.
            const whole = await treeDiff(move.rebased.from, move.rebased.to);
            const all = new Map<string, TreeChange>();
            if (move.rebased.clean) {
                // By what the rebase did to the folder: a commit it dropped or made twice isn't in the history's account.
                // But a file the turn's own commits under HEAD changed goes by what came in for it by the history, where
                // that, merged into the file as it was, gives the file the rebase made: a commit of the turn's that had
                // made the same change already hides it in the folder's files.
                const own = move.rebased.root ? await treeDiff(move.rebased.root, move.rebased.from) : undefined;
                for (const p of new Set([...(own ? incoming.keys() : []), ...whole.keys()])) {
                    const came = incoming.get(p), did = whole.get(p), mine = own?.get(p);
                    if (came && mine) {
                        const from = did ? did.old : mine.now, to = did ? did.now : from;
                        const oids = [came.old, came.now, from].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                        await loadBlobs(oids, repoEnv);
                        const merged = tryMerge(came.old, { entry: from }, came.now, false);
                        if (merged && sameEntry(merged.entry, to)) {
                            all.set(p, came);
                            byHistory.add(p);
                            continue;
                        }
                    }
                    if (did) all.set(p, did);
                }
            } else {
                const onto = move.root ? await treeDiff(move.root, move.theirs) : undefined;
                for (const [p, d] of incoming) all.set(p, d);
                for (const [p, d] of whole) if (!onto?.has(p) && !all.has(p)) all.set(p, d);
            }
            incoming = all;
        }
        // Nothing came in. A rebase that moved commits onto the turn's own still made commits to work out.
        if (!incoming.size && !(move.settles && !move.restrict && move.base !== move.theirs)) continue;
        // Between turns both sides are captures of the folder, not commits: read where the session's objects are, and
        // the side that may be stored converted is the start state's (a commit's, after a move), not the incoming one.
        const theirEnv = move.between ? o.readEnv : repoEnv;
        const mixed = (cur: BaselineEntry) => (move.between ? !!cur.fromCommit : !cur.fromCommit);

        // For a merge commit (P1 -> M): restrict to paths that actually changed in P1 -> M.
        let restrictDiff: Map<string, TreeChange> | undefined;
        let paths: string[];
        /** Files a merge changed under another name than the change came in at, taken without the turn's own lines. */
        const landed = new Set<string>();
        if (move.restrict) {
            restrictDiff = await treeDiff(move.restrict[0], move.restrict[1]);
            paths = [...incoming.keys()].filter((p) => restrictDiff!.has(p));
            // A merge Git made by itself that put a change at another path than it came in at (a folder renamed on one
            // side, a project merged in as a subfolder): what it did to the folder there came in with it all the same.
            if (move.whole && !move.settleOnly) {
                const elsewhere = [...restrictDiff.keys()].filter((p) => !incoming.has(p));
                if (elsewhere.length) {
                    // Not what is the turn's own in it, though: its commit on the branch merged, to a file renamed
                    // here since. That file takes what came in for it under its old name, without the turn's lines.
                    const there = new Map<string, TreeChange>();
                    if (move.root) {
                        const file = (e: Entry | undefined): e is Entry => !!e && isFileMode(e.mode);
                        const from = [...incoming.keys()].filter((p) => !restrictDiff!.has(p) && file(incoming.get(p)!.old) && file(incoming.get(p)!.now));
                        const to = elsewhere.filter((q) => file(restrictDiff!.get(q)!.old) && file(restrictDiff!.get(q)!.now));
                        for (const [p, q] of await renamedTo(from, to, (x) => incoming.get(x)!.old, (x) => restrictDiff!.get(x)!.old!, [repoEnv, o.readEnv])) {
                            const inc = incoming.get(p)!, did = restrictDiff.get(q)!;
                            const theirs = heldBy(move.theirs, p, inc.now);
                            if (sameEntry(theirs, inc.now)) continue;
                            let now = did.old;
                            if (!sameEntry(theirs, inc.old)) {
                                const oids = [inc.old, did.old, theirs].flatMap((x) => (file(x) ? [x.oid] : []));
                                await loadBlobs(oids, o.readEnv);
                                await loadBlobs(oids, repoEnv);
                                const merged = tryMerge(inc.old, { entry: did.old }, theirs, false);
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
            if (!paths.length) continue;
        } else {
            paths = [...incoming.keys()];
        }

        // A file with lines of its own in the start state (the person's, uncommitted, or an earlier turn's) that is
        // taken away, and comes in under another name: Git carries such lines over to the new name (a merge follows a
        // rename, and so does `git stash pop` after a pull or a switch). The start state goes with them: the file
        // under its new name, without the lines that aren't the start state's. `oldOf`: the file as the side left has
        // it. Answers the paths it settled.
        const carryRenamed = async (oldOf: (p: string) => Entry | undefined): Promise<Set<string>> => {
            const settledHere = new Set<string>();
            const gone = paths.filter((p) => {
                const inc = incoming.get(p)!, cur = baseline.get(p)!, old = oldOf(p);
                return !!old && !inc.now && isFileMode(old.mode) && !!cur.entry && isFileMode(cur.entry.mode) && !cur.conflict && !sameEntry(cur.entry, old);
            });
            const come = gone.length ? paths.filter((p) => !oldOf(p) && !!incoming.get(p)!.now && isFileMode(incoming.get(p)!.now!.mode) && !baseline.get(p)!.entry) : [];
            const pairs = await renamedTo(gone, come, oldOf, (q) => incoming.get(q)!.now!, [theirEnv, move.between ? repoEnv : o.readEnv]);
            for (const from of gone) {
                const old = oldOf(from)!, cur = baseline.get(from)!;
                const to = pairs.get(from);
                if (!to) continue;
                const now = incoming.get(to)!.now!;
                let next: BaselineEntry | undefined;
                if (now.oid === old.oid) next = { entry: { ...cur.entry!, mode: now.mode }, buf: cur.buf, fromCommit: cur.fromCommit };
                else {
                    const oids = [old.oid, now.oid, cur.entry!.oid];
                    await loadBlobs(oids, theirEnv);
                    await loadBlobs(oids, o.readEnv);
                    await loadBlobs(oids, repoEnv);
                    next = tryMerge(old, cur, now, false) ?? tryCarry(old, cur, now, false);
                    if (next && move.between) next = { ...next, fromCommit: cur.fromCommit };
                }
                if (!next) continue;
                baseline.set(to, next);
                baseline.set(from, { entry: undefined, fromCommit: !move.between });
                conflicts.delete(from);
                settledHere.add(to);
                settledHere.add(from);
            }
            return settledHere;
        };

        // For `reset`, distinguish `--soft` / `--mixed` (working tree untouched) from `--hard` (working tree reset).
        if (move.isReset) {
            const resetKey = `${move.base}:${move.theirs}`;
            const decided = o.resetDecisions?.get(`${move.rangeIndex ?? ""}:${resetKey}`);
            if (decided !== undefined) {
                resets[resetKey] = decided;
                if (decided === "ambiguous") ambiguousReset = true;
                if (decided !== "apply") continue;
            } else {
                const ended = await o.getEnd(paths, move.rangeIndex);
                // A file a later move of the turn changed too (the branch merged again after the reset) says nothing of
                // this one: it's as that move left it.
                const later = new Set<string>();
                for (let i = o.moves.indexOf(move) + 1; i < o.moves.length && !o.moves[i]!.between && o.moves[i]!.rangeIndex === move.rangeIndex; i++) {
                    const then = o.moves[i]!;
                    for (const p of (await (then.rebased?.clean ? treeDiff(then.rebased.from, then.rebased.to) : treeDiff(then.base, then.theirs))).keys()) later.add(p);
                }
                const readable = paths.filter((p) => !later.has(p) && !o.isUnreadable?.(p, move.rangeIndex));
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
                        resets[resetKey] = "skip";
                        continue;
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
                    await Promise.all([loadBlobs(endOids, o.readEnv), loadBlobs(refOids, repoEnv)]);
                    const toText = (entry: Entry | undefined): string | undefined => {
                        if (!entry) return "";
                        if (!isFileMode(entry.mode)) return undefined;
                        const buf = getBuf(entry);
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
                        resets[resetKey] = "skip";
                        continue;
                    }
                    if (!(compared > 0 && distTarget * 2 <= distSource) && (await isAncestor(o.root, move.theirs, move.base, o.deadline, o.pin))) {
                        ambiguousReset = true;
                        resets[resetKey] = "ambiguous";
                        continue;
                    }
                }
                resets[resetKey] = "apply";
            }
        }

        // Initialize baseline entries from start snapshot for any paths not yet seen.
        const unseen = paths.filter((p) => !baseline.has(p));
        if (unseen.length) {
            const started = await o.getStart(unseen);
            for (const p of unseen) {
                baseline.set(p, { entry: started.get(p) });
                startOf.set(p, started.get(p));
            }
        }

        // A merge, a fast-forward or a rebase onto a commit that holds the turn's own commits (made on a branch it
        // left, say): each side as it would be had the turn written nothing, as a switch takes them below.
        const raw = incoming;
        if (move.rebased?.clean && move.root) {
            let without: Map<string, TreeChange> | undefined;
            for (const [p, d] of await treeDiff(move.root, move.theirs)) {
                const inc = raw.get(p);
                if (!inc || byHistory.has(p)) continue;
                const lines = heldBy(move.theirs, p, d.old);
                if (sameEntry(lines, d.now)) continue;
                const oids = [inc.now, d.now, lines].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                await loadBlobs(oids, o.readEnv);
                await loadBlobs(oids, repoEnv);
                // (Where the moved commits changed lines beside the turn's: what they did to the commit's file, done
                // to it without the turn's lines.)
                const merged = tryMerge(d.now, { entry: inc.now }, lines, false) ?? tryCarry(d.now, { entry: lines }, inc.now, startOf.has(p) && !startOf.get(p));
                if (merged) (without ??= new Map(raw)).set(p, { ...inc, now: merged.entry });
                else {
                    // Its lines and the moved commits' side by side can't be told apart in the file: then by what came
                    // in for it by the history, as the commit moved onto would hold it.
                    const came = (await treeDiff(move.base, move.theirs)).get(p);
                    if (came) (without ??= new Map(raw)).set(p, { path: p, old: came.old, now: lines });
                }
            }
            if (without) incoming = without;
        }
        if (move.between && move.gapStrip) {
            // By hand between turns likewise: the folder as it was and as it is, each without the turns' own lines that
            // the commit HEAD was on then holds.
            const sides = new Map<string, TreeChange>();
            const without = async (side: "old" | "now", held: Held) => {
                for (const [p, d] of await treeDiff(held.root, held.commit)) {
                    const inc = sides.get(p) ?? raw.get(p);
                    if (!inc) continue;
                    // Where what it holds comes down to a commit that's none of the turns', and not the one they
                    // began on: as that commit has the file.
                    const from = heldAt(held.commit, p);
                    const lines = "entry" in from ? from.entry : from.at === held.root || from.at === held.commit ? d.old : (await entriesAt(o.root, from.at, [p], o.deadline, o.pin)).get(p);
                    if (sameEntry(lines, d.now)) continue;
                    const oids = [inc[side], d.now, lines].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                    await loadBlobs(oids, o.readEnv);
                    await loadBlobs(oids, repoEnv);
                    // Where the person changed some of those lines since, they're the person's: the rest come out.
                    const made = startOf.has(p) ? !startOf.get(p) : !(await o.getStart([p])).get(p);
                    // (Where they changed lines beside the turns' or among them: what they did to the commit's file,
                    // done to it without the turns' lines.)
                    const merged = tryMerge(d.now, { entry: inc[side] }, lines, false, false, undefined, made) ?? tryCarry(d.now, { entry: lines }, inc[side], made) ?? tryMerge(d.now, { entry: inc[side] }, lines, false, true, undefined, made);
                    if (merged) sides.set(p, { ...inc, [side]: merged.entry });
                }
            };
            if (move.gapStrip.old) await without("old", move.gapStrip.old);
            // What was taken in last first: lines of two of them side by side come out in the order they went in.
            for (const held of [...move.gapStrip.now].reverse()) await without("now", held);
            if (sides.size) incoming = new Map(paths.map((p) => [p, sides.get(p) ?? raw.get(p)!]));
        }
        // A merge Git made by itself, in a file none of the turn's own commits changed on either side, likewise by what
        // it did to the folder: what was uncommitted in the file is as it was against the commit HEAD was on, and may
        // undo a line both branches have alike.
        const byFolder = new Set<string>();
        if (restrictDiff && move.whole && !move.settleOnly) {
            const from = move.settles && move.settles.root !== move.restrict![0] ? await treeDiff(move.settles.root, move.restrict![0]) : undefined;
            const under = move.baseRoot && move.baseRoot !== move.base ? await treeDiff(move.baseRoot, move.base) : undefined;
            const onto = move.root && move.root !== move.theirs ? await treeDiff(move.root, move.theirs) : undefined;
            // So is one that changed under the commit HEAD was on, but by no commit of the turn's (others' commits, put
            // onto the turn's by a rebase): that commit holds it as it would had the turn written nothing. What comes in
            // may bring the same change again, which Git merges and a second merge here wouldn't.
            const plain = (p: string) => {
                const held = heldAt(move.restrict![0], p);
                return "entry" in held && sameEntry(held.entry, from!.get(p)!.now);
            };
            for (const p of paths) if (!landed.has(p) && !under?.has(p) && !onto?.has(p) && (!from?.has(p) || plain(p))) byFolder.add(p);
            if (byFolder.size) incoming = new Map(paths.map((p) => [p, byFolder.has(p) ? restrictDiff!.get(p)! : raw.get(p)!]));
        }
        if (!move.replace && !move.between && (!move.rebased?.clean || byHistory.size) && (move.root || move.baseRoot)) {
            const here = move.baseRoot && move.baseRoot !== move.base ? await treeDiff(move.baseRoot, move.base) : undefined;
            const there = move.root && move.root !== move.theirs ? await treeDiff(move.root, move.theirs) : undefined;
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
                    const old = here?.has(p) && (there?.has(p) || !move.baseRoot || move.root) ? await heldOn(move.base, p, move.baseRoot, move.base === headWas ? baseline.get(p)!.entry : here.get(p)!.old) : d.old;
                    return [p, { path: p, old, now: there?.has(p) ? await heldOn(move.theirs, p, move.root, there.get(p)!.old) : d.now }];
                })));
            }
        }

        // Not one that brought nothing but the turn's own commits: nothing was left out for it.
        if (!move.between && !move.settleOnly && paths.length && (incoming === raw || paths.some((p) => !sameEntry(incoming.get(p)!.old, incoming.get(p)!.now)))) {
            applied.push(move.kind);
            for (const p of paths) moved.add(p);
        }
        if (move.settles && settled.has(move.settles.makes)) {
            const { makes, onto, root } = move.settles;
            const made = settled.get(makes)!;
            const under = root === onto ? new Map<string, TreeChange>() : await treeDiff(root, onto);
            // A file its commits there didn't touch is as the commit made has it. A rebase's: with what the other commits
            // it moved did to it (another branch's, under the turn's own).
            const replayed = restrictDiff ? undefined : await treeDiff(move.theirs, makes);
            const after: string[] = [];
            /** Such a file, where what came in holds the turn's own lines: as the commit made has it, without those. */
            const without = async (p: string, has: Entry | undefined): Promise<Entry | undefined | null> => {
                const inc = incoming.get(p), was = raw.get(p);
                if (!inc || !was || byFolder.has(p) || sameEntry(inc.now, was.now)) return has;
                const oids = [has, was.now, inc.now].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                await loadBlobs(oids, o.readEnv);
                await loadBlobs(oids, repoEnv);
                const merged = tryMerge(was.now, { entry: has }, inc.now, false);
                return merged ? merged.entry : null;
            };
            // A file the turn's commits there changed, which comes in under another name: Git carried their lines over
            // to it (carryRenamed). The commit made holds it under the new name: without those lines, as this.
            {
                const goneHere = paths.filter((p) => under.has(p) && !made.files.has(p) && !!incoming.get(p)!.old && isFileMode(incoming.get(p)!.old!.mode) && !incoming.get(p)!.now);
                const comeHere = goneHere.length ? paths.filter((p) => !under.has(p) && !made.files.has(p) && !incoming.get(p)!.old && !!incoming.get(p)!.now && isFileMode(incoming.get(p)!.now!.mode)) : [];
                for (const [from, to] of await renamedTo(goneHere, comeHere, (p) => incoming.get(p)!.old, (q) => incoming.get(q)!.now!, [repoEnv, o.readEnv])) {
                    const there = under.get(from)!.now, was = heldBy(onto, from, baseline.get(from)!.entry);
                    const has = restrictDiff ? restrictDiff.get(to)?.now : replayed?.has(to) ? replayed.get(to)!.now : incoming.get(to)!.now;
                    if (!there || !was || !has || sameEntry(there, was)) continue;
                    const oids = [there, was, has].flatMap((x) => (isFileMode(x.mode) ? [x.oid] : []));
                    await loadBlobs(oids, o.readEnv);
                    await loadBlobs(oids, repoEnv);
                    const merged = tryMerge(there, { entry: was }, has, false) ?? tryCarry(there, { entry: was }, has, false);
                    if (!merged) continue;
                    made.files.set(to, merged.entry);
                    made.files.set(from, undefined);
                    // And so it comes into the start state: the file under its new name without the turn's lines,
                    // as the one under its old name goes out of it without them.
                    if (!move.settleOnly) incoming = new Map(incoming).set(to, { path: to, old: incoming.get(to)!.old, now: merged.entry });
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
                const was = heldBy(onto, p, baseline.get(p)!.entry);
                // Nothing uncommitted in it: as the start state comes out of the move.
                if (!move.settleOnly && sameEntry(was, baseline.get(p)!.entry)) {
                    after.push(p);
                    continue;
                }
                // What `onto` would hold of it, with what came in: not what's uncommitted in it.
                const oids = [was, inc.old, inc.now].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                await loadBlobs(oids, o.readEnv);
                await loadBlobs(oids, repoEnv);
                let merged = tryMerge(inc.old, { entry: was }, inc.now, false);
                if (!merged && move.settleOnly) {
                    // By the person between turns, where what came in doesn't go onto it (a rebase onto a commit that
                    // has some of the same lines already): by what the move did to the commit HEAD was on, which is
                    // none of the turns' work. The stretch's steps read their own lines out of the folder with this.
                    const did = (await treeDiff(onto, makes)).get(p);
                    if (!did) merged = { entry: was };
                    else {
                        const more = [did.old, did.now].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                        await loadBlobs(more, o.readEnv);
                        await loadBlobs(more, repoEnv);
                        merged = tryMerge(did.old, { entry: was }, did.now, false);
                    }
                }
                if (merged) made.files.set(p, merged.entry);
                else after.push(p);
            }
            const done = () => {
                for (const p of after) made.files.set(p, baseline.get(p)?.entry);
            };
            // Made by the person between turns: what changed in that stretch isn't in the start state yet, and is
            // carried after this in steps. Settled once it all is.
            if (move.settleOnly) late.push(done);
            else settle = done;
        }
        if (move.settleOnly) continue;

        if (move.replace) {
            // Each side without the turn's own commits there: what those did to a file stays the turn's work. A file its
            // commits changed is taken as they'd hold it had the turn written nothing (heldBy): with what of it wasn't
            // the turn's when it was committed, which stays behind there too, and without what changed in it since.
            // One side holds the turn's own commits and the other isn't known to: it does too where it was made on top
            // of that one (elsewhere, after a push), and then both are left as they are, with those lines in each.
            const onTop = move.baseRoot && !move.root ? await isAncestor(o.root, move.base, move.theirs, o.deadline, o.pin) : move.root && !move.baseRoot ? await isAncestor(o.root, move.theirs, move.base, o.deadline, o.pin) : false;
            const here = !onTop && move.baseRoot && move.baseRoot !== move.base ? await treeDiff(move.baseRoot, move.base) : undefined;
            const held = new Map<string, Entry | undefined>();
            for (const p of here ? paths : []) if (here!.has(p)) held.set(p, await heldOn(move.base, p, move.baseRoot, baseline.get(p)?.entry));
            // Back at a commit HEAD left earlier in the turn: nothing came in since, on balance. But in a file with
            // nothing uncommitted left in it where HEAD was (a commit of the turn's took it, and it stays there): that
            // one is as the commit come back to has it.
            const back = leftAt.get(move.theirs);
            if (back) {
                // (A file whose uncommitted lines come back with it under the name it has there: carried, not taken
                // as that commit has it.)
                const renamed = await carryRenamed((p) => (held.has(p) ? held.get(p) : incoming.get(p)!.old));
                const gone = paths.filter((p) => !renamed.has(p) && sameEntry(baseline.get(p)!.entry, held.has(p) ? held.get(p) : incoming.get(p)!.old));
                const kept = [...gone, ...renamed].map((p) => [p, baseline.get(p)!] as const);
                // So is one the two commits have alike, where what was uncommitted in it as HEAD left went with a
                // commit made since and stayed on its branch: it has nothing uncommitted in it now.
                const since = [...baseline.keys()].filter((p) => !incoming.has(p) && !sameEntry(baseline.get(p)!.entry, back.baseline.has(p) ? back.baseline.get(p)!.entry : startOf.get(p)));
                const has = since.length && since.length <= 4096 ? await entriesAt(o.root, move.theirs, since, o.deadline, o.pin) : undefined;
                // (As that commit would hold it had the turn written nothing: it may be one of the session's own.)
                for (const p of has ? since : []) if (sameEntry(baseline.get(p)!.entry, heldBy(move.theirs, p, has!.get(p)))) kept.push([p, baseline.get(p)!]);
                baseline.clear();
                for (const [p, b] of back.baseline) baseline.set(p, b);
                for (const [p, b] of kept) baseline.set(p, b);
                conflicts.clear();
                for (const p of back.conflicts) conflicts.add(p);
                applied.length = back.applied;
                moved = new Set(back.moved);
                for (const [p] of kept) moved.add(p);
                if (!gone.length) continue;
                paths = gone;
                for (const p of paths) moved.add(p);
            }
            const there = !onTop && move.root && move.root !== move.theirs ? await treeDiff(move.root, move.theirs) : undefined;
            if (there?.size || held.size) {
                const raw = incoming;
                incoming = new Map(await Promise.all(paths.map(async (p): Promise<[string, TreeChange]> => [p, { path: p, old: held.has(p) ? held.get(p) : raw.get(p)!.old, now: there?.has(p) ? await heldOn(move.theirs, p, move.root, there.get(p)!.old) : raw.get(p)!.now }])));
            }
        }

        // Check EOL / filter conversion once per batch for paths where raw start.tree bytes differ from commit base.
        const rawDiffers = paths.filter((p) => {
            const cur = baseline.get(p)!;
            const inc = incoming.get(p)!;
            return mixed(cur) && cur.entry && inc.old && cur.entry.mode === inc.old.mode && cur.entry.oid !== inc.old.oid;
        });
        let asIs: Set<string> | undefined;
        let filtered: Set<string> | undefined;
        if (rawDiffers.length) {
            asIs = await o.storedAsIs(rawDiffers, o.deadline);
            const converted = rawDiffers.filter((p) => !asIs!.has(p));
            if (converted.length) {
                filtered = await nonByteComparable(o.root, converted, o.deadline, o.pin);
                const eolPaths = converted.filter((p) => !filtered!.has(p));
                if (eolPaths.length) {
                    const oursOids = eolPaths.map((p) => baseline.get(p)!.entry!.oid);
                    const baseOids = eolPaths.map((p) => incoming.get(p)!.old!.oid);
                    await Promise.all([loadBlobs(oursOids, o.readEnv), loadBlobs(baseOids, theirEnv)]);
                    if (move.between) await loadBlobs(oursOids, repoEnv);
                }
            }
        }

        const renamed = await carryRenamed((p) => incoming.get(p)!.old);
        if (renamed.size) {
            paths = paths.filter((p) => !renamed.has(p));
            for (const p of renamed) moved.add(p);
        }

        // First pass: fast paths (0 blob reads for untouched files) and collect files needing a 3-way merge.
        const needMerge: string[] = [];
        for (const p of paths) {
            const cur = baseline.get(p)!;
            const inc = incoming.get(p)!;
            const ours = cur.entry;
            const base = inc.old;
            const theirs = inc.now;

            if (sameEntry(base, theirs)) continue;
            if (sameEntry(ours, base) || (move.replace && cur.conflict)) {
                baseline.set(p, { entry: theirs, fromCommit: !move.between });
                if (move.replace) conflicts.delete(p);
                continue;
            }
            if (sameEntry(ours, theirs)) {
                baseline.set(p, { entry: ours, buf: cur.buf, fromCommit: move.between ? cur.fromCommit : true });
                continue;
            }
            // Raw working-tree entry differing from commit base only by EOL or filter conversion: treat as matching base.
            if (mixed(cur) && ours && base && ours.mode === base.mode && asIs && !asIs.has(p)) {
                if (filtered?.has(p)) {
                    baseline.set(p, { entry: theirs, fromCommit: !move.between });
                    continue;
                }
                const oursBuf = getBuf(ours, cur.buf);
                const baseBuf = getBuf(base);
                if (oursBuf && baseBuf && normalizeLf(oursBuf).equals(normalizeLf(baseBuf))) {
                    baseline.set(p, { entry: theirs, fromCommit: !move.between });
                    continue;
                }
            }
            needMerge.push(p);
        }

        if (!needMerge.length) continue;

        // Load all blobs needed for three-way merges in two batched calls (one for session+repo, one for repo).
        const sessionOids: string[] = [];
        const commitOids: string[] = [];
        for (const p of needMerge) {
            const cur = baseline.get(p)!;
            const inc = incoming.get(p)!;
            if (cur.entry && !cur.buf && isFileMode(cur.entry.mode)) sessionOids.push(cur.entry.oid);
            if (inc.old && isFileMode(inc.old.mode)) commitOids.push(inc.old.oid);
            if (inc.now && isFileMode(inc.now.mode)) commitOids.push(inc.now.oid);
            const r = restrictDiff?.get(p);
            if (r?.old && isFileMode(r.old.mode)) commitOids.push(r.old.oid);
            if (r?.now && isFileMode(r.now.mode)) commitOids.push(r.now.oid);
        }
        await Promise.all([loadBlobs(sessionOids, o.readEnv), loadBlobs(commitOids, theirEnv)]);
        if (move.between) await loadBlobs(sessionOids, repoEnv);
        // A side taken without the turn's own lines may be the file as the folder had it, not as a commit does.
        if (incoming !== raw) await loadBlobs(commitOids, move.between ? repoEnv : o.readEnv);

        for (const p of needMerge) {
            const cur = baseline.get(p)!;
            const inc = incoming.get(p)!;
            const eolNorm = mixed(cur) && !!asIs && !asIs.has(p) && !filtered?.has(p);
            const made = startOf.has(p) && !startOf.get(p);
            let next = tryMerge(inc.old, cur, inc.now, eolNorm, false, undefined, made);
            // Concluded by hand: what came in beside the lines both changed is set aside; how the turn settled those
            // lines is its work, shown against what was there.
            // Lines that came in beside them and couldn't be placed are counted with the turn's: said (conflicts).
            let lost = false;
            if (!next && move.between && !eolNorm) next = tryCarry(inc.old, cur, inc.now, made);
            if (!next && (move.byHand || move.between)) next = tryMerge(inc.old, cur, inc.now, eolNorm, true, () => (lost = true), made);
            if (next && lost && move.byHand) conflicts.add(p);
            // Not where what came in holds the turn's own lines: the merge's commit has them too.
            if (!next && restrictDiff && sameEntry(raw.get(p)?.now, inc.now) && sameEntry(raw.get(p)?.old, inc.old)) {
                const r = restrictDiff.get(p);
                if (r) next = tryMerge(r.old, cur, r.now, eolNorm);
            }
            if (move.between) {
                // Merged as the folder has it, not as a commit does. A file deleted or put back between turns starts
                // again from there; one that can't be merged (not text) stays the session's, whole.
                if (next && !eolNorm) next = { ...next, fromCommit: cur.fromCommit };
                else if (!next && (!inc.old || !inc.now)) next = { entry: inc.now };
                if (next) baseline.set(p, next);
            } else if (next || move.replace) {
                // A switch or hard reset over what can't be merged onto it: the file as it has it.
                baseline.set(p, next ?? { entry: inc.now, fromCommit: true });
                if (move.replace) conflicts.delete(p);
            } else {
                baseline.set(p, { ...cur, conflict: true });
                conflicts.add(p);
            }
        }
    }

    // For filtered/encoded files that can't be byte-compared on disk, record the latest blob from the turn's own commits.
    let ownCommitBlobs: Map<string, Entry> | undefined;
    if (applied.length && o.ownCommits?.length) {
        ownCommitBlobs = new Map<string, Entry>();
        for (const [a, b] of o.ownCommits.slice(0, MAX_TRANSITIONS)) {
            const changed = await treeDiff(a, b);
            for (const [p, c] of changed) if (c.now) ownCommitBlobs.set(p, c.now);
        }
    }

    // Moves that cancel out (away and back) left nothing out: nothing is said.
    if (applied.length && !conflicts.size && [...moved].every((p) => sameEntry(baseline.get(p)?.entry, startOf.get(p)))) applied.length = 0;

    return { baseline, syntheticBlobs, applied, conflicts: [...conflicts].sort(), ...(ambiguousReset ? { ambiguousReset: true } : {}), ...(unread ? { unread: true } : {}), ...(Object.keys(resets).length ? { resets } : {}), ownCommitBlobs };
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
