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
import { diffLines } from "../util/diff";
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
/** At most this many external transitions processed for a single turn/session span. */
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
    /** With `replace`: the commit the turn's own commits in `theirs` were made on top of (unset when it holds none). */
    root?: string;
    /** With `replace`: the commit the turn's own commits in `base` were made on top of (unset when it holds none). */
    baseRoot?: string;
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
     * With `between`: commits the person made in that stretch, and the files among `between`'s that changed only after
     * them (`paths`), or before and after (`part`: each as the last of the commits has it). Such a commit holds the
     * first as they were before the stretch, and the second with only what the commit has of the change; not as after
     * the stretch, which is what it holds of the others (`owns` on the next move).
     */
    heldBefore?: { commits: readonly string[]; paths: readonly string[]; part?: readonly (readonly [string, Entry | undefined])[] };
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
    o: { start?: ReflogMark; end?: ReflogMark; spans?: readonly (readonly [number, number])[]; ranges?: readonly ReflogRange[] },
): Promise<ReflogEntry[]> {
    const log = await readRegular(join(gitDir, "logs", "HEAD"), REFLOG_MAX).catch(() => undefined);
    if (!log?.buf) return [];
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

async function mergeBase(cwd: string, a: string, b: string, deadline: number, pin?: { gitDir: string; real: string }): Promise<string | undefined> {
    const r = await runGit(cwd, ["merge-base", a, b], deadline, pin).catch(() => undefined);
    if (!r || r.code || r.cut) return undefined;
    const oid = r.out.toString("utf-8").trim();
    return oid || undefined;
}

async function parentsOf(cwd: string, oid: string, deadline: number, pin?: { gitDir: string; real: string }): Promise<string[]> {
    const r = await runGit(cwd, ["rev-list", "--parents", "-n", "1", oid], deadline, pin).catch(() => undefined);
    if (!r || r.code || r.cut) return [];
    return r.out.toString("utf-8").trim().split(/\s+/).slice(1);
}

async function isAncestor(cwd: string, ancestor: string, descendant: string, deadline: number, pin?: { gitDir: string; real: string }): Promise<boolean> {
    const r = await runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], deadline, pin).catch(() => undefined);
    return !!r && r.code === 0;
}

/**
 * Classifies a chronological sequence of HEAD reflog entries into external `BroughtMove` transitions
 * (and records any commits made by the turn itself).
 */
/** The commits among `entries`: what was made where HEAD was, not brought in. */
export const commitsIn = (entries: readonly ReflogEntry[]) => entries.filter((e) => OWN_COMMIT.test(e.msg) && !isZero(e.from) && e.from !== e.to);
/** A merge that made a commit: not a fast-forward, nor a step of a rebase. */
const mergeMade = (e: ReflogEntry) => /^(?:merge|pull)\b|^commit \(merge\):/.test(e.msg) && !/: Fast-forward$/.test(e.msg) && !REBASE_START.test(e.msg) && !REBASE_STEP.test(e.msg);
/** What the person made between two turns, among `entries`: commits, and merges that made one. Each marked as after the turn `gap`. */
export const madeIn = (entries: readonly ReflogEntry[], gap: (e: ReflogEntry) => number): ReflogEntry[] =>
    entries.filter((e) => !isZero(e.from) && e.from !== e.to && (OWN_COMMIT.test(e.msg) || mergeMade(e))).map((e) => ({ from: e.from, to: e.to, time: e.time, msg: e.msg, gap: gap(e) }));

/**
 * Entries with `gap` are what the person made between the turns (madeIn), in their place among the turns'. A commit of
 * theirs holds what the folder had then, the turns' own lines with it, and so does a merge made on one: where a switch
 * or a reset takes a side "without the turns' own commits" (`root`, `baseRoot`), it's without these too. Nothing else
 * of theirs is a move here: what it did to the folder is among what changed between the turns.
 */
export async function classifyReflogMoves(
    cwd: string,
    entries: readonly ReflogEntry[],
    deadline: number,
    pin?: { gitDir: string; real: string },
): Promise<{ moves: BroughtMove[]; ownCommits: [string, string][]; owns: OwnCommit[] }> {
    const moves: BroughtMove[] = [];
    const ownCommits: [string, string][] = [];
    const owns: OwnCommit[] = [];
    /** Its own commits since the last move: the next one's (BroughtMove.owns). */
    let since: string[] = [];
    if (!entries.length) return { moves, ownCommits, owns };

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
    const add = (e: ReflogEntry, move: BroughtMove, from = e.from) => {
        moves.push({ ...move, ...(left !== e ? { leaves: from } : {}), ...(e.rangeIndex !== undefined ? { rangeIndex: e.rangeIndex } : {}), ...(since.length ? { owns: since } : {}) });
        since = [];
        left = e;
    };
    const roots = (e: ReflogEntry) => ({ ...(rootOf(e.to) !== e.to ? { root: rootOf(e.to) } : {}), ...(rootOf(e.from) !== e.from ? { baseRoot: rootOf(e.from) } : {}) });

    for (let i = 0; i < entries.length && moves.length < MAX_TRANSITIONS; i++) {
        const e = entries[i]!;
        if (e.gap !== undefined) {
            if (OWN_COMMIT.test(e.msg)) handOn.set(e.to, e.from);
            else if (rootOf(e.from) !== e.from) {
                const parents = await parentsOf(cwd, e.to, deadline, pin);
                if (parents.length < 2 || parents[0] !== e.from) continue;
                for (let p = 1; p < parents.length && moves.length < MAX_TRANSITIONS; p++) {
                    const mb = await mergeBase(cwd, e.from, parents[p]!, deadline, pin);
                    if (mb && mb !== parents[p]) add(e, { kind: "merge", base: mb, theirs: parents[p]!, restrict: [e.from, e.to], settles: { makes: e.to, onto: e.from, root: rootOf(e.from) }, settleOnly: true, gap: e.gap });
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
            const kind: MoveKind = /^pull\b/.test(e.msg) ? "pull" : "rebase";
            let aborted = false;
            let j = i + 1;
            while (j < entries.length && REBASE_STEP.test(entries[j]!.msg)) {
                if (REBASE_ABORT.test(entries[j]!.msg)) {
                    aborted = true;
                    break;
                }
                if (REBASE_FINISH.test(entries[j]!.msg)) break;
                j++;
            }
            const endIdx = j < entries.length && REBASE_STEP.test(entries[j]!.msg) ? j : j - 1;
            const finalTo = entries[endIdx]!.to;
            i = endIdx;
            if (!aborted) {
                const mb = await mergeBase(cwd, rStart, rOnto, deadline, pin);
                // HEAD held commits of the turn's own (or the person's, with its lines): moved, the new ones hold them
                // too, with what they were moved onto.
                const held = !!mb && rootOf(rStart) !== rStart && finalTo !== rStart && finalTo !== rOnto;
                const settles = held ? { settles: { makes: finalTo, onto: rStart, root: rootOf(rStart) } } : {};
                if (mb && mb !== rOnto) add(e, { kind, base: mb, theirs: rOnto, ...settles }, rStart);
                // Onto what they were on already (its history made a line of): nothing comes in, they're only rewritten.
                else if (held) add(e, { kind, base: rOnto, theirs: rOnto, ...settles }, rStart);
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
            add(e, { kind, base: e.from, theirs: e.to });
        } else {
            const parents = await parentsOf(cwd, e.to, deadline, pin);
            if (parents.length >= 2 && parents[0] === e.from) {
                for (let p = 1; p < parents.length && moves.length < MAX_TRANSITIONS; p++) {
                    const pk = parents[p]!;
                    const mb = await mergeBase(cwd, e.from, pk, deadline, pin);
                    if (mb && mb !== pk) add(e, { kind, base: mb, theirs: pk, restrict: [e.from, e.to], ...(HAND_MERGE.test(e.msg) ? { byHand: true as const } : {}), ...(rootOf(e.from) !== e.from ? { settles: { makes: e.to, onto: e.from, root: rootOf(e.from) } } : {}) });
                }
                if (rootOf(e.from) !== e.from) mergedOn.set(e.to, e.from);
            } else {
                add(e, { kind, base: e.from, theirs: e.to });
            }
        }
        visited.add(e.to);
    }

    return { moves, ownCommits, owns };
}

/**
 * Raw tree diff between two commits (`git diff-tree -r -z --no-renames --raw a b`), returning old and new Entry per path.
 * Never runs repository filters or hooks.
 */
export async function diffTreeEntries(
    cwd: string,
    a: string,
    b: string,
    deadline: number,
    pin?: { gitDir: string; real: string },
): Promise<Map<string, TreeChange>> {
    const out = new Map<string, TreeChange>();
    if (a === b) return out;
    const r = await runGit(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--raw", "--no-abbrev", a, b], deadline, pin).catch(() => undefined);
    if (!r || r.code || r.cut) return out;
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
    const editsA = extractEdits(diffLines(base, ours));
    const editsB = extractEdits(diffLines(base, theirs));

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
    /** BroughtMove.heldBefore, per commit. */
    const heldEarlier = new Map<string, Map<string, Entry | undefined>>();
    /** BroughtMove.settles, per commit made: the files worked out, the rest as `onto` would hold them. */
    const settled = new Map<string, { onto: string; files: Map<string, Entry | undefined> }>();
    /** Files a move settles as the start state comes out of it: set once it has. */
    let settle: (() => void) | undefined;
    const heldBy = (commit: string, p: string, otherwise: Entry | undefined): Entry | undefined => {
        const earlier = heldEarlier.get(commit);
        if (earlier?.has(p)) return earlier.get(p);
        const made = settled.get(commit);
        if (made) return made.files.has(p) ? made.files.get(p) : heldBy(made.onto, p, otherwise);
        const then = madeAt.get(commit);
        return then ? (then.has(p) ? then.get(p)!.entry : startOf.get(p)) : otherwise;
    };

    const loadBlobs = async (oids: readonly string[], env: Record<string, string>): Promise<void> => {
        const missing = [...new Set(oids.filter((id) => !blobCache.has(id) && !syntheticBlobs.has(id) && !o.extraBlobs?.has(id)))];
        if (!missing.length) return;
        const found = await blobs(o.root, missing, o.deadline, env).catch(() => new Map<string, Buffer>());
        for (const [id, buf] of found) blobCache.set(id, buf);
    };
    const getBuf = (entry: Entry | undefined, buf?: Buffer): Buffer | undefined => buf ?? (entry ? (syntheticBlobs.get(entry.oid) ?? o.extraBlobs?.get(entry.oid) ?? blobCache.get(entry.oid)) : undefined);
    const repoEnv: Record<string, string> = { GIT_NO_REPLACE_OBJECTS: "1", ...(o.pin ? { GIT_DIR: o.pin.gitDir, GIT_WORK_TREE: o.pin.real } : {}) };

    const isFileMode = (m?: string) => m === "100644" || m === "100755";

    const tryMerge = (base: Entry | undefined, cur: BaselineEntry, theirs: Entry | undefined, eolNorm: boolean, keepOurs = false, onLost?: () => void): BaselineEntry | undefined => {
        if (sameEntry(base, theirs)) return cur;
        if (sameEntry(cur.entry, base)) return { entry: theirs, fromCommit: true };
        if (sameEntry(cur.entry, theirs)) return { entry: cur.entry, buf: cur.buf, fromCommit: true };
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

    for (const move of o.moves) {
        if (Date.now() >= o.deadline) break;
        settle?.();
        settle = undefined;
        if (move.settles && !settled.has(move.settles.makes)) settled.set(move.settles.makes, { onto: move.settles.onto, files: new Map() });
        if (move.owns) {
            const now = new Map(baseline);
            for (const commit of move.owns) madeAt.set(commit, now);
        }
        if (move.between || move.rangeIndex !== turnOf) leftAt.clear();
        turnOf = move.rangeIndex;
        if (move.leaves) leftAt.set(move.leaves, { baseline: new Map(baseline), conflicts: new Set(conflicts), applied: applied.length, moved: new Set(moved) });
        let incoming: ReadonlyMap<string, TreeChange> = move.between ?? (await diffTreeEntries(o.root, move.base, move.theirs, o.deadline, o.pin));
        if (!incoming.size) continue;
        // Between turns both sides are captures of the folder, not commits: read where the session's objects are, and
        // the side that may be stored converted is the start state's (a commit's, after a move), not the incoming one.
        const theirEnv = move.between ? o.readEnv : repoEnv;
        const mixed = (cur: BaselineEntry) => (move.between ? !!cur.fromCommit : !cur.fromCommit);

        // For a merge commit (P1 -> M): restrict to paths that actually changed in P1 -> M.
        let restrictDiff: Map<string, TreeChange> | undefined;
        let paths: string[];
        if (move.restrict) {
            restrictDiff = await diffTreeEntries(o.root, move.restrict[0], move.restrict[1], o.deadline, o.pin);
            paths = [...incoming.keys()].filter((p) => restrictDiff!.has(p));
            if (!paths.length) continue;
        } else {
            paths = [...incoming.keys()];
        }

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
                    for (const p of (await diffTreeEntries(o.root, o.moves[i]!.base, o.moves[i]!.theirs, o.deadline, o.pin)).keys()) later.add(p);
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

        if (!move.between && !move.settleOnly) {
            applied.push(move.kind);
            for (const p of paths) moved.add(p);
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
        if (move.heldBefore) {
            const was = new Map(move.heldBefore.paths.filter((p) => baseline.has(p)).map((p) => [p, baseline.get(p)!.entry]));
            for (const [p, theirs] of move.heldBefore.part ?? []) {
                const cur = baseline.get(p), inc = incoming.get(p);
                if (!cur || !inc) continue;
                const oids = [cur.entry, inc.old, theirs].flatMap((x) => (x && isFileMode(x.mode) ? [x.oid] : []));
                await loadBlobs(oids, o.readEnv);
                await loadBlobs(oids, repoEnv);
                // Not merged: as after the stretch (the next move's `owns`).
                const merged = tryMerge(inc.old, cur, theirs, false);
                if (merged) was.set(p, merged.entry);
            }
            for (const commit of move.heldBefore.commits) heldEarlier.set(commit, was);
        }
        if (move.settles) {
            const { makes, onto, root } = move.settles;
            const made = settled.get(makes)!;
            const under = await diffTreeEntries(o.root, root, onto, o.deadline, o.pin);
            // A file its commits there didn't touch is as the commit made has it. A rebase's: with what the other commits
            // it moved did to it (another branch's, under the turn's own).
            const replayed = restrictDiff ? undefined : await diffTreeEntries(o.root, move.theirs, makes, o.deadline, o.pin);
            for (const [p, d] of replayed ?? []) if (!under.has(p) && !made.files.has(p)) made.files.set(p, d.now);
            const after: string[] = [];
            for (const p of paths) {
                // Each file once: a merge of several branches is taken by the first that changed it.
                if (made.files.has(p)) continue;
                const inc = incoming.get(p)!;
                if (!under.has(p)) {
                    made.files.set(p, restrictDiff ? restrictDiff.get(p)!.now : inc.now);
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
                const merged = tryMerge(inc.old, { entry: was }, inc.now, false);
                if (merged) made.files.set(p, merged.entry);
                else after.push(p);
            }
            settle = () => {
                for (const p of after) made.files.set(p, baseline.get(p)?.entry);
            };
        }
        if (move.settleOnly) continue;

        if (move.replace) {
            // Each side without the turn's own commits there: what those did to a file stays the turn's work. A file its
            // commits changed is taken as they'd hold it had the turn written nothing (heldBy): with what of it wasn't
            // the turn's when it was committed, which stays behind there too, and without what changed in it since.
            const here = move.baseRoot && move.baseRoot !== move.base ? await diffTreeEntries(o.root, move.baseRoot, move.base, o.deadline, o.pin) : undefined;
            const held = new Map<string, Entry | undefined>();
            for (const p of here ? paths : []) if (here!.has(p)) held.set(p, heldBy(move.base, p, baseline.get(p)?.entry));
            // Back at a commit HEAD left earlier in the turn: nothing came in since, on balance. But in a file with
            // nothing uncommitted left in it where HEAD was (a commit of the turn's took it, and it stays there): that
            // one is as the commit come back to has it.
            const back = leftAt.get(move.theirs);
            if (back) {
                const gone = paths.filter((p) => sameEntry(baseline.get(p)!.entry, held.has(p) ? held.get(p) : incoming.get(p)!.old));
                const kept = gone.map((p) => [p, baseline.get(p)!] as const);
                baseline.clear();
                for (const [p, b] of back.baseline) baseline.set(p, b);
                for (const [p, b] of kept) baseline.set(p, b);
                conflicts.clear();
                for (const p of back.conflicts) conflicts.add(p);
                applied.length = back.applied;
                moved = new Set(back.moved);
                if (!gone.length) continue;
                paths = gone;
                for (const p of paths) moved.add(p);
            }
            const there = move.root && move.root !== move.theirs ? await diffTreeEntries(o.root, move.root, move.theirs, o.deadline, o.pin) : undefined;
            if (there?.size || held.size) {
                const raw = incoming;
                incoming = new Map(paths.map((p) => [p, { path: p, old: held.has(p) ? held.get(p) : raw.get(p)!.old, now: there?.has(p) ? heldBy(move.theirs, p, there.get(p)!.old) : raw.get(p)!.now }]));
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

        for (const p of needMerge) {
            const cur = baseline.get(p)!;
            const inc = incoming.get(p)!;
            const eolNorm = mixed(cur) && !!asIs && !asIs.has(p) && !filtered?.has(p);
            let next = tryMerge(inc.old, cur, inc.now, eolNorm);
            // Concluded by hand: what came in beside the lines both changed is set aside; how the turn settled those
            // lines is its work, shown against what was there.
            // Lines that came in beside them and couldn't be placed are counted with the turn's: said (conflicts).
            let lost = false;
            if (!next && (move.byHand || move.between)) next = tryMerge(inc.old, cur, inc.now, eolNorm, true, () => (lost = true));
            if (next && lost && move.byHand) conflicts.add(p);
            if (!next && restrictDiff) {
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
            const changed = await diffTreeEntries(o.root, a, b, o.deadline, o.pin);
            for (const [p, c] of changed) if (c.now) ownCommitBlobs.set(p, c.now);
        }
    }

    // Moves that cancel out (away and back) left nothing out: nothing is said.
    if (applied.length && !conflicts.size && [...moved].every((p) => sameEntry(baseline.get(p)?.entry, startOf.get(p)))) applied.length = 0;

    return { baseline, syntheticBlobs, applied, conflicts: [...conflicts].sort(), ...(ambiguousReset ? { ambiguousReset: true } : {}), ...(Object.keys(resets).length ? { resets } : {}), ownCommitBlobs };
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
