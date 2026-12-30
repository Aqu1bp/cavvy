// Raw working-tree snapshots, independent of edit tools and backend history.
// Version 2 journal (reads version 1 too): one complete turn record per line, later records replace
// earlier ones with the same checkpoint id. A turn's objects belong to this session: what was read from the
// repository's (as an alternate) is copied in when the turn ends. The only repository writes are the folder watch's
// short-lived sync markers in .git, and setting a linked worktree's .git file to the mode it has (stat-worker.ts); no filters, hooks, or network access are used.
// Git's loose object format is zlib(header + bytes); hashing/compressing in
// process avoids a subprocess per file and preserves the bytes on disk.

import { appendFileSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "fs";
import { chmod, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, writeFile } from "fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "path";
import { deflateSync, inflateSync } from "zlib";
import { randomBytes } from "crypto";
import { FileHistory, MAX_SNAPSHOT_BYTES, canonical } from "./checkpoints";
import type { Session } from "./session";
import { blobId, blobs, git, gitChanges, gitEnvironment, readRegular, readRegularSync, render, statusGuard, WorkTree, type Change, type Entry } from "../server/git-changes";
import { gitArgv } from "../util/git";
import { coalesce, type Slot } from "../server/coalesce";
import { MAX_DIFF_INPUT, textOf } from "../server/diffs";
import type { GitChangesInfo, GitFileDiff, GitScope, OthersIn, TurnOther, TurnPlace } from "../server/protocol";
import { changedSince, eachLimited, madeAt, folderReflogMark, holderOf, MAX_PLACES, isConflictNote, NOTE_UNFINISHED_MERGE, NOTE_UNFINISHED_REBASE, NOTE_UNREAD, noteConflict, placeBaselines, rebaseUnderWay, reflogMark, type PriorFiles, type ReflogMark, insideRoot, movedSince, nearby, reachedPlaces, sessionInPlace, summarize, THERE, token, transportedPlaceDiff, turnInPlace, UNKNOWN, WorktreeChecks, WorktreeList, type Checked, type Worktree } from "./turn-places";
import { classifyReflogMoves, diffTreeEntries, entriesAt, isAncestor, rebaseBegun, rebaseLeftOpen, nonByteComparable, normalizeLf, readReflogEntries, sameEntry, setAsideLine, transportBaseline, type BaselineEntry, type Merging, type MoveKind, type ReflogEntry, type Stopped, type ResetDecision } from "./turn-baseline";
import { redact } from "../util/redact";
import { cleanBlob, cleanBlobMs, modeOf, msTimesExact, parseIndex, type GitIndex } from "./git-index";
import { Pace } from "../util/pace";
import { KIND, scanIndexFiles, scanIndexPaths, statFiles } from "./stat-files";
import type { Differs, IndexScan } from "./index-scan";
import { acquireWatch, releaseWatch, type FolderWatch } from "./folder-watch";
import { editTree, ObjectReader, parseTree, type TreeEdit } from "./tree-edit";
import { pairRenames } from "./renames";

/** Paths a turn reached that are kept (TurnSnapshots.reach): past this many, the rest go unseen. */
const MAX_REACHED = 20_000;
/** A turn's edited files not in its list, looked up in its trees (readAll): past this many, whether it read them isn't said. */
const EDITS_LOOKED_UP = 200;
/** Files looked up at once: about as cheap as it gets, and not so many that one wait holds up the deadline. */
const STAT_BATCH = 64;
/** Files read at once for a capture: much faster than one by one, and little to hold in memory. */
const READ_AT_ONCE = 8;
/**
 * A capture with this many new objects, or this many bytes of them, writes one pack rather than a file for each. Creating a
 * small file costs more than reading and compressing one, and on disk it takes a whole block.
 */
const PACK_FROM_OBJECTS = 256;
const PACK_FROM_BYTES = 8 * 1024 * 1024;
/** A pack is finished at this size, and another begun. */
const PACK_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A submodule's folder with nothing in it (never fetched here): there are no contents to leave out, so it isn't said to
 * be. Git makes and removes such a folder as a merge or a branch switch brings the submodule in or takes it away, and
 * that would otherwise count as a file the turn changed.
 */
function hollow(dir: string): boolean {
    try {
        return readdirSync(dir).length === 0;
    } catch {
        return false;
    }
}

export interface TurnCapture {
    tree?: string;
    root?: string;
    incomplete: boolean;
    notes: string[];
    skipped: Record<string, string>;
    /** Metadata only: unchanged omissions are not falsely counted as changed files. */
    skippedStamps?: Record<string, string>;
    durationMs: number;
    /** The repository's other worktrees inside its folder, each with its token (turn-places.ts), UNKNOWN, or THERE. */
    places?: Record<string, string>;
    /** At a turn's start: where each of those worktrees' HEAD reflog ended (turn-places.ts reflogMark). */
    reflogs?: Record<string, ReflogMark>;
    /** Where this folder's own HEAD reflog ended at this capture (turn-places.ts folderReflogMark). */
    reflog?: ReflogMark;
    /** When it was taken, on the file system's clock (nanoseconds): what changed after it is newer (changedSince). */
    since?: string;
    /** Not saved: at a turn's end, the worktrees it worked in, summed up then, until finish() records them. */
    worked?: TurnPlace[];
    /** Not saved: at a turn's end, who else in this app worked in the session's folder while it ran, until finish() records them. */
    alsoHere?: TurnOther[];
    /** Not saved: with alsoHere, the files (repository-relative) its edits wrote there, when that's all it wrote there. */
    ownEdits?: string[];
    /** Not saved: the files (repository-relative) other sessions' edits wrote in the folder while it ran, until finish() records them. */
    notOurs?: string[];
    /** Not saved: at a turn's end, the files (repository-relative) its edits wrote in the folder, until recordEnd() checks them (editsSeen). */
    edited?: string[];
}

/** Why a submodule's or nested repository's folder is left out: what's in it is never looked at. */
const NESTED = "Submodule or nested repository contents are not captured.";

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

/** A path both captures left out, and it's as it was. */
function stood(start: TurnCapture, end: TurnCapture, path: string): boolean {
    const was = own(start.skippedStamps, path);
    return Object.hasOwn(start.skipped, path) && Object.hasOwn(end.skipped, path) && Boolean(was) && was === own(end.skippedStamps, path);
}

/** What an unfinished merge or rebase leaves to say of a turn: its captures were taken all the same. */
const STOP_NOTES: string[] = [NOTE_UNFINISHED_MERGE, NOTE_UNFINISHED_REBASE];

/** The capture itself fell short (out of time, an error), whatever files it left out. */
const fellShort = (c: TurnCapture) => c.incomplete && (!c.tree || !Object.keys(c.skipped).length || c.notes.some((n) => !STOP_NOTES.includes(n) && !isConflictNote(n)));

/** Whether a turn's answer may lack something it did. */
const partial = (turn: Pick<SnapshotTurn, "start" | "end">) => fellShort(turn.start) || !turn.end || fellShort(turn.end) || leftOut(turn).some((o) => o.gap);

export interface SnapshotTurn {
    version: 2;
    id: number;
    prompt: string;
    startedAt: number;
    endedAt?: number;
    start: TurnCapture;
    end?: TurnCapture;
    /** Repository-relative paths, including omitted files. Version 1 stored absolute paths. */
    changed?: string[];
    /** The other worktrees it worked in (changed, or appeared, during it), as they were when it ended. */
    places?: TurnPlace[];
    /** Who else in this app worked in its folder while it ran (TurnSnapshots.others): some of its files may be theirs. */
    others?: TurnOther[];
    /** Files (repository-relative) other sessions' edits wrote in its folder while it ran: theirs, not listed as its own. */
    notOurs?: string[];
    /** The conversation was rewound to before it: no longer one of the session's turns, though what it recorded is kept. */
    rewound?: true;
    /**
     * Where its folder's HEAD moved while it ran, as the reflog had it when the turn ended: its answer then doesn't
     * change once the reflog is expired (git does that to entries a few months old) or deleted.
     */
    moved?: ReflogEntry[];
    /**
     * A merge under way in its folder as it ended, which moved no branch (stopped on a conflict, `--no-commit`).
     * `began`: during the turn; else it was the turn before's, still under way as this one began (`mergeAtStart`).
     */
    merging?: Merging & { began?: true; /** The turn that began it. */ since?: number };
    /** The turn before's unfinished merge, still under way as this one began. */
    mergeAtStart?: Merging & { since?: number };
    /** A rebase stopped on a conflict as it ended, which went on during it: the commit it was replaying, the files Git couldn't merge. */
    rebasing?: Stopped;
    /** A rebase an earlier turn left stopped, still under way as this one began: that turn, and the files unmerged at its stops so far. */
    rebaseAtStart?: Stops;
    /**
     * It ended without the merge or rebase an earlier turn had left stopped (concluded, or given up): the turn that
     * began it, and the files Git couldn't merge in between. Those get one answer over all those turns (TurnOwn.over).
     */
    concludes?: Stops;
    /**
     * Files Git couldn't merge in its folder as it ended (a merge or rebase stopped there, or given up with them
     * unsettled), and the commit HEAD was on. The folder has Git's block in each, which is no turn's work: the turn is
     * told with each as that commit has it, and so is the next one, which begins there (`stuckAtStart`).
     */
    stuck?: Stuck;
    /** The turn before's (`turn`), as this one began. */
    stuckAtStart?: Stuck & { turn: number };
    /**
     * Its start is where the turn before ended, not the folder as its prompt found it (open): this is that folder,
     * which a rewind to before the prompt puts back (restorePoint).
     */
    prompted?: { tree: string; skipped: Record<string, string>; skippedStamps?: Record<string, string>; /** The files that differ between it and the turn's end: what a rewind's list counts for the prompt. */ changed?: string[] };
    /** The folder's files were put back after it ended (a rewind's restore, its Undo): the next turn begins from the folder as it is. */
    putBackAfter?: true;
    /** What it changed on its own, kept once worked out (TurnOwn): its card, its Turn N, and its part of the session's view. */
    own?: TurnOwn;
    /**
     * Every file its edits wrote in the folder is one its snapshot reads (GitChangesInfo.editsSeen): what they did is
     * in its answer, and an answer with no files means they left nothing changed (an edit and its undo).
     */
    editsSeen?: true;
}

/** A file's version as a kept answer names it: [mode, blob]. */
type Kept = [string, string];
/**
 * One file as a turn changed it: before (none: the turn made it) and after (none: it deleted it). `note`: not captured,
 * and why. `r`: the file as the folder had it when the turn ended, where `n` isn't that (a file Git converts on the
 * way in is shown as its commits have it): what the folder is compared with since.
 */
export interface OwnFile { o?: Kept; n?: Kept; r?: Kept; note?: string }
/**
 * A turn's own answer. Worked out as the turn ends (or, for a turn recorded before answers were kept, when it's first
 * shown), then kept with the turn and never worked out again: every version it names is in the session's own objects,
 * a start version that never was on disk too (the folder as it would be had the turn written nothing). The session's
 * view is these, combined (TurnSnapshots.fold): it reads no reflog and no commit.
 */
export interface TurnOwn {
    v: 1;
    /** The files it changed in the folder, by repository-relative path. */
    files: Record<string, OwnFile>;
    /**
     * Work it committed and then switched away from, in the order it left it: the commit (`at`), the branch as Git
     * named it then (`on`), and each file as that commit would hold it had the turn written nothing, and as it holds it.
     */
    left?: { at: string; on?: string; files: Record<string, OwnFile> }[];
    /** The moves of HEAD whose changes were left out (setAsideLine). */
    aside?: MoveKind[];
    /** Files that may hold merged-in lines; and whether a reset's kind couldn't be told. */
    conflicts?: string[];
    ambiguous?: true;
    /**
     * Of a turn that ended a merge or rebase an earlier turn (`since`, by id) had left stopped on a conflict: the files
     * Git couldn't merge then (`paths`), each told once over all those turns, as one turn that did it all would be
     * told (`files`; a path with none: no change). The stopping turn's answer has the conflict's whole block and this
     * one's takes the markers out, so the two add up to every line kept, the other side's too. The session's view
     * takes these in place of those turns' own for the files; each turn's card stays as it was. `left`: what of those
     * files is still on a branch the folder left, once it's ended (a commit the rebase went on to replay isn't).
     * `whole`: every such file is here (none was changed between the turns), so what the stopping turn said of it is
     * settled. `aside`: the moves of HEAD left out over all those turns, each said once.
     */
    over?: { since: number; paths: string[]; files: Record<string, OwnFile>; left?: TurnOwn["left"]; conflicts?: string[]; whole?: true; aside?: MoveKind[] };
}

const validKept = (e: unknown) => e === undefined || (Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && /^[0-7]{5,6}$/.test(e[0]) && typeof e[1] === "string" && OID.test(e[1]));
const validOwnFiles = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && Object.entries(v).every(([path, f]: [string, any]) => safePath(path) && !!f && typeof f === "object" && validKept(f.o) && validKept(f.n) && validKept(f.r) && (f.note === undefined || typeof f.note === "string"));
const MOVE_KINDS: readonly string[] = ["merge", "pull", "rebase", "checkout", "reset"];
const validLeft = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((l: any) => !!l && typeof l.at === "string" && OID.test(l.at) && (l.on === undefined || (typeof l.on === "string" && l.on.length <= 256)) && validOwnFiles(l.files)));
function validOwn(v: any): v is TurnOwn {
    return !!v && typeof v === "object" && v.v === 1 && validOwnFiles(v.files)
        && validLeft(v.left)
        && (v.aside === undefined || (Array.isArray(v.aside) && v.aside.every((k: unknown) => typeof k === "string" && MOVE_KINDS.includes(k))))
        && (v.conflicts === undefined || (Array.isArray(v.conflicts) && v.conflicts.every((c: unknown) => typeof c === "string")))
        && (v.ambiguous === undefined || v.ambiguous === true)
        && (v.over === undefined || (!!v.over && Number.isSafeInteger(v.over.since) && Array.isArray(v.over.paths) && v.over.paths.every((c: unknown) => typeof c === "string") && validOwnFiles(v.over.files) && validLeft(v.over.left)
            && (v.over.conflicts === undefined || (Array.isArray(v.over.conflicts) && v.over.conflicts.every((c: unknown) => typeof c === "string"))) && (v.over.whole === undefined || v.over.whole === true)
            && (v.over.aside === undefined || (Array.isArray(v.over.aside) && v.over.aside.every((k: unknown) => typeof k === "string" && MOVE_KINDS.includes(k))))));
}

/**
 * One change to a file as a view shows it: from `old` to `now`. `turns`: the turns it's made of (the session's view),
 * by their numbers. `on`: committed there, on a branch the folder then left. `at`: that commit.
 */
interface Piece { old?: Entry; now?: Entry; turns?: number[]; on?: string; at?: string; label?: string; /** OwnFile.r, of the turn that left it. */ raw?: Entry }
/**
 * The pieces of a file that say whether the folder still has it as the session left it: work left on a branch, each
 * branch's by itself (while the folder's file hasn't that work, it isn't in the folder, whatever else of the file
 * is: markOf); else the last piece. A turn's view marks only the first kind (`left`).
 */
function markedBy(f: Listed, marks: "all" | "left"): Piece[] {
    const left = f.pieces.filter((p) => p.at);
    return left.length ? left : marks === "all" ? f.pieces.slice(-1) : [];
}

/**
 * Of turns' answers in order: per turn, the files another one tells in its place (`cut`: TurnOwn.over, from the turn
 * that began a merge or rebase to the one that ended it), and the turns whose `over` is used (`by`): one whose
 * beginning turn isn't among them is not. `moves`: per turn, the turn whose `over` says the moves of HEAD left out
 * (TurnOwn.over.aside) for all of them, where one does.
 */
function overridden(parts: readonly { id?: number; over?: TurnOwn["over"] }[]): { cut: (Set<string> | undefined)[]; by: Set<number>; moves: (number | undefined)[] } {
    const cut: (Set<string> | undefined)[] = parts.map(() => undefined), by = new Set<number>();
    const moves: (number | undefined)[] = parts.map(() => undefined);
    for (const [i, part] of parts.entries()) {
        const from = part.over ? parts.findIndex((p) => p.id === part.over!.since) : -1;
        if (from < 0 || from >= i) continue;
        by.add(i);
        for (let j = from; j <= i; j++) for (const path of part.over!.paths) (cut[j] ??= new Set()).add(path);
        // (Not where one of those turns also ended an earlier one: each turn's moves are said once.)
        if (part.over!.aside && moves.slice(from, i + 1).every((m) => m === undefined)) moves.fill(i, from, i + 1);
    }
    return { cut, by, moves };
}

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
/** A file as a view lists it: its pieces, oldest first (one, but for what's told apart), or why it has none. */
interface Listed { path: string; pieces: Piece[]; note?: string; between?: true; /** Its old name: moved, its one piece from that file's last version (renamed). */ from?: string }

/** HEAD moves kept with a turn, at most (one with more is read from the reflog each time). */
const MAX_MOVED = 1024;

/** A merge or rebase left stopped: the turn that began it (by id), and the files Git couldn't merge at its stops. */
interface Stops { since: number; unmerged: string[] }
/** What a turn's closing capture found under way in its folder (readStops). `quit`: nothing, but files still in conflict. */
interface StopsRead { merge?: { mtimeMs: number; under?: Merging }; rebase?: { mtimeMs: number; stopped?: string; unmerged?: string[]; on?: string }; stuck?: Stuck; quit?: true; moved?: ReflogEntry[] }
/** Files in conflict in a folder, and the commit HEAD is on (SnapshotTurn.stuck). */
interface Stuck { head: string; paths: string[] }
const validStuck = (v: any): v is Stuck => !!v && typeof v === "object" && typeof v.head === "string" && OID.test(v.head) && Array.isArray(v.paths) && v.paths.length > 0 && v.paths.length <= MAX_UNMERGED && v.paths.every((p: unknown) => typeof p === "string" && safePath(p));
const validStops = (v: any): v is Stops => !!v && typeof v === "object" && Number.isSafeInteger(v.since) && Array.isArray(v.unmerged) && v.unmerged.length <= MAX_UNMERGED && v.unmerged.every((p: unknown) => typeof p === "string" && safePath(p));

/** Files a merge couldn't merge that are kept with a turn, at most (one with more is told as before: whole, and said). */
const MAX_UNMERGED = 4096;

function validMerging(value: unknown): value is Merging {
    const v = value as Merging;
    return !!v && typeof v === "object" && typeof v.head === "string" && OID.test(v.head) && typeof v.with === "string" && OID.test(v.with)
        && Array.isArray(v.unmerged) && v.unmerged.length <= MAX_UNMERGED && v.unmerged.every((p) => typeof p === "string" && safePath(p));
}

/** Whether a file is one other sessions' edits wrote during any of these turns (SnapshotTurn.notOurs). */
const theirsIn = (run: readonly SnapshotTurn[], path: string) => run.some((t) => t.notOurs?.includes(path));

/** The one commit a merge under way in `gitDir` is merging (MERGE_HEAD), if there is one (not several). */
async function mergeHeadOf(gitDir: string): Promise<string | undefined> {
    const text = await readFile(join(gitDir, "MERGE_HEAD"), "utf-8").catch(() => undefined);
    const lines = text?.split("\n").filter(Boolean) ?? [];
    return lines.length === 1 && OID.test(lines[0]!) ? lines[0] : undefined;
}

function validMoved(value: unknown): value is ReflogEntry[] {
    return Array.isArray(value) && value.length <= MAX_MOVED && value.every((e) => !!e && typeof e === "object" && typeof e.from === "string" && OID.test(e.from) && typeof e.to === "string" && OID.test(e.to)
        && typeof e.time === "number" && Number.isFinite(e.time) && typeof e.msg === "string" && e.msg.length <= 512);
}

export const MAX_SNAPSHOT_STORE_BYTES = 256 * 1024 * 1024;
/** Past this many versions to keep from the repository's objects, they're copied as one pack (keep). */
const PACK_KEEP_FROM = 64;
/** How long a turn's end capture may take (a start has 2 s: the model waits on it). */
const END_BUDGET_MS = 10_000;
/** How long closing a session waits for the captures already asked for (a turn's end goes on after the turn). */
const STOP_WAIT_MS = 5000;
/**
 * How long a whole capture may go on after the turn it was taken for stopped waiting (capture). Long: with many
 * sessions on a busy machine, each one's first waits its turn behind the others' on the stat worker, and one that gave
 * up would only be started again by the next turn.
 */
const WHOLE_BUDGET_MS = 10 * 60_000;
/** Git's index has this many entries at least: a capture that can't look only at what changed asks `git status` (captureFromStatus). */
const STATUS_FROM_ENTRIES = 5000;
/** How long a capture waits for such a whole capture still going before it's taken as out of time. */
const WHOLE_WAIT_MS = 100;

/** Whether `work` settles before `deadline` (it goes on either way). */
async function settlesBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now()))));
    try {
        return await Promise.race([work.then(() => true, () => true), late]);
    } finally {
        clearTimeout(timer);
    }
}
/**
 * A capture looks only at what the folder's watch saw change (captureNarrowed) where the last whole one took this long
 * (ms): below it, looking at everything costs less than waiting for the watch's events.
 */
const NARROW_FROM_MS = 60;
/**
 * Captures in a row that look only at what changed, and for how long (ms), before one looks at everything again: a
 * watch that missed something (it says so when it can tell, and everything is looked at then) isn't relied on for long.
 */
const NARROW_MAX = 32;
const NARROW_FULL_EVERY_MS = 10 * 60_000;
/** Past this many changed paths (or this many bytes of them, as git's arguments), everything is looked at. */
const NARROW_MAX_PATHS = 2000;
const NARROW_MAX_ARG_BYTES = 128 * 1024;

/** A file's stat, to see it's the one it was: inode, size and times. */
const stampKey = (st: Stats) => `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** `path` is inside one of `dirs` (each without a trailing slash). */
function underAny(path: string, dirs: ReadonlySet<string>): boolean {
    if (!dirs.size) return false;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) if (dirs.has(path.slice(0, i))) return true;
    return false;
}

/**
 * Trees read or written by editTrees, by id: a tree's id names its bytes, whichever repository it's in. A turn's
 * capture edits the last one's trees along a few paths, so most it reads are here, and no git is started for them.
 */
const treeBodies = new Map<string, Buffer>();
let treeBytes = 0;
const TREE_CACHE_BYTES = 32 * 1024 * 1024;
/** A session's object reader goes after this long unused, and is started again after this long at most. */
const READER_IDLE_MS = 60_000;
/**
 * Readers kept open across the whole server, every session's together. Each holds a `git cat-file`; a session whose
 * reader was let go starts another when it next reads (a couple of milliseconds).
 */
const READERS_MAX = 2;
type SessionReader = {
    key: string;
    reader: ObjectReader;
    queue: Promise<unknown>;
    idle?: ReturnType<typeof setTimeout>;
    /** Reads running or waiting their turn: one with any isn't let go. */
    jobs: number;
    /** When its last read ended. */
    readAt?: number;
};
/** Every session's open reader, the one used longest ago first. */
const openReaders = new Set<SessionReader>();
function readerUsed(r: SessionReader) {
    openReaders.delete(r);
    openReaders.add(r);
}
/**
 * At most `room` readers open: the ones used longest ago that aren't reading (or waiting to) are let go. While every
 * reader is reading, more stay open, and trimReaders lets them go once they've been idle a moment.
 */
function keepReaders(room: number) {
    for (const r of [...openReaders]) {
        if (openReaders.size <= room) return;
        if (!r.jobs) r.reader.close();
    }
}
/**
 * Readers past the limit (opened while every other one was reading) go once they've been idle this long. Not at once:
 * a session walking trees reads one after another, and its reader is idle between two of its reads for a moment.
 */
const READERS_GRACE_MS = 1000;
let trimming: ReturnType<typeof setTimeout> | undefined;
/** Back to the limit, by the readers used longest ago that have been idle for READERS_GRACE_MS, checked again until it is. */
function trimReaders() {
    if (trimming || openReaders.size <= READERS_MAX) return;
    trimming = setTimeout(() => {
        trimming = undefined;
        const now = Date.now();
        for (const r of [...openReaders]) {
            if (openReaders.size <= READERS_MAX) break;
            if (!r.jobs && now - (r.readAt ?? 0) >= READERS_GRACE_MS) r.reader.close();
        }
        trimReaders();
    }, READERS_GRACE_MS);
    trimming.unref?.();
}
/** How many readers are open now, every session's together: for tests. */
export function openReaderCount(): number {
    return openReaders.size;
}
/** A turn's trees are read ahead (warmTrees) along this many changed paths at most. */
const WARM_MAX_PATHS = 200;
const READER_MAX_MS = 60 * 60_000;
function rememberTree(oid: string, body: Buffer) {
    if (treeBodies.has(oid) || body.length > TREE_CACHE_BYTES / 8) return;
    treeBodies.set(oid, body);
    treeBytes += body.length;
    for (const [old, b] of treeBodies) {
        if (treeBytes <= TREE_CACHE_BYTES) break;
        treeBodies.delete(old);
        treeBytes -= b.length;
    }
}

/**
 * How long a capture waits for the events of a change just made, where the watch can't be asked to report a marker
 * (stat-worker.ts: a linked worktree, a folder without its own .git): inotify (Linux) delivers them within
 * milliseconds; FSEvents (a Mac) up to about 30 ms after (measured on Bun 1.4.4, quiet, loaded and in a 100,000-file
 * folder alike), so twice that, and a turn's end, which no model waits on, longer still.
 */
function eventWait(ending: boolean): number {
    if (process.platform !== "darwin") return 30;
    return ending ? 100 : 60;
}

/** Opens Git's index without following a link, or waiting on a pipe: one that isn't a file is no index. */
const INDEX_OPEN = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** How many entries Git's index file says it has (0 when it can't be read). */
async function indexEntries(path: string): Promise<number> {
    try {
        const f = await open(path, INDEX_OPEN);
        try {
            if (!(await f.stat()).isFile()) return 0;
            const head = Buffer.alloc(12);
            const { bytesRead } = await f.read(head, 0, 12, 0);
            return bytesRead === 12 ? head.readUInt32BE(8) : 0;
        } finally {
            await f.close();
        }
    } catch {
        return 0;
    }
}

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
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A saved turn's places: each a worktree's folder, with counts that are counts. */
function validPlaces(value: unknown): value is TurnPlace[] {
    const count = (n: unknown) => n === undefined || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
    return Array.isArray(value) && value.every((p) => !!p && typeof p === "object" && typeof p.path === "string" && isAbsolute(p.path)
        && (p.branch === undefined || typeof p.branch === "string") && (p.main === undefined || p.main === true) && (p.base === undefined || typeof p.base === "string")
        && count(p.files) && count(p.added) && count(p.removed) && count(p.commits)
        && (p.from === undefined || (typeof p.from === "string" && OID.test(p.from))) && (p.paths === undefined || (Array.isArray(p.paths) && p.paths.every((f: unknown) => typeof f === "string" && safePath(f))))
        && (p.others === undefined || validOthers(p.others))
        && (p.setAside === undefined || typeof p.setAside === "string")
        && (p.notes === undefined || (Array.isArray(p.notes) && p.notes.every((n: unknown) => typeof n === "string")))
        && (p.startMark === undefined || validReflogMark(p.startMark))
        && (p.endMark === undefined || validReflogMark(p.endMark))
        && (p.resets === undefined || (!!p.resets && typeof p.resets === "object" && !Array.isArray(p.resets) && Object.values(p.resets).every((v) => v === "apply" || v === "skip" || v === "ambiguous")))
        && (p.frozen === undefined || (!!p.frozen && typeof p.frozen === "object" && Object.entries(p.frozen).every(([f, v]: [string, any]) => safePath(f) && !!v && (v.f === undefined || (typeof v.f === "string" && safePath(v.f))) && [v.o, v.n].every((e) => e === undefined || (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string" && OID.test(e[1]))))))
        && (p.moved === undefined || (!!p.moved && typeof p.moved === "object" && !Array.isArray(p.moved) && Object.entries(p.moved).every(([f, v]: [string, any]) => safePath(f) && !!v && (v.n === undefined || (Array.isArray(v.n) && typeof v.n[0] === "string" && typeof v.n[1] === "string" && OID.test(v.n[1]))))))
        && (p.renamed === undefined || (!!p.renamed && typeof p.renamed === "object" && Object.entries(p.renamed).every(([a, b]) => safePath(a) && typeof b === "string" && safePath(b))))
        && (p.top === undefined || (Array.isArray(p.top) && p.top.every((f: any) => !!f && typeof f.path === "string" && ["added", "modified", "deleted"].includes(f.change) && count(f.added) && count(f.removed)))));
}
/** Saved names of who else worked somewhere (TurnOther). */
function validOthers(value: unknown): value is TurnOther[] {
    return Array.isArray(value) && value.every((o) => !!o && typeof o.sessionId === "string" && typeof o.label === "string" && (o.agentId === undefined || typeof o.agentId === "string"));
}
function validReflogMark(value: unknown): value is ReflogMark {
    return !!value && typeof value === "object" && typeof (value as ReflogMark).gitDir === "string" && isAbsolute((value as ReflogMark).gitDir) && Number.isSafeInteger((value as ReflogMark).size) && (value as ReflogMark).size >= 0;
}
const safePath = (p: string) => p.length > 0 && !p.includes("\0") && !isAbsolute(p) && !p.split("/").some((part) => part === ".." || part.toLowerCase() === ".git");
const pathMap = (...sources: Record<string, string>[]): Record<string, string> => Object.assign(Object.create(null), ...sources);
const own = (map: Record<string, string> | undefined, path: string) => map && Object.hasOwn(map, path) ? map[path] : undefined;

/** A folder of the tree a capture plans: its files and folders, and its tree's id while nothing under it has changed. */
interface Folder { files: Map<string, Entry>; dirs: Map<string, Folder>; oid?: string }
const folder = (): Folder => ({ files: new Map(), dirs: new Map() });

/**
 * The capture's files into `root`'s folders: each path's entry set, or (gone from `entries`) removed with any folder
 * it leaves empty; the folders above each one lose their tree id, to be worked out again (treeObjects).
 */
async function placeFiles(root: Folder, paths: Iterable<string>, entries: Map<string, Entry>, inTime: () => void, pace: Pace) {
    let n = 0;
    for (const path of paths) {
        if ((++n & 255) === 0) {
            inTime();
            if (pace.due) await pace.rest();
        }
        const parts = path.split("/");
        const name = parts.pop()!;
        const entry = entries.get(path);
        const chain = [root];
        let node: Folder | undefined = root;
        for (const part of parts) {
            let next: Folder | undefined = node.dirs.get(part);
            if (!next) {
                if (!entry) { node = undefined; break; }
                node.dirs.set(part, (next = folder()));
            }
            chain.push(next);
            node = next;
        }
        if (!node) continue;
        for (const f of chain) f.oid = undefined;
        if (entry) { node.files.set(name, entry); continue; }
        node.files.delete(name);
        // Git keeps no empty folders.
        for (let i = chain.length - 1; i > 0 && !chain[i]!.files.size && !chain[i]!.dirs.size; i--) chain[i - 1]!.dirs.delete(parts[i - 1]!);
    }
}

/**
 * The tree ids of `root`'s folders, worked out again only where something under them changed (placeFiles), and the
 * new tree objects, before write-tree, so their compressed bytes pass through the same quota as blobs. Git then
 * reuses these private objects.
 */
async function treeObjects(root: Folder, algo: "sha1" | "sha256", inTime: () => void, pace: Pace): Promise<{ root: string; objects: Map<string, Buffer> }> {
    const objects = new Map<string, Buffer>();
    // The folders to work out, each before the ones in it; then taken from the end, each after the ones in it.
    const order: Folder[] = [];
    const stack = [root];
    while (stack.length) {
        const node = stack.pop()!;
        if (node.oid) continue;
        order.push(node);
        for (const dir of node.dirs.values()) if (!dir.oid) stack.push(dir);
    }
    for (let i = order.length - 1; i >= 0; i--) {
        if ((i & 63) === 0) {
            inTime();
            if (pace.due) await pace.rest();
        }
        const node = order[i]!;
        const children = [...node.files].map(([name, e]) => ({ name, mode: e.mode, oid: e.oid, order: Buffer.from(name) }));
        for (const [name, dir] of node.dirs) children.push({ name, mode: "40000", oid: dir.oid!, order: Buffer.from(name + "/") });
        children.sort((a, b) => Buffer.compare(a.order, b.order));
        const bytes = Buffer.concat(children.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.oid, "hex")]));
        const hash = new Bun.CryptoHasher(algo);
        hash.update(`tree ${bytes.length}\0`);
        hash.update(bytes);
        node.oid = hash.digest("hex");
        objects.set(node.oid, bytes);
    }
    return { root: root.oid!, objects };
}

/** An object as a pack holds it: its type and size, then its bytes compressed, with no header. */
function packEntry(type: "blob" | "tree", raw: Buffer): Buffer[] {
    let size = raw.length;
    let byte = ((type === "tree" ? 2 : 3) << 4) | (size % 16);
    size = Math.floor(size / 16);
    const head: number[] = [];
    while (size > 0) {
        head.push(byte | 0x80);
        byte = size % 128;
        size = Math.floor(size / 128);
    }
    head.push(byte);
    return [Buffer.from(head), deflateSync(raw, { level: 1 })];
}

/** The object ids a pack's index lists (version 2), or none if it isn't a whole one. */
function packIndexOids(index: Buffer, hashBytes: number): string[] {
    const names = 8 + 256 * 4;
    if (index.length < names || index.readUInt32BE(0) !== 0xff744f63 || index.readUInt32BE(4) !== 2) return [];
    const count = index.readUInt32BE(8 + 255 * 4);
    // Each object's id, checksum and place, then what the pack and the index themselves hash to.
    if (index.length < names + count * (hashBytes + 8) + 2 * hashBytes) return [];
    return Array.from({ length: count }, (_, i) => index.toString("hex", names + i * hashBytes, names + (i + 1) * hashBytes));
}

/**
 * A file as last seen: its stamp and what it held. `borrowed`: its blob was taken from Git's index (the file was
 * as Git last recorded it), so it's in the repository's objects and not, until a turn changes the file, this
 * session's own.
 */
type KnownFile = { path: string; stamp: Stamp; entry: Entry; borrowed?: boolean };

/** A file's stat as compared from one capture to the next: device, inode, mode, size, mtime, ctime. */
type Stamp = readonly [number, number, number, number, number, number];
/** The fields of a stat a stamp is made of (fs.Stats has them). */
type StampFields = Pick<Stats, "dev" | "ino" | "mode" | "size" | "mtimeMs" | "ctimeMs">;
/** A path's stat as stat-files.ts gave it. */
type FileStat = StampFields & { kind: number };
const stampOf = (st: StampFields): Stamp => [st.dev, st.ino, st.mode, st.size, st.mtimeMs, st.ctimeMs];
const sameStamp = (a: Stamp, st: StampFields) => a[0] === st.dev && a[1] === st.ino && a[2] === st.mode && a[3] === st.size && a[4] === st.mtimeMs && a[5] === st.ctimeMs;
/** Whether a stamp is the one at `o` in stat-files.ts' stamps. */
const sameAt = (a: Stamp, s: Float64Array, o: number) => a[0] === s[o] && a[1] === s[o + 1] && a[2] === s[o + 2] && a[3] === s[o + 3] && a[4] === s[o + 4] && a[5] === s[o + 5];
const statAt = (kinds: Uint8Array, s: Float64Array, i: number): FileStat => ({ kind: kinds[i]!, dev: s[i * 6]!, ino: s[i * 6 + 1]!, mode: s[i * 6 + 2]!, size: s[i * 6 + 3]!, mtimeMs: s[i * 6 + 4]!, ctimeMs: s[i * 6 + 5]! });
/** A file found by its stat, to be read or taken from the index. */
type Seen = { path: string; st: FileStat; at: number };
/**
 * What's at a path, to see it's still the same thing: nothing, or its kind and inode (a folder's times move whenever
 * something in it does), and a file's size and time too (a .git file naming another folder).
 */
const stampAt = (path: string) => {
    try {
        const st = lstatSync(path, { throwIfNoEntry: false });
        return !st ? "-" : st.isFile() ? `${st.mode}:${st.ino}:${st.size}:${st.mtimeMs}` : `${st.mode}:${st.ino}`;
    } catch {
        return "?";
    }
};
/**
 * Each repository's files known to be stored as they are (no attribute or core.autocrlf converts them), so a file
 * Git's index has as it is can be taken from it without asking again; let go of when its attributes files change.
 */
const asIsByRoot = new Map<string, { attrs?: string; paths: Set<string> }>();
/**
 * Paths kept in asIsByRoot, every repository's together, at most (`maxPaths`, for tests), and repositories: past
 * either, the repositories used longest ago are let go of (never the one asked for).
 */
const AS_IS_MAX_PATHS = 2_000_000;
const AS_IS_MAX_ROOTS = 256;
export function storedAsIsIn(root: string, maxPaths = AS_IS_MAX_PATHS) {
    const known = asIsByRoot.get(root) ?? { paths: new Set<string>() };
    asIsByRoot.delete(root);
    asIsByRoot.set(root, known);
    let total = 0;
    for (const k of asIsByRoot.values()) total += k.paths.size;
    for (const [r, k] of asIsByRoot) {
        if (r === root || (total <= maxPaths && asIsByRoot.size <= AS_IS_MAX_ROOTS)) break;
        total -= k.paths.size;
        asIsByRoot.delete(r);
    }
    return known;
}
/** The repositories asIsByRoot keeps: for tests. */
export function asIsRoots(): string[] {
    return [...asIsByRoot.keys()];
}

/**
 * The repository a folder is in, as git said: its top folder, object format and index, with the stamps of what
 * decides that (each folder from there up to it, and its .git), to know it's still so without asking again. Kept
 * for every session in the folder.
 */
interface Located { root: string; algo: "sha1" | "sha256"; index?: string; stamps: string[]; paths: string[] }

/** What a capture from `git status` needs first (TurnSnapshots.statusPrep). */
interface StatusPrep {
    /** Git's index file as it was before it was read. */
    before: Stats;
    /** What's outside the folder that decides what's ignored, as it was before `git status` read it (ignoreKeyOf). */
    ignoreKey: string;
    index: Promise<IndexPrep | undefined>;
    /**
     * Whether `index`'s say is taken before `git status` is started: once it has settled, or where it refused last time
     * (an index with something staged and no commit since, say, refuses each capture: `git status` would be thrown away).
     */
    indexFirst: () => boolean;
}
/** What Git's index records (index-scan.ts), the tree Git worked out for it, and its .gitattributes files. */
interface IndexPrep {
    contentKey: string;
    /** The tree Git worked out for its index (its cache-tree), when it's whole. */
    cacheRoot?: string;
    /**
     * Without one (something staged since Git last worked it out): HEAD's tree, which `git status` compares the index
     * with: what it says is staged is put in from the index.
     */
    headTree?: string;
    attributes: string[];
}
const locations = new Map<string, Located>();
/** Each repository's .gitattributes files, as its index last listed them: asked of before `git status` is (statusPrep). */
const attributesSeen = new Map<string, string[]>();
/** Repositories whose index refused `git status`'s list last time it was read (statusPrep). */
const indexRefused = new Set<string>();

/** Each repository's worktrees, listed again only once something that decides them changes (for every session in it). */
const worktreeLists = new Map<string, WorktreeList>();
function worktreeListOf(root: string): WorktreeList {
    let list = worktreeLists.get(root);
    if (!list) {
        if (worktreeLists.size >= 256) worktreeLists.delete(worktreeLists.keys().next().value!);
        worktreeLists.set(root, (list = new WorktreeList()));
    }
    return list;
}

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

/**
 * Up to this size a file is read, and an object written, without waiting on each step: a few syscalls on what's
 * in memory anyway, where each step's wait for its turn on a busy machine (tens of ms each, at 30 sessions on 4
 * cores) costs far more. Bigger ones go a step at a time, so the server's thread isn't held for long.
 */
const AT_ONCE_BYTES = 256 * 1024;

/** A changed file's bytes (a link's target), and how it stats after: undefined when it can't be read. */
async function readChanged(abs: string, st: { kind: number; size: number }): Promise<{ buf?: Buffer; after?: Stats }> {
    if (st.size <= AT_ONCE_BYTES) {
        let buf: Buffer | undefined;
        try { buf = st.kind === KIND.link ? readlinkSync(abs, { encoding: "buffer" }) : readRegularSync(abs, MAX_SNAPSHOT_BYTES)?.buf; } catch { return {}; }
        if (!buf) return {};
        try { return { buf, after: lstatSync(abs, { throwIfNoEntry: false }) }; } catch { return { buf }; }
    }
    const buf = st.kind === KIND.link ? await readlink(abs, { encoding: "buffer" }).catch(() => undefined) : (await readRegular(abs, MAX_SNAPSHOT_BYTES))?.buf;
    if (!buf) return {};
    return { buf, after: await lstat(abs).catch(() => undefined) };
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
    if (a.size !== b.size) return false;
    for (const x of a) if (!b.has(x)) return false;
    return true;
}

/** An object's id from its type and bytes. */
function objectId(type: string, buf: Buffer, algo: "sha1" | "sha256"): string {
    const h = new Bun.CryptoHasher(algo);
    h.update(`${type} ${buf.length}\0`);
    h.update(buf);
    return h.digest("hex");
}

/** Whether each repository may store files as other bytes than they hold (TurnSnapshots.converts), and what that rests on. */
const convertsByRoot = new Map<string, { key: string; converts: boolean; excludes?: string }>();
/** Cache-tree roots whose every tree git was found to have (fromCacheTree): they aren't looked for again. */
const treesFound = new Set<string>();

/**
 * What says, outside the folder, which files are ignored (its info/exclude, core.excludesFile, and the config files
 * that may name one), stamped: changed, a capture looks at everything again.
 */
function ignoreKeyOf(root: string, indexPath: string): string {
    const home = process.env.HOME ?? "";
    const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
    const common = commonDirOf(indexPath);
    const files = [join(common, "info", "exclude"), join(xdg, "git", "ignore"), join(common, "config"), join(dirname(indexPath), "config.worktree"), join(home, ".gitconfig"), join(xdg, "git", "config"), "/etc/gitconfig"];
    const excludes = convertsByRoot.get(root)?.excludes;
    if (excludes) files.push(excludes);
    return files.map((f) => `${f}:${stampAt(f)}`).join("\0");
}

/**
 * The common Git dir of the repository whose index is at `index` (its own Git dir, or the one a worktree's names).
 * Its commondir file is read without waiting or following a link: a pipe there would stop the server.
 */
function commonDirOf(index: string): string {
    const dir = dirname(index);
    const named = readRegularSync(join(dir, "commondir"), 64 * 1024)?.buf;
    return named ? resolve(dir, named.toString("utf-8").trim()) : dir;
}

/** The repository's objects, as git reads them (its common dir's). */
const objectsOf = (index: string) => join(commonDirOf(index), "objects");

/**
 * Folders as GIT_ALTERNATE_OBJECT_DIRECTORIES lists them: git splits the list at each `delimiter` except within one
 * in double quotes, where `\` escapes as in C.
 */
function alternates(dirs: string[]): string {
    const quote = (d: string) => `"${d.replace(/[\\"\x00-\x1f\x7f]/g, (c) => (c === "\\" || c === '"' ? `\\${c}` : `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`))}"`;
    return dirs.map((d) => (/[":;\\\x00-\x1f\x7f]/.test(d) ? quote(d) : d)).join(delimiter);
}

/** The repository's own attributes file (info/attributes in its common Git dir, found from where its index is), stamped. */
function infoAttributes(index: string | undefined): string {
    if (!index) return "-";
    return `info/attributes:${stampAt(join(commonDirOf(index), "info", "attributes"))}`;
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
/** A path that isn't there (or a file where a folder was): not one that can't be read. */
const gone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

/** Attributes that make Git store something other than a file's bytes, and the values that leave them alone. */
/** Tracked files looked up in Git's index (and its attributes asked for) at a time. */
const INDEX_CHUNK = 16384;

const CONVERTING = new Set(["text", "eol", "crlf", "filter", "ident", "working-tree-encoding"]);

/**
 * What a repository's files hold, by their stamps. The same for every session working in it, so it's held once: at
 * 100,000 files it's tens of MB. Let go with the last of them. Each session's objects are still its own (`stored`).
 */
const knownFiles = new Map<string, WeakRef<Map<string, KnownFile>>>();
function knownIn(root: string): Map<string, KnownFile> {
    let known = knownFiles.get(root)?.deref();
    if (!known) knownFiles.set(root, new WeakRef((known = new Map())));
    return known;
}

export class TurnSnapshots {
    private turns = new Map<number, SnapshotTurn>();
    private active?: SnapshotTurn;
    /** The worktrees listed as each turn began (by its start capture; not saved): the ones not marked then were there too. */
    private listedAt = new WeakMap<TurnCapture, Set<string>>();
    private root?: string;
    private algo: "sha1" | "sha256" = "sha1";
    private known = new Map<string, KnownFile>();
    private indexEntries = new Map<string, Entry>();
    private hardened = new Set<string>();
    /** The objects on disk, and which kind each is. */
    private stored = new Map<string, "loose" | "pack">();
    /** New objects of the capture under way, until it's known how many there are. */
    private unwritten = new Map<string, { type: "blob" | "tree"; raw: Buffer }>();
    private unwrittenBytes = 0;
    /** Many new objects: the pack they're going into, in memory until it's finished. */
    private pack?: { chunks: Buffer[]; bytes: number; oids: Set<string> };
    private objectBytes?: number;
    private inflight = new Map<string, Slot<GitChangesInfo>>();
    private saved = false;
    private stopped = false;
    private pending = new Set<Promise<void>>();
    private last: Promise<unknown> = Promise.resolve();
    private failure?: string;
    /** The repository's other worktrees inside its folder, as last listed, and their folders relative to it. */
    private worktrees: Worktree[] = [];
    private nested = new Set<string>();
    /** The last listing worked: a failed one isn't "no worktrees", so nothing is marked from it. */
    private worktreesListed = false;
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
    /** The tree of what's in the private index, while nothing has gone wrong with it. */
    private lastTree: string | undefined;
    /** The last capture's lists and what it found at each path (stat-files.ts), with what it left out. */
    private scan?: { trackedId: string; untracked: string[]; kinds: Uint8Array; stamps: Float64Array; recheck: number[]; skipped: Record<string, string>; skippedStamps?: Record<string, string> };
    /** The folder's watch, and when one was last asked for. */
    private watch?: FolderWatch;
    private watchTried = 0;
    /** The last whole capture and the watch's count when it began (unchanged). */
    private lastFast?: { gen: number; at: number; result: TurnCapture };
    /** While a turn is open: undoes its listening to the watch for the trees to read ahead (warmTrees). */
    private stopWarming?: () => void;
    private warmTimer?: ReturnType<typeof setTimeout>;
    private warming = false;
    /** This session's reader of objects (readTree): kept between captures, while it's used. */
    /** changedPaths(), until a turn's added. */
    private changed?: string[];
    private reader?: SessionReader;
    /** Captures taken from what `git status` said differs (captureFromStatus): for tests. */
    statusCount = 0;
    /** Captures that looked at the folder, rather than taking the last one again (unchanged): for tests. */
    lookedCount = 0;
    /**
     * The last capture from Git's index, whole or from what changed (captureNarrowed): the watch's count when it began,
     * the index it rested on, what differed from it, and this session's copy of the index as it left it.
     */
    /**
     * What the last capture from Git's index found (captureIndexed), for the next to look only at what the folder's
     * watch saw change since (captureNarrowed): what differed, what was gone, the tree, and what it rested on.
     */
    private indexedBase?: {
        watch: FolderWatch;
        gen: number;
        indexStamp: string;
        /** What Git's index recorded (index-scan.ts contentKey): rewritten without a change to it (git status refreshing its stat times, a commit), it's the same. */
        contentKey: string;
        /** The tree Git worked out for its index then (its cache-tree), when it had: a commit since is told apart by it. */
        cacheRoot?: string;
        ignoreKey: string;
        attributes: string[];
        differs: Map<string, Differs>;
        gone: Set<string>;
        tree: string;
        skipped: Record<string, string>;
        skippedStamps?: Record<string, string>;
        narrowed: number;
        fullAt: number;
        fullMs: number;
    };
    /** The last capture from Git's index (captureIndexed): what it rested on, and what it found. */
    /** Captures that looked only at what the folder's watch saw change (captureNarrowed): for tests. */
    narrowedCount = 0;
    /** A whole capture that went on past the turn it was taken for (capture): the next waits for it. */
    private whole?: Promise<void>;
    /** When unchanged last waited for the watch's events. */
    private settledAt = 0;
    private lastIndexed?: { key: string; tree?: string; skipped: Record<string, string>; skippedStamps?: Record<string, string> };
    /** The last capture's files in their folders, with each folder's tree id (treeObjects). */
    private folders?: Folder;

    /** Git's own index for this folder, as last read (fromIndex). */
    private index?: { stamp: string; parsed: GitIndex };
    private readonly storage: string;
    private readonly journal: string;

    constructor(readonly dir: string, readonly cwd: string, private options: { budgetMs?: number; maxStoreBytes?: number; /** NARROW_FROM_MS, for tests. */ narrowFromMs?: number; /** How long a turn waits for a capture, which goes on past it (capture): for tests. */ turnBudgetMs?: number; /** STATUS_FROM_ENTRIES, for tests. */ statusFromEntries?: number; /** STOP_WAIT_MS, for tests. */ stopWaitMs?: number; /** The folder's watch isn't taken as up until this settles too: for tests. */ holdWatch?: Promise<void> } = {}) {
        this.storage = join(dir, "turn-snapshots");
        this.journal = join(dir, "turn-snapshots.jsonl");
        let lines: string;
        try { lines = readFileSync(this.journal, "utf-8"); } catch { return; }
        // list()/changedPaths() are synchronous: validate against cwd's actual
        // repository before exposing any saved path, never against a journal-supplied cwd.
        this.root = topOf(cwd);
        if (!this.root) return;
        for (const line of lines.split("\n")) {
            try {
                const r = JSON.parse(line);
                if (!r || (r.version !== 1 && r.version !== 2) || !Number.isSafeInteger(r.id) || r.id <= 0 || typeof r.prompt !== "string" || !this.validTime(r.startedAt) || (r.endedAt !== undefined && !this.validTime(r.endedAt)) || !this.validCapture(r.start) || (r.end !== undefined && !this.validCapture(r.end))) continue;
                if ((r.end === undefined) !== (r.endedAt === undefined)) continue;
                if (r.changed !== undefined) {
                    if (!r.start.tree || !r.end?.tree || !Array.isArray(r.changed) || !r.changed.every((p: unknown) => typeof p === "string")) continue;
                    if (r.version === 1) {
                        // Read old absolute paths only when they are contained in this repository.
                        if (!r.start.root || !r.changed.every((p: string) => isAbsolute(p) && !p.split("/").includes(".."))) continue;
                        r.changed = r.changed.map((p: string) => relative(this.root!, p));
                    }
                    if (!r.changed.every(safePath)) continue;
                }
                // A record's places are shown as they are; ones that aren't well formed are let go, not the turn.
                if (r.places !== undefined && !validPlaces(r.places)) delete r.places;
                if (r.others !== undefined && !validOthers(r.others)) delete r.others;
                if (r.notOurs !== undefined && !(Array.isArray(r.notOurs) && r.notOurs.every((f: unknown) => typeof f === "string" && safePath(f)))) delete r.notOurs;
                if (r.rewound !== undefined && r.rewound !== true) delete r.rewound;
                if (r.moved !== undefined && !validMoved(r.moved)) delete r.moved;
                if (r.merging !== undefined && !validMerging(r.merging)) delete r.merging;
                if (r.mergeAtStart !== undefined && !validMerging(r.mergeAtStart)) delete r.mergeAtStart;
                if (r.rebasing !== undefined && !validMerging({ head: r.rebasing.stopped, with: r.rebasing.stopped, unmerged: r.rebasing.unmerged })) delete r.rebasing;
                if (r.rebasing?.on !== undefined && !(typeof r.rebasing.on === "string" && /^refs\/heads\/\S{1,240}$/.test(r.rebasing.on))) delete r.rebasing.on;
                for (const k of ["merging", "mergeAtStart"] as const) if (r[k]?.since !== undefined && !Number.isSafeInteger(r[k].since)) delete r[k].since;
                for (const k of ["rebaseAtStart", "concludes"] as const) if (r[k] !== undefined && !validStops(r[k])) delete r[k];
                if (r.stuck !== undefined && !validStuck(r.stuck)) delete r.stuck;
                if (r.stuckAtStart !== undefined && !(validStuck(r.stuckAtStart) && Number.isSafeInteger(r.stuckAtStart.turn))) delete r.stuckAtStart;
                if (r.putBackAfter !== undefined && r.putBackAfter !== true) delete r.putBackAfter;
                if (r.editsSeen !== undefined && r.editsSeen !== true) delete r.editsSeen;
                if (r.prompted !== undefined && !(r.start.tree && this.validCapture({ ...r.start, ...r.prompted }))) delete r.prompted;
                if (r.prompted?.changed !== undefined && !(Array.isArray(r.prompted.changed) && r.prompted.changed.every((f: unknown) => typeof f === "string" && safePath(f)))) delete r.prompted.changed;
                // An answer that can't be read is worked out again (and kept again).
                if (r.own !== undefined && !(r.end?.tree && validOwn(r.own))) delete r.own;
                this.turns.set(r.id, { ...r, version: 2 });
            } catch { /* A crash may leave the last line torn. */ }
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

    private validTime(value: unknown): boolean {
        return typeof value === "number" && Number.isFinite(value) && value >= 0;
    }

    private validCapture(c: TurnCapture): boolean {
        const paths = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([path, text]) => safePath(path) && typeof text === "string");
        return !!c && typeof c.incomplete === "boolean" && this.validTime(c.durationMs) && (c.root === undefined || c.root === this.root) && (c.tree === undefined ? c.incomplete : (typeof c.tree === "string" && OID.test(c.tree) && c.root === this.root)) && Array.isArray(c.notes) && c.notes.every((note) => typeof note === "string") && paths(c.skipped) && (c.skippedStamps === undefined || paths(c.skippedStamps)) && (c.places === undefined || (!!c.places && typeof c.places === "object" && !Array.isArray(c.places) && Object.entries(c.places).every(([p, print]) => isAbsolute(p) && typeof print === "string"))) && (c.reflog === undefined || validReflogMark(c.reflog));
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
                if (oldBuf && oldEntry) await this.store(oldBuf, "blob", oldEntry.oid);
                const nowBuf = now ? transported!.bufs.get(now.oid) : undefined;
                if (nowBuf && now) await this.store(nowBuf, "blob", now.oid);
            } else {
                // Only inside the worktree: no folder on the way swapped for a link to somewhere else.
                const parts = path.split("/");
                for (let i = 1; i < parts.length; i++) if ((await lstat(join(w.real, ...parts.slice(0, i))).catch(() => undefined))?.isSymbolicLink()) return undefined;
                const abs = join(w.real, path);
                const st = await lstat(abs).catch(() => undefined);
                if (st?.isSymbolicLink()) now = { mode: "120000", oid: await this.store(await readlink(abs, { encoding: "buffer" })) };
                else if (st?.isFile()) {
                    const buf = (await readRegular(abs, MAX_SNAPSHOT_BYTES))?.buf;
                    if (!buf) return undefined;
                    now = { mode: st.mode & 0o111 ? "100755" : "100644", oid: await this.store(buf) };
                } else if (st) return undefined;
                oldEntry = old.get(was(path));
            }
            changes.push({ path, change: "modified", old: oldEntry, now, ...(was(path) !== path ? { from: was(path) } : {}) });
        }
        // The versions it began from, out of the repository's objects (which a worktree shares), into this session's.
        await this.keep(changes, root, deadline);
        await this.writeOut();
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
            if (buf) await this.store(buf, "blob", now!.oid);
            moved[path] = now ? { n: [now.mode, now.oid] } : {};
        }
        await this.writeOut();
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
        const root = this.root ?? this.cwd;
        try {
            await this.sizes(all, root, deadline);
            const listed = req.path !== undefined ? all.filter((c) => c.path === req.path).slice(0, 1) : all.slice(0, 300);
            out.more = req.path === undefined ? Math.max(0, all.length - listed.length) : 0;
            out.files = await render(listed, {
                root: real, wt: new WorkTree(real, this.algo, true, () => {}, deadline), shown: (p) => p, single: req.path !== undefined, deadline,
                eolOf: () => undefined, indexOid: () => undefined, diff: { ignoreWhitespace: req.ignoreWhitespace, full: req.full },
                readBlobs: (oids, until) => blobs(root, oids, until, this.readEnv()),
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
        const root = this.root ?? this.cwd;
        const made = new Map<string, Buffer>();
        try {
            await this.ensureLocated(deadline);
            const listed = await this.fold(places.map(({ n, place }) => ({ n, files: Object.fromEntries(Object.entries(place.frozen!).map(([path, f]) => [path, { ...(f.o ? { o: f.o } : {}), ...(f.n ? { n: f.n } : {}) }])) })), deadline, made);
            await this.renderListed(out, listed, { root, folder: real, shown: (p) => p, wanted: req.path, req, deadline, made, missing: "Snapshot object is missing.", marks: "all", from: was });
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

    private hasReflogTracking(t: SnapshotTurn): boolean {
        return t.start.reflog !== undefined || t.start.reflogs !== undefined;
    }

    /** Nested worktree folders inside `root`, so another worktree's folder isn't counted as this folder's change. */
    private async nestedWorktreeFilter(root: string | undefined, deadline: number): Promise<(p: string) => boolean> {
        if (!root) return () => false;
        const nested = [...insideRoot(nearby((await worktreeListOf(root).get(root, deadline)) ?? [], root), root)];
        if (!nested.length) return () => false;
        return (p: string) => nested.some((d) => p === d || p.startsWith(d.endsWith("/") ? d : `${d}/`));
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
        const root = t.start.root ?? this.root;
        if (!root || !this.hasReflogTracking(t) || !p.from) return p.paths;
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

    /** Ensures `locations.get(this.cwd)` and `this.algo` are populated when reading repository objects in a cold process. */
    private async ensureLocated(deadline: number) {
        let where = this.located();
        if (!where) {
            const top = await git(this.cwd, ["rev-parse", "--show-toplevel", "--show-object-format"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
            if (top.code === 0) {
                const asked = top.out.toString().replace(/\n$/, "");
                const cut = asked.lastIndexOf("\n");
                where = this.locate(asked.slice(0, cut), asked.slice(cut + 1).trim() === "sha256" ? "sha256" : "sha1");
            }
        }
        if (where) this.algo = where.algo;
    }

    /**
     * What a turn changed on its own, from its two captures of the folder:
     *   1. Its start is carried across every move of HEAD made while it ran that brought others' history in (a
     *      fast-forward, merge, pull, rebase, branch switch or hard reset), as its reflog had them (`moved`).
     *   2. The carried start is compared with its end (line endings settled for a start that came from a commit, and
     *      a filtered file compared without running the repository's filter).
     *   3. Nested worktrees' folders and other sessions' edits (`notOurs`) are left out.
     * `left`: what it committed and then switched away from (LeftWork), where no commit the folder ended on has it.
     */
    private async computeSpan(turn: SnapshotTurn, deadline: number): Promise<{
        changes: Change[];
        syntheticBlobs: Map<string, Buffer>;
        aside: MoveKind[];
        conflicts: string[];
        ambiguousReset?: boolean;
        unread?: boolean;
        left: { at: string; on?: string; files: Map<string, { old?: Entry; now?: Entry }> }[];
        /** Per file shown as its commits have it, not as the folder did: the file as the folder had it at the end (OwnFile.r). */
        raws: Map<string, Entry>;
    }> {
        const start = turn.start, end = turn.end!;
        const syntheticBlobs = new Map<string, Buffer>();
        let aside: MoveKind[] = [];
        let conflicts: string[] = [];
        let ambiguousReset = false;
        let unread = false;
        let left: { at: string; on?: string; files: Map<string, { old?: Entry; now?: Entry; under?: Entry }> }[] = [];
        // 0. Files in conflict as it ended (stuck), or as it began (the turn before's, where each is still as that turn
        // left it): the folder has Git's block in them, which is no turn's work. Each is taken as the commit HEAD was on
        // has it: the turn's own commits' lines, less those of one a rebase stopped on (left on its branch, below).
        /** At its end, and at its start: none where the commit hasn't the file. */
        const sided = new Map<string, Entry | undefined>(), sidedStart = new Map<string, Entry | undefined>();
        if (this.hasReflogTracking(turn) && start.root && (turn.stuck || turn.stuckAtStart)) {
            const at = async (head: string, paths: readonly string[], into: Map<string, Entry | undefined>) => {
                const has = await git(start.root!, ["ls-tree", "-z", "-r", head, "--", ...paths], { deadline, maxBytes: 16 * 1024 * 1024, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" } }).catch(() => undefined);
                if (!has || has.code || has.cut) return void (unread = true);
                for (const p of paths) into.set(p, undefined);
                for (const line of has.out.toString("utf-8").split("\0")) {
                    const tab = line.indexOf("\t");
                    const [mode, , oid] = line.slice(0, Math.max(tab, 0)).split(" ");
                    if (tab > 0 && mode && oid && into.has(line.slice(tab + 1))) into.set(line.slice(tab + 1), { mode, oid });
                }
            };
            if (turn.stuck) await at(turn.stuck.head, turn.stuck.paths, sided);
            const was = turn.stuckAtStart, before = was && this.turns.get(was.turn);
            if (was && before?.end?.tree && start.tree) {
                const [left, found] = await Promise.all([this.entriesIn(before.end, was.paths), this.entriesIn(start, was.paths)]);
                const still = was.paths.filter((p) => sameEntry(left.get(p), found.get(p)));
                if (still.length) await at(was.head, still, sidedStart);
            }
        }

        // 1. Where HEAD moved during it (no git is started in the common case, where its reflog didn't grow).
        let baseline = new Map<string, BaselineEntry>();
        let ownCommitBlobs: Map<string, Entry> | undefined;

        if (this.hasReflogTracking(turn) && start.root) {
            const unchangedReflog = start.reflog && end.reflog && start.reflog.gitDir === end.reflog.gitDir && start.reflog.size === end.reflog.size;
            const gitDir = unchangedReflog ? undefined : start.reflog?.gitDir ?? (await folderReflogMark(start.root))?.gitDir;
            // Its moves as kept with it when it ended; the reflog itself for one that kept none.
            const entries: ReflogEntry[] = !gitDir ? [] : turn.moved ? turn.moved.map((e) => ({ ...e, rangeIndex: 0 }))
                : await readReflogEntries(gitDir, { ranges: [{ start: start.reflog, end: end.reflog, span: [turn.startedAt, turn.endedAt ?? turn.startedAt] as const }], onUnread: () => (unread = true) });
            // A merge under way that moved no branch has no entry: one the turn began, or one of the turn before's gone since.
            const began = turn.merging?.began ? turn.merging : undefined;
            // (Not one quit with its conflicts unsettled: what it merged is in the folder still.)
            const quitMerge = !!turn.stuck && !turn.merging && !turn.concludes;
            const gone = turn.mergeAtStart && turn.merging?.with !== turn.mergeAtStart.with && !quitMerge ? turn.mergeAtStart : undefined;
            const classified = entries.length || began || gone ? await classifyReflogMoves(start.root, entries, deadline, undefined, { began, gone, stopped: turn.rebasing }) : undefined;
            if (classified?.unread) unread = true;
            // (A reset that only went back down the turn's own commits brought nothing in: but it left them.)
            if (classified?.moves.length || classified?.undone?.length) {
                await this.ensureLocated(deadline);
                const rawDiffer = await this.differ(start, end, deadline);
                const startCache = new Map<string, Entry | undefined>();
                const endCache = new Map<string, Entry | undefined>();
                for (const [p, d] of rawDiffer) {
                    startCache.set(p, d.old);
                    endCache.set(p, d.now);
                }
                for (const [p, e] of sidedStart) startCache.set(p, e);
                for (const [p, e] of sided) endCache.set(p, e);
                const getStart = async (ps: readonly string[]) => {
                    const missing = ps.filter((p) => !startCache.has(p));
                    if (missing.length) {
                        for (const [p, e] of await this.entriesIn(start, missing)) {
                            startCache.set(p, e);
                            if (!endCache.has(p)) endCache.set(p, e); // Not in rawDiffer => end equals start.
                        }
                    }
                    return new Map(ps.map((p) => [p, startCache.get(p)]));
                };
                const getEnd = async (ps: readonly string[]) => {
                    const missing = ps.filter((p) => !endCache.has(p));
                    if (missing.length) {
                        for (const [p, e] of await this.entriesIn(end, missing)) {
                            endCache.set(p, e);
                            if (!startCache.has(p)) startCache.set(p, e);
                        }
                    }
                    return new Map(ps.map((p) => [p, endCache.get(p)]));
                };
                const transported = await transportBaseline({
                    root: start.root,
                    algo: this.algo,
                    moves: classified.moves,
                    ownCommits: classified.ownCommits,
                    getStart,
                    getEnd,
                    changed: [...new Set([...rawDiffer.keys(), ...sidedStart.keys(), ...sided.keys()])],
                    readEnv: this.readEnv(),
                    isUnreadable: (p) => Object.hasOwn(end.skipped, p),
                    head: entries.at(-1)?.to ?? (began ?? gone)!.head,
                    undone: classified.undone,
                    owns: classified.owns,
                    storedAsIs: (ps, dl) => this.storedAsIs([...ps], dl),
                    deadline,
                });
                baseline = transported.baseline;
                ownCommitBlobs = transported.ownCommitBlobs;
                for (const [id, buf] of transported.syntheticBlobs) syntheticBlobs.set(id, buf);
                aside = transported.applied;
                conflicts = transported.conflicts;
                ambiguousReset = !!transported.ambiguousReset;
                unread ||= !!transported.unread;
                // A rebase stopped on a conflict: HEAD is the commit it was moved onto, with those made again so far. A
                // file in conflict has none of the turn's lines there unless a commit of its own under the one it
                // stopped on changed it: so it began as HEAD has it, whatever merging what came in for it gave.
                // One it quit doesn't say where it had stopped: so only with HEAD still on the commit it was moved onto.
                const madeOn = new Map(classified.ownCommits.map(([from, to]) => [to, from]));
                const quit = !turn.rebasing && !turn.merging && turn.stuck && rebaseLeftOpen(entries) && rebaseBegun(entries)!.to === turn.stuck.head && !madeOn.has(turn.stuck.head);
                if ((turn.rebasing || quit) && sided.size) {
                    const under = turn.rebasing && madeOn.get(turn.rebasing.stopped);
                    let mine = new Set<string>();
                    if (under && madeOn.has(under)) {
                        let root = under;
                        for (let n = 0; n < 4096 && madeOn.has(root); n++) root = madeOn.get(root)!;
                        mine = new Set((await diffTreeEntries(start.root, root, under, deadline, undefined, () => (unread = true))).keys());
                    }
                    for (const [p, e] of sided) {
                        // (Nor one in conflict as it began: that began as the commit HEAD was on then has it.)
                        if (mine.has(p) || sidedStart.has(p)) continue;
                        baseline.set(p, { entry: e, fromCommit: true });
                        conflicts = conflicts.filter((c) => c !== p);
                    }
                }
                if (transported.left?.length) {
                    // Not what the commit the folder ended on has (it came back, or merged it), nor what another
                    // commit it left has as well (that one says it): by Git's own account, and by the turn's own
                    // commits, each made on the one before (an amended one in place of it).
                    const head = entries.at(-1)?.to ?? (began ?? gone)!.head;
                    const madeOn = new Map(classified.ownCommits.map(([from, to]) => [to, from]));
                    const under = (top: string, c: string) => {
                        for (let x: string | undefined = top, n = 0; x !== undefined && n < 4096; x = madeOn.get(x), n++) if (x === c) return true;
                        return false;
                    };
                    const within = async (top: string, c: string) => under(top, c) || (await isAncestor(start.root!, c, top, deadline));
                    for (const [i, l] of transported.left.entries()) {
                        // (A commit the folder's own has under it may still be left: a later commit there can have
                        // taken its work out again. The files say, below.)
                        // The same commit left twice is said once, the last time.
                        if (head === l.at || transported.left.some((other, j) => j > i && other.at === l.at)) continue;
                        // Nor what it went back to and threw away (a reset, the branch deleted or moved): left is what
                        // a branch still has, as Git says now.
                        // (The branch a rebase that stopped was moving has its commits until the rebase is finished: by the
                        // rebase's own record as the turn ended, whatever has become of the branch since.)
                        const moving = turn.rebasing?.on && l.at === rebaseBegun(entries)?.from ? turn.rebasing.on : undefined;
                        const on = moving ? undefined : await git(start.root, ["for-each-ref", "--format=%(objectname) %(refname)", "--contains", l.at, "refs/heads", "refs/remotes"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }).catch(() => undefined);
                        // (Not one at the commit the folder ended on: what that has is the folder's to show.)
                        const has = moving ?? (!on || on.code || on.cut ? undefined : (on.out.toString().split("\n").find((line) => line && !line.startsWith(`${head} `))?.split(" ")[1] ?? ""));
                        if (has === undefined) unread = true;
                        else if (!has) continue;
                        // The turn's work that the commit left and the folder's commit both have isn't left: where
                        // the folder's commit still has every line of it. Where a later commit there took some of it
                        // out again, the file is listed with it, as the commit left has it.
                        for (const [p, f] of l.files) {
                            if (!f.shared) continue;
                            if (!(await this.holds(f.shared.was, f.shared.has, f.shared.head, deadline, syntheticBlobs))) f.old = f.shared.alone;
                            delete f.shared;
                            if (sameEntry(f.old, f.now)) l.files.delete(p);
                        }
                        if (!l.files.size) continue;
                        // The branch, as the switch away from it named it (a commit's id: it was on none); after a
                        // reset away from it, one that has it.
                        const named = entries.findLast((e) => e.from === l.at && /^checkout: moving from \S+ to /.test(e.msg))?.msg.match(/^checkout: moving from (\S+) to /)?.[1]
                            ?? (entries.some((e) => e.from === l.at && /^checkout:/.test(e.msg)) ? undefined : has?.replace(/^refs\/(heads|remotes)\//, ""));
                        left.push({ at: l.at, ...(named && !l.at.startsWith(named) ? { on: named.slice(0, 256) } : {}), files: l.files });
                    }
                    // What another commit left has as well, on top of this one, that one says: where it still has
                    // every line of it (as above).
                    for (const l of left) {
                        for (const other of left) {
                            if (other === l || !l.files.size || !(await within(other.at, l.at))) continue;
                            const there = await entriesAt(start.root, other.at, [...l.files.keys()], deadline);
                            for (const [p, f] of l.files) if (await this.holds(f.old, f.now, there.get(p), deadline, syntheticBlobs)) l.files.delete(p);
                        }
                    }
                    left = left.filter((l) => l.files.size);
                }
            }
        }

        // 2. Compare transported baseline against `end`.
        const skipped = pathMap(start.skipped, end.skipped);
        const rawDiffer = start.tree && start.tree === end.tree && !baseline.size && !Object.keys(skipped).length
            ? new Map<string, { old?: Entry; now?: Entry }>()
            : await this.differ(start, end, deadline);

        // Paths touched by baseline transport that weren't in rawDiffer (e.g. brought in then reverted back to start).
        const extraPaths = [...new Set([...baseline.keys(), ...sidedStart.keys(), ...sided.keys()])].filter((p) => !rawDiffer.has(p));
        const extraEnd = extraPaths.length ? await this.entriesIn(end, extraPaths) : new Map<string, Entry | undefined>();

        /** `side`: a commit's version stands for the folder's at one end or both (sided), the folder having `was` and `folder`. */
        const candidates: { path: string; old?: Entry; now?: Entry; fromCommit: boolean; note?: string; skipped: boolean; side?: boolean; was?: Entry; folder?: Entry }[] = [];
        for (const path of new Set([...rawDiffer.keys(), ...baseline.keys(), ...Object.keys(skipped), ...sidedStart.keys(), ...sided.keys()])) {
            if (stood(start, end, path)) continue;
            const b = baseline.get(path);
            const isSkipped = Object.hasOwn(skipped, path);
            const folder = rawDiffer.has(path) ? rawDiffer.get(path)!.now : extraEnd.get(path);
            const began = rawDiffer.has(path) ? rawDiffer.get(path)!.old : extraEnd.get(path);
            const was = b ? b.entry : began;
            const old = b || isSkipped || !sidedStart.has(path) ? was : sidedStart.get(path);
            const now = !isSkipped && sided.has(path) ? sided.get(path) : folder;
            if (!isSkipped && (sidedStart.has(path) || sided.has(path))) {
                // (Kept apart from the files it lists for now: the line endings below may still say the two are alike.)
                if (!sameEntry(old, now)) candidates.push({ path, old, now, fromCommit: !!b?.fromCommit, skipped: false, side: true, was, folder });
                continue;
            }
            if (!isSkipped && sameEntry(old, now)) continue;
            // A submodule's entry, which a move of HEAD brought: commits have it and a capture of the folder never
            // does, so there is nothing of the turn's to tell from it.
            if (!isSkipped && old?.mode === "160000" && !now) continue;
            candidates.push({ path, old, now, fromCommit: !!b?.fromCommit, note: skipped[path], skipped: isSkipped });
        }

        // 3. For commit-sourced baselines on non-asIs files, settle EOL / filter conversion against raw closing capture.
        const drop = new Set<string>();
        const overrideNow = new Map<string, Entry>();
        const overrideOld = new Map<string, Entry>();
        /** A blob without the line endings a checkout adds, as an entry of its own where that changes it. */
        const lf = (e: Entry, buf: Buffer): { entry: Entry; buf: Buffer } => {
            const flat = normalizeLf(buf);
            if (flat.equals(buf)) return { entry: e, buf };
            const oid = blobId(flat, this.algo);
            syntheticBlobs.set(oid, flat);
            return { entry: { mode: e.mode, oid, size: flat.length }, buf: flat };
        };
        const commitDiffers = candidates.filter((c) => (c.fromCommit || c.side) && !c.skipped && c.old && c.now && c.old.mode === c.now.mode && !sameEntry(c.old, c.now));
        if (commitDiffers.length && start.root) {
            const asIs = await this.storedAsIs(commitDiffers.map((c) => c.path), deadline);
            const converted = commitDiffers.filter((c) => !asIs.has(c.path));
            if (converted.length) {
                const filtered = await nonByteComparable(start.root, converted.map((c) => c.path), deadline);
                for (const c of converted) {
                    if (!filtered.has(c.path)) continue;
                    // (A filtered file's two sides can't be compared as bytes: it stays as the folder has it.)
                    if (c.side) {
                        c.side = false;
                        c.old = c.was;
                        c.now = c.folder;
                        continue;
                    }
                    const committed = ownCommitBlobs?.get(c.path);
                    if (committed && !sameEntry(c.old, committed)) {
                        overrideNow.set(c.path, committed);
                    } else {
                        drop.add(c.path);
                    }
                }
                const eolOnly = converted.filter((c) => !filtered.has(c.path));
                if (eolOnly.length) {
                    const needOld = eolOnly.map((c) => c.old!.oid).filter((id) => !syntheticBlobs.has(id));
                    const needNow = eolOnly.map((c) => c.now!.oid).filter((id) => !syntheticBlobs.has(id));
                    const [oldLoaded, nowLoaded] = await Promise.all([
                        needOld.length ? blobs(start.root, [...new Set(needOld)], deadline, this.readEnv()) : Promise.resolve(new Map<string, Buffer>()),
                        needNow.length ? blobs(start.root, [...new Set(needNow)], deadline, this.readEnv()) : Promise.resolve(new Map<string, Buffer>()),
                    ]);
                    for (const c of eolOnly) {
                        const oldBuf = syntheticBlobs.get(c.old!.oid) ?? oldLoaded.get(c.old!.oid);
                        const nowBuf = syntheticBlobs.get(c.now!.oid) ?? nowLoaded.get(c.now!.oid);
                        if (!oldBuf || !nowBuf) continue;
                        const o = lf(c.old!, oldBuf), n = lf(c.now!, nowBuf);
                        if (o.buf.equals(n.buf)) drop.add(c.path);
                        else {
                            if (o.entry !== c.old) overrideOld.set(c.path, o.entry);
                            if (n.entry !== c.now) overrideNow.set(c.path, n.entry);
                        }
                    }
                }
            }
        }

        // 4. Filter out nested worktree folders and other sessions' edits.
        const inWorktree = await this.nestedWorktreeFilter(start.root ?? this.root, deadline);
        const theirs = new Set(turn.notOurs ?? []);
        for (const c of candidates) if (theirs.has(c.path) || inWorktree(c.path)) drop.add(c.path);

        const changes: Change[] = [];
        const raws = new Map<string, Entry>();
        for (const c of candidates) {
            if (drop.has(c.path)) continue;
            const old = overrideOld.get(c.path) ?? c.old;
            const now = overrideNow.get(c.path) ?? c.now;
            if (!c.skipped && sameEntry(old, now)) continue;
            if (c.now && now && !sameEntry(c.now, now)) raws.set(c.path, c.now);
            changes.push({
                path: c.path,
                old,
                now,
                indexed: true,
                change: c.skipped ? "modified" : !old ? "added" : !now ? "deleted" : old.mode.slice(0, 3) !== now.mode.slice(0, 3) ? "typechange" : "modified",
                note: c.note,
                kind: (now ?? old)?.mode === "120000" ? "link" : undefined,
            });
        }
        changes.sort((a, b) => a.path.localeCompare(b.path));
        // Only disclose conflicts for paths that survived filtering.
        const keptPaths = new Set(changes.map((c) => c.path));
        conflicts = conflicts.filter((p) => keptPaths.has(p));

        // 5. What it left on a branch: the same files left out, and a start that is the folder's bytes compared with a
        // commit's as Git would store them.
        if (left.length && start.root) {
            for (const l of left) for (const p of [...l.files.keys()]) if (theirs.has(p) || inWorktree(p)) l.files.delete(p);
            const paths = [...new Set(left.flatMap((l) => [...l.files.keys()]))];
            const asIs = paths.length ? await this.storedAsIs(paths, deadline) : new Set<string>();
            const converted = paths.filter((p) => !asIs.has(p));
            if (converted.length) {
                const filtered = await nonByteComparable(start.root, converted, deadline);
                const plain = left.flatMap((l) => converted.filter((p) => !filtered.has(p) && l.files.has(p)).flatMap((p) => [l.files.get(p)!.old, l.files.get(p)!.now]))
                    .filter((e): e is Entry => !!e && (e.mode === "100644" || e.mode === "100755") && !syntheticBlobs.has(e.oid)).map((e) => e.oid);
                const loaded = plain.length ? await blobs(start.root, [...new Set(plain)], deadline, this.readEnv()) : new Map<string, Buffer>();
                for (const l of left) {
                    for (const p of converted) {
                        const f = l.files.get(p);
                        if (!f) continue;
                        // A filtered file: as the commits have it, which is Git's own account of it.
                        if (filtered.has(p)) {
                            if (sameEntry(f.under, f.now)) l.files.delete(p);
                            else l.files.set(p, { old: f.under, now: f.now });
                            continue;
                        }
                        const oldBuf = f.old && (syntheticBlobs.get(f.old.oid) ?? loaded.get(f.old.oid)), nowBuf = f.now && (syntheticBlobs.get(f.now.oid) ?? loaded.get(f.now.oid));
                        const o = f.old && oldBuf ? lf(f.old, oldBuf) : undefined, n = f.now && nowBuf ? lf(f.now, nowBuf) : undefined;
                        if (o && n && o.buf.equals(n.buf) && f.old!.mode === f.now!.mode) l.files.delete(p);
                        else l.files.set(p, { old: o?.entry ?? f.old, now: n?.entry ?? f.now });
                    }
                }
            }
            // The very change the folder shows for the file (a reset that kept the files, a file copied back from
            // the branch): said once, there.
            const inFolder = new Map(changes.map((c) => [c.path, c]));
            for (const l of left) {
                for (const [p, f] of l.files) {
                    const c = inFolder.get(p);
                    if (c && sameEntry(c.old, f.old) && sameEntry(c.now, f.now)) l.files.delete(p);
                }
            }
            left = left.filter((l) => l.files.size);
        }
        return { raws, changes, syntheticBlobs, aside, conflicts, ...(ambiguousReset ? { ambiguousReset: true } : {}), ...(unread ? { unread: true } : {}), left };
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

    private ensure() {
        if (this.saved) return;
        for (const path of [dirname(this.dir), this.dir, this.storage, join(this.storage, "objects")]) {
            mkdirSync(path, { recursive: true, mode: 0o700 });
            chmodSync(path, 0o700);
        }
        this.saved = true;
    }

    private persist(turn: SnapshotTurn) {
        this.turns.set(turn.id, turn);
        this.changed = undefined;
        try {
            this.ensure();
            appendFileSync(this.journal, JSON.stringify(turn) + "\n", { mode: 0o600 });
            chmodSync(this.journal, 0o600);
        } catch {
            this.failure = "Snapshot history could not be saved and may be lost when the session closes.";
        }
    }

    private env(): Record<string, string> {
        return { GIT_NO_REPLACE_OBJECTS: "1", GIT_INDEX_FILE: join(this.storage, "index"), GIT_OBJECT_DIRECTORY: join(this.storage, "objects") };
    }

    /** The ordinary runner clears inherited repository variables before applying these. */
    private run(args: string[], deadline: number, input?: string) {
        return git(this.root ?? this.cwd, ["-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false", "-c", "core.sharedRepository=0600", ...args], { privateEnv: this.env(), input, deadline });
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
            await this.open(id, prompt, await this.marks(await this.capture(false, wroteNothing(reached)), reached, true, at));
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
            if (!this.stopped) captured = await this.marks(await this.capture(false, wroteNothing(reached)), reached, true, at);
        }).then(() => captured);
    }

    /**
     * A capture ahead of the first prompt (as a window shows the session), for that prompt's to be this one, taken
     * again at once if the folder's watch saw nothing change (unchanged): the first capture of a session is a whole one,
     * and the prompt waits for it (0.44 s in a 100,000-file repository, against 5 ms for the next). Once a session.
     */
    warm(): Promise<void> | undefined {
        if (this.warmed || this.lastFast || this.active || this.stopped) return undefined;
        this.warmed = true;
        return this.record(async () => {
            if (!this.stopped && !this.lastFast && !this.active) await this.capture(false, true);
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
        this.listenForWarming();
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
            const captured = await this.marks(await this.capture(true, wroteNothing(reached)), reached, false, at);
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
        this.others = undefined;
        this.stopWarming?.();
        this.stopWarming = undefined;
        clearTimeout(this.warmTimer);
        await Promise.allSettled([...this.pending]);
        this.reader?.reader.close();
        if (this.watch) releaseWatch(this.watch);
        this.watch = undefined;
        this.dropCaptureCaches();
    }

    /** What only a capture reads, which none starts once stopped. */
    private dropCaptureCaches() {
        this.index = undefined;
        this.indexEntries = new Map();
        this.folders = undefined;
        this.scan = undefined;
    }

    /**
     * The last capture again, when nothing can have changed since: the turn wrote nothing (`quiet`: none of its tool
     * calls but read-only ones, nor a sub-agent's), and the folder's watch saw no change since that capture began. Events
     * arrive a moment after a change: a capture within a quarter of a second of the last isn't taken for one.
     */
    /** Once the folder's watch has what changed up to now (events arrive a moment after a change). */
    private settle(ending: boolean): Promise<void> {
        return this.watch ? this.watch.settle(eventWait(ending)) : new Promise((r) => setTimeout(r, eventWait(ending)));
    }

    private async unchanged(quiet: boolean, ending: boolean): Promise<TurnCapture | undefined> {
        const w = this.watch, last = this.lastFast;
        if (!quiet || !w?.healthy || !last || this.stopped) return undefined;
        // A turn's end waits a little longer (FSEvents, on a Mac, delivers later than inotify): no model waits on it.
        await this.settle(ending);
        this.settledAt = Date.now();
        if (!w.healthy || w.gen !== last.gen || Date.now() - last.at < 250) return undefined;
        const out = structuredClone(last.result);
        out.durationMs = 0;
        delete out.places;
        delete out.reflogs;
        delete out.reflog;
        delete out.since;
        delete out.worked;
        delete out.alsoHere;
        delete out.ownEdits;
        delete out.notOurs;
        delete out.edited;
        return out;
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
        this.stopWarming?.();
        this.stopWarming = undefined;
        clearTimeout(this.warmTimer);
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
        if (!merging && rebasing === undefined && root && this.hasReflogTracking(turn) && (turn.stuckAtStart || (read.moved && rebaseLeftOpen(read.moved)))) {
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
                await this.keep(changes, turn.start.root ?? this.root ?? this.cwd, Date.now() + END_BUDGET_MS, [...trees, turn.start.tree, turn.end?.tree].filter((t): t is string => !!t));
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
        if (to && stops.stuck && this.hasReflogTracking(turn)) turn.stuck = stops.stuck;
        // (HEAD elsewhere: another stop, on the same file or not.)
        const fresh = turn.stuck?.paths.filter((p) => turn.stuckAtStart?.head !== turn.stuck!.head || !turn.stuckAtStart.paths.includes(p)) ?? [];
        if (began && changes?.length && !(turn.merging && !turn.merging.unmerged.length && this.hasReflogTracking(turn))) captured.notes.push(fresh.length && turn.merging ? noteConflict(fresh) : NOTE_UNFINISHED_MERGE);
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
        const ignored = await git(turn.end.root ?? this.root ?? this.cwd, ["check-ignore", "-z", "--stdin"], { input: rest.join("\0") + "\0", deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
        // 1: none of them is ignored.
        return ignored.code === 1 && !ignored.cut && !ignored.out.length;
    }

    /**
     * What a turn changed, before and after, as this session's own objects. Files Git's index had as they were were
     * taken from the repository's objects (fromIndex): the ones the turn changed are copied in now, while the
     * repository still has them, so its diff doesn't depend on them later.
     */
    private async keep(changes: Change[], root: string, deadline: number, trees: string[] = []) {
        const borrowed = new Set<string>();
        const mine = (oid: string) => this.stored.has(oid) || this.unwritten.has(oid) || !!this.pack?.oids.has(oid);
        for (const c of changes) for (const e of [c.old, c.now]) if (e && e.mode !== "160000" && !mine(e.oid)) borrowed.add(e.oid);
        for (const t of trees) if (!mine(t)) borrowed.add(t);
        if (!borrowed.size) return;
        let missing = 0;
        let take = [...borrowed];
        // Many: one pack made by git from the repository's own objects, checked as it's indexed (a turn that changed
        // 12,000 files: three processes, not one read for every few files). Up to the size a file is read to (a bigger
        // one was only ever taken from the index, and isn't shown as a diff).
        if (borrowed.size > PACK_KEEP_FROM) {
            const sized = await git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: take.join("\n") + "\n", deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
            const found = new Set<string>();
            take = [];
            for (const line of sized.out.toString().split("\n")) {
                const [oid, type, size] = line.split(" ");
                if (!oid || (type !== "blob" && type !== "tree") || !borrowed.has(oid)) continue;
                found.add(oid);
                if (type === "tree" || Number(size) <= MAX_SNAPSHOT_BYTES) take.push(oid);
            }
            missing = borrowed.size - found.size;
            if (!take.length || (await this.packFrom(root, take, deadline).then(() => true, () => false))) {
                if (missing) throw new Error(`${missing} of this turn's file versions could not be kept; their diffs may be unavailable.`);
                return;
            }
        }
        // Else read and stored here, a batch at a time.
        const wanted = new Map(take.map((oid) => [oid, 0]));
        // A batch at a time, each well within what one read takes.
        const batches: string[][] = [[]];
        for (const [oid] of wanted) {
            if (batches.at(-1)!.length >= 64) batches.push([]);
            batches.at(-1)!.push(oid);
        }
        try {
            for (const batch of batches) {
                // Trees read on the way to what changed are known already; the rest from this session's reader.
                const found = new Map<string, { type: string; buf?: Buffer }>();
                const ask: string[] = [];
                for (const oid of batch) {
                    const tree = treeBodies.get(oid);
                    if (tree) found.set(oid, { type: "tree", buf: tree });
                    else ask.push(oid);
                }
                // A blob bigger than a file is read to comes without its bytes, and is left out (as above).
                if (ask.length) for (const [oid, o] of await this.withReader(root, deadline, (r) => r.readAll(ask, MAX_SNAPSHOT_BYTES))) found.set(oid, o);
                for (const oid of batch) {
                    const o = found.get(oid), type = o?.type;
                    if (type === "blob" && !o!.buf) continue;
                    // Its bytes, whatever the repository holds under that name.
                    if (!o?.buf || (type !== "blob" && type !== "tree") || objectId(type, o.buf, this.algo) !== oid) { missing++; continue; }
                    await this.store(o.buf, type, oid);
                }
            }
        } finally {
            await this.writeOut();
        }
        if (missing) throw new Error(`${missing} of this turn's file versions could not be kept; their diffs may be unavailable.`);
    }

    /**
     * `oids` from the repository's objects into this session's own, as one pack: `git pack-objects` writes it (no delta
     * search: it's done once), `index-pack` checks every object against its id as it indexes it, and its bytes count
     * toward the quota. Throws, leaving nothing behind, when any of that fails.
     */
    private async packFrom(root: string, oids: string[], deadline: number) {
        const folder = join(this.storage, "objects", "pack");
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await chmod(folder, 0o700);
        const tmp = join(folder, `keep-${randomBytes(6).toString("hex")}`);
        const tmpPack = `${tmp}.pack.tmp`, tmpIndex = `${tmp}.idx.tmp`;
        let reserved = 0;
        try {
            const proc = Bun.spawn(gitArgv(["-c", "pack.writeReverseIndex=false", "pack-objects", "-q", "--stdout", "--window=0", "--depth=0"]), {
                cwd: root, env: gitEnvironment({ privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }), stdin: new TextEncoder().encode(oids.join("\n") + "\n"), stdout: Bun.file(tmpPack), stderr: "ignore",
            });
            const timer = setTimeout(() => proc.kill(), Math.max(0, deadline - Date.now()));
            const code = await proc.exited.finally(() => clearTimeout(timer));
            if (code !== 0) throw new Error("git pack-objects failed");
            await chmod(tmpPack, 0o600);
            const { size } = await lstat(tmpPack);
            const hashBytes = this.algo === "sha1" ? 20 : 32;
            const bytes = size + oids.length * (hashBytes + 8) + 8 + 256 * 4 + 2 * hashBytes;
            this.reserve(bytes);
            reserved = bytes;
            const made = await this.run(["-c", "pack.writeReverseIndex=false", "index-pack", "--index-version=2", "-o", tmpIndex, tmpPack], deadline);
            if (made.code) throw new Error("Could not index the kept versions' pack.");
            const name = join(folder, `pack-${made.out.toString().trim().split(/\s+/).pop()}`);
            await chmod(tmpIndex, 0o600);
            await rename(tmpPack, `${name}.pack`);
            await rename(tmpIndex, `${name}.idx`);
        } catch (e) {
            await rm(tmpPack, { force: true }).catch(() => {});
            await rm(tmpIndex, { force: true }).catch(() => {});
            this.objectBytes! -= reserved;
            throw e;
        }
        for (const oid of oids) this.stored.set(oid, "pack");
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
        // At the end of a turn that's open: who else worked in the session's folder while it ran. Its snapshot sees what
        // they changed there as much as what the turn did.
        if (captured?.root && this.active && !this.stopped && this.others) {
            try {
                const all = [captured.root, ...this.worktrees.map((w) => w.path)];
                const here = this.others([this.cwd], this.active.startedAt, all, endedAt).get(this.cwd);
                const root = captured.root;
                const holder = holderOf([root, ...this.worktrees.filter((w) => w.path !== root).map((w) => w.path)]);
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
            const holder = holderOf([root, ...this.worktrees.filter((w) => w.path !== root).map((w) => w.path)]);
            captured.edited = [...reached.files].flatMap((p) => {
                const h = holder(p);
                return h?.folder === root ? [h.rel] : [];
            });
        }
        if (!captured?.root || this.stopped) return captured;
        // Record this folder's HEAD reflog offset at every capture (0 git spawns): gives exact turn boundaries.
        const ownReflog = await folderReflogMark(captured.root);
        if (ownReflog) captured.reflog = ownReflog;
        if (!this.worktreesListed) return captured;
        const deadline = Date.now() + 1500;
        // First: whatever changes after this counts as after it.
        const since = await this.clock();
        const root = captured.root;
        // At a turn's start, only that they're there: whether one moved is told at the end, for those it reached, by
        // when their files were written (movedSince). Many sessions in many worktrees of one repository would otherwise
        // each check and read every worktree at every turn's start. Checked and read now: the ones the turn that ends
        // here reached, and all of them when the clock couldn't be read.
        const lazy = whole && since !== undefined;
        const start = this.active?.start;
        const listed = this.worktrees;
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
                captured.worked = captured.worked.filter((p) => p.files !== 0 || p.commits || p.setAside || p.notes?.length || p.moved);            }
        }
        return captured;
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
        const root = this.root ?? this.cwd;
        return { entries, load: (oids) => blobs(root, oids, deadline, this.readEnv()) };
    }

    /** Now, on the file system's clock (a file's ctime just written), in nanoseconds: what changes after it is newer. */
    private async clock(): Promise<bigint | undefined> {
        try {
            this.ensure();
            const at = join(this.storage, "clock");
            // At once: on a busy machine each wait for the event loop's turn is what a turn's start costs.
            writeFileSync(at, "", { mode: 0o600 });
            return lstatSync(at, { bigint: true }).ctimeNs;
        } catch {
            return undefined;
        }
    }

    /** Scan once on reopen; failed captures' objects and temporary files count too. */
    private async measureStore(inTime: () => void) {
        if (this.objectBytes !== undefined) return;
        let bytes = 0;
        const stored = new Map<string, "loose" | "pack">();
        const objects = join(this.storage, "objects");
        const walk = async (dir: string) => {
            const names = await readdir(dir);
            inTime();
            const stats = await Promise.all(names.map((name) => lstat(join(dir, name))));
            for (let i = 0; i < names.length; i++) {
                const name = names[i]!, path = join(dir, name), st = stats[i]!;
                if (st.isDirectory()) { await walk(path); continue; }
                bytes += st.size;
                if (!st.isFile()) continue;
                if (dir !== objects && /^[0-9a-f]{2}$/.test(basename(dir)) && /^[0-9a-f]+$/.test(name)) stored.set(basename(dir) + name, "loose");
                // A pack counts once both of its files are there.
                if (basename(dir) === "pack" && name.endsWith(".idx") && names.includes(`${name.slice(0, -4)}.pack`)) {
                    for (const oid of packIndexOids(await readFile(path), this.algo === "sha1" ? 20 : 32)) stored.set(oid, "pack");
                }
            }
        };
        await walk(objects);
        inTime();
        this.objectBytes = bytes;
        this.stored = stored;
    }

    private async store(buf: Buffer, type: "blob" | "tree" = "blob", oid = blobId(buf, this.algo)): Promise<string> {
        const kept = this.stored.get(oid);
        if (kept) {
            const folder = join(this.storage, "objects", oid.slice(0, 2));
            const path = join(folder, oid.slice(2));
            if (kept === "loose" && !this.hardened.has(path)) {
                await chmod(folder, 0o700);
                await chmod(path, 0o600);
                this.hardened.add(path);
            }
            return oid;
        }
        if (this.unwritten.has(oid) || this.pack?.oids.has(oid)) return oid;
        // No Git filters or EOL conversion: precisely the object format used
        // by hash-object --no-filters, with a bounded read of the source file.
        this.unwritten.set(oid, { type, raw: buf });
        this.unwrittenBytes += buf.length;
        if (this.pack || this.unwritten.size >= PACK_FROM_OBJECTS || this.unwrittenBytes >= PACK_FROM_BYTES) this.intoPack();
        return oid;
    }

    private reserve(bytes: number) {
        const limit = this.options.maxStoreBytes ?? MAX_SNAPSHOT_STORE_BYTES;
        if (this.objectBytes! + bytes > limit) throw new Error("Snapshot storage limit reached (256 MiB per session by default).");
        this.objectBytes! += bytes;
    }

    /** What's waiting goes into the pack being made. */
    private intoPack() {
        // On disk it's this and its index: a line there for each object, and what each of the two has anyway.
        const hashBytes = this.algo === "sha1" ? 20 : 32;
        const whole = 12 + hashBytes + 8 + 256 * 4 + 2 * hashBytes;
        if (!this.pack) {
            this.reserve(whole);
            this.pack = { chunks: [], bytes: whole, oids: new Set() };
        }
        const pack = this.pack;
        for (const [oid, { type, raw }] of this.unwritten) {
            const entry = packEntry(type, raw);
            const size = entry[0]!.length + entry[1]!.length;
            this.reserve(size + hashBytes + 8);
            pack.chunks.push(...entry);
            pack.bytes += size + hashBytes + 8;
            pack.oids.add(oid);
            this.unwritten.delete(oid);
        }
        this.unwrittenBytes = 0;
    }

    /** Puts the pack in the object folder with its index, for git to find. */
    private async finishPack() {
        const pack = this.pack;
        this.pack = undefined;
        if (!pack) return;
        if (!pack.oids.size) { this.objectBytes! -= pack.bytes; return; }
        const header = Buffer.alloc(12);
        header.write("PACK");
        header.writeUInt32BE(2, 4);
        header.writeUInt32BE(pack.oids.size, 8);
        const hash = new Bun.CryptoHasher(this.algo);
        hash.update(header);
        for (const chunk of pack.chunks) hash.update(chunk);
        const digest = hash.digest() as Buffer;
        const folder = join(this.storage, "objects", "pack");
        const name = join(folder, `pack-${digest.toString("hex")}`);
        const tmp = `${name}.${randomBytes(4).toString("hex")}`;
        const tmpPack = `${tmp}.pack.tmp`, tmpIndex = `${tmp}.idx.tmp`;
        try {
            await mkdir(folder, { recursive: true, mode: 0o700 });
            await chmod(folder, 0o700);
            await writeFile(tmpPack, Buffer.concat([header, ...pack.chunks, digest]), { mode: 0o600 });
            // Its own deadline: what's read so far is worth keeping when the capture has run out of time.
            const made = await this.run(["-c", "pack.writeReverseIndex=false", "index-pack", "--index-version=2", "-o", tmpIndex, tmpPack], Date.now() + 10_000);
            if (made.code) throw new Error("Could not index the private snapshot pack.");
            // Git writes an index in place and leaves it readable by all: it gets its name whole and private, and last, since it's what says there's a pack.
            await chmod(tmpIndex, 0o600);
            await rename(tmpPack, `${name}.pack`);
            await rename(tmpIndex, `${name}.idx`);
        } catch (e) {
            await rm(tmpPack, { force: true }).catch(() => {});
            await rm(tmpIndex, { force: true }).catch(() => {});
            await rm(`${name}.pack`, { force: true }).catch(() => {});
            this.objectBytes! -= pack.bytes;
            throw e;
        }
        for (const oid of pack.oids) this.stored.set(oid, "pack");
    }

    private async writeLoose(oid: string, type: string, raw: Buffer) {
        const folder = join(this.storage, "objects", oid.slice(0, 2));
        const path = join(folder, oid.slice(2));
        const compressed = deflateSync(Buffer.concat([Buffer.from(`${type} ${raw.length}\0`), raw]), { level: 1 });
        this.reserve(compressed.length);
        const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
        if (compressed.length <= AT_ONCE_BYTES) {
            try {
                mkdirSync(folder, { recursive: true, mode: 0o700 });
                chmodSync(folder, 0o700);
                writeFileSync(tmp, compressed, { mode: 0o600 });
                renameSync(tmp, path);
            } catch (e) {
                try { rmSync(tmp, { force: true }); this.objectBytes! -= compressed.length; } catch {}
                throw e;
            }
            this.stored.set(oid, "loose");
            this.hardened.add(path);
            return;
        }
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await chmod(folder, 0o700);
        try {
            await writeFile(tmp, compressed, { mode: 0o600 });
            await rename(tmp, path);
        } catch (e) {
            // Only this unpublished temporary file is safe to remove without
            // tracing every retained tree. Keep its reservation if removal fails.
            await rm(tmp, { force: true }).then(() => { this.objectBytes! -= compressed.length; }).catch(() => {});
            throw e;
        }
        this.stored.set(oid, "loose");
        this.hardened.add(path);
    }

    /** Everything new, on disk: as a pack if it came to one, each in its own file if it's only a few. What's left over is let go. */
    private async writeOut() {
        try {
            if (this.pack) {
                // Over the limit partway: what fitted is kept, as it would be in files of their own.
                let over: unknown;
                try { this.intoPack(); } catch (e) { over = e; }
                await this.finishPack();
                if (over) throw over;
            }
            for (const [oid, { type, raw }] of this.unwritten) {
                await this.writeLoose(oid, type, raw);
                this.unwritten.delete(oid);
            }
        } finally {
            this.unwritten.clear();
            this.unwrittenBytes = 0;
        }
    }

    private async harden(trees: Set<string>) {
        await chmod(join(this.storage, "index"), 0o600).catch(() => {});
        for (const oid of trees) {
            // In a pack: private already (finishPack), and there's no file of its own to look for.
            if (this.stored.get(oid) === "pack") continue;
            const folder = join(this.storage, "objects", oid.slice(0, 2));
            const abs = join(folder, oid.slice(2));
            if (this.hardened.has(abs)) continue;
            try {
                await chmod(folder, 0o700);
                await chmod(abs, 0o600);
                this.hardened.add(abs);
            } catch (e) {
                // Git may have timed out before creating this planned tree.
                if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            }
        }
    }

    /** `where`, while what decides it is as it was: no folder on the way has gained or lost a .git, and none was replaced. */
    private located(): Located | undefined {
        const w = locations.get(this.cwd);
        if (!w) return undefined;
        for (let i = 0; i < w.paths.length; i++) if (stampAt(w.paths[i]!) !== w.stamps[i]) return void locations.delete(this.cwd);
        return w;
    }

    /**
     * Notes where git found the repository, with the stamps that would show it's moved: the folders from this one up
     * to its top (one becoming a repository of its own, or replaced) and what's at each one's .git. The index is where
     * the top's .git says (a folder: in it; a file: in the folder it names), as git finds it; asked of git otherwise.
     */
    private locate(root: string, algo: "sha1" | "sha256") {
        const paths: string[] = [];
        for (let dir = resolve(this.cwd); ; dir = dirname(dir)) {
            paths.push(dir, join(dir, ".git"));
            if (dir === root || dirname(dir) === dir || !dir.startsWith(root)) break;
        }
        let index: string | undefined;
        try {
            const dotGit = lstatSync(join(root, ".git"));
            if (dotGit.isDirectory()) index = join(root, ".git", "index");
            else if (dotGit.isFile()) {
                // Not waiting on a pipe put there since (this runs on the server's only thread for JavaScript).
                const file = readRegularSync(join(root, ".git"), 64 * 1024)?.buf;
                const named = file && /^gitdir: (.+)\n?$/.exec(file.toString("utf-8"))?.[1];
                if (named) index = join(resolve(root, named), "index");
            }
        } catch {
            index = undefined;
        }
        const where: Located = { root, algo, index, paths, stamps: paths.map(stampAt) };
        if (locations.size >= 256) locations.delete(locations.keys().next().value!);
        locations.set(this.cwd, where);
        return where;
    }

    /**
     * Of `paths` (files as Git's index has them), the ones Git stores as they are: no attribute converts them
     * (check-attr) and core.autocrlf doesn't; in a partial clone, only ones whose objects are there (asked of the
     * index's entries in the capture, `blobs`). A chunk at a time, each kept as it's known (storedAsIsIn), so a
     * first capture of a large repository that runs out of time leaves the next one less to do.
     */
    private async storedAsIs(paths: string[], deadline: number, oids?: Map<string, string>): Promise<Set<string>> {
        const out = new Set<string>();
        const env = { GIT_NO_REPLACE_OBJECTS: "1" };
        const config = await git(this.root!, ["config", "-z", "--get-regexp", "^(core\\.autocrlf|extensions\\.partialclone)$"], { deadline, privateEnv: env });
        // Exit 1: neither is set.
        if (config.code > 1 || config.cut) return out;
        const set = new Map(config.out.toString("utf-8").split("\0").filter(Boolean).map((rec) => {
            const nl = rec.indexOf("\n");
            return [rec.slice(0, nl < 0 ? rec.length : nl).toLowerCase(), nl < 0 ? "" : rec.slice(nl + 1).trim().toLowerCase()] as const;
        }));
        // Any autocrlf but false converts some text files (true, input), and which can't be told from the index.
        const crlf = set.get("core.autocrlf");
        if (crlf !== undefined && !["false", "no", "off", "0", ""].includes(crlf)) return out;
        const partial = set.has("extensions.partialclone");
        for (let at = 0; at < paths.length; at += INDEX_CHUNK) {
            if (Date.now() >= deadline) throw new Error("Snapshot exceeded its time budget (2 seconds by default).");
            const chunk = paths.slice(at, at + INDEX_CHUNK);
            const [attrs, present] = await Promise.all([
                git(this.root!, ["check-attr", "-z", "--stdin", "--all"], { input: chunk.join("\0") + "\0", deadline, privateEnv: env }),
                partial && oids ? git(this.root!, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: [...new Set(chunk.map((p) => oids.get(p)!))].join("\n") + "\n", deadline, privateEnv: env }) : undefined,
            ]);
            if (attrs.code || attrs.cut || present?.code || present?.cut) return out;
            const converted = new Set<string>();
            const fields = attrs.out.toString("utf-8").split("\0");
            for (let i = 0; i + 2 < fields.length; i += 3) if (CONVERTING.has(fields[i + 1]!) && fields[i + 2] !== "unset" && fields[i + 2] !== "unspecified") converted.add(fields[i]!);
            const there = present && new Set(present.out.toString().split("\n").filter((l) => l.endsWith(" blob")).map((l) => l.slice(0, l.indexOf(" "))));
            const known = storedAsIsIn(this.root!).paths;
            for (const p of chunk) {
                if (converted.has(p) || (there && oids && !there.has(oids.get(p)!))) continue;
                out.add(p);
                // True of the repository whatever becomes of this capture.
                known.add(p);
            }
        }
        return out;
    }

    /**
     * Of `files` (tracked, stat taken), those Git's index has as they are on disk, each with the blob it names: the
     * stat it recorded still matches (git-index.ts, to the nanosecond), no attribute or core.autocrlf makes Git store
     * anything but the file's bytes, and, in a partial clone, the object is there. The rest are read as any other file.
     */
    private async fromIndex(index: GitIndex, files: Seen[], deadline: number): Promise<Map<string, KnownFile>> {
        const out = new Map<string, KnownFile>();
        const env = { GIT_NO_REPLACE_OBJECTS: "1" };
        /** What the repository's config says about storing files as they are, once a file could be taken. */
        let config: Promise<{ converts: boolean; partial: boolean } | undefined> | undefined;
        const read = () => (config ??= git(this.root!, ["config", "-z", "--get-regexp", "^(core\\.autocrlf|extensions\\.partialclone)$"], { deadline, privateEnv: env }).then((r) => {
            // Exit 1: neither is set.
            if (r.code > 1 || r.cut) return undefined;
            const set = new Map(r.out.toString("utf-8").split("\0").filter(Boolean).map((rec) => {
                const nl = rec.indexOf("\n");
                return [rec.slice(0, nl < 0 ? rec.length : nl).toLowerCase(), nl < 0 ? "" : rec.slice(nl + 1).trim().toLowerCase()] as const;
            }));
            // Any autocrlf but false converts some text files (true, input), and which can't be told from the index.
            const crlf = set.get("core.autocrlf");
            return { converts: crlf !== undefined && !["false", "no", "off", "0", ""].includes(crlf), partial: set.has("extensions.partialclone") };
        }));
        // A chunk at a time, each kept as soon as it's known: a first capture of a large repository that runs out of
        // time leaves the next one less to do, rather than all of it again.
        const pace = new Pace();
        for (let at = 0; at < files.length && Date.now() < deadline; at += INDEX_CHUNK) {
            const clean: (Seen & { oid: string })[] = [];
            for (const f of files.slice(at, at + INDEX_CHUNK)) {
                if (pace.due) await pace.rest();
                let big;
                try { big = lstatSync(`${this.root}/${f.path}`, { bigint: true, throwIfNoEntry: false }); } catch { continue; }
                // The same file the scan saw (else it changed meanwhile, and is read), as the index recorded it.
                if (!big || Number(big.ino) !== f.st.ino || Number(big.size) !== f.st.size) continue;
                const oid = cleanBlob(index, f.path, big);
                if (oid) clean.push({ ...f, oid });
            }
            if (!clean.length) continue;
            const cfg = await read();
            if (!cfg || cfg.converts) return out;
            const [attrs, present] = await Promise.all([
                git(this.root!, ["check-attr", "-z", "--stdin", "--all"], { input: clean.map((f) => f.path).join("\0") + "\0", deadline, privateEnv: env }),
                cfg.partial ? git(this.root!, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: [...new Set(clean.map((f) => f.oid))].join("\n") + "\n", deadline, privateEnv: env }) : undefined,
            ]);
            if (attrs.code || attrs.cut || present?.code || present?.cut) return out;
            const converted = new Set<string>();
            const fields = attrs.out.toString("utf-8").split("\0");
            for (let i = 0; i + 2 < fields.length; i += 3) if (CONVERTING.has(fields[i + 1]!) && fields[i + 2] !== "unset" && fields[i + 2] !== "unspecified") converted.add(fields[i]!);
            const there = present && new Set(present.out.toString().split("\n").filter((l) => l.endsWith(" blob")).map((l) => l.slice(0, l.indexOf(" "))));
            for (const f of clean) {
                if (converted.has(f.path) || (there && !there.has(f.oid))) continue;
                const mode = f.st.kind === KIND.link ? "120000" : f.st.mode & 0o100 ? "100755" : "100644";
                const file: KnownFile = { path: f.path, stamp: stampOf(f.st), entry: { mode, oid: f.oid, size: f.st.size }, borrowed: true };
                // True of the repository whatever becomes of this capture.
                this.known.set(f.path, file);
                out.set(f.path, file);
            }
        }
        return out;
    }

    /** The index at `path`, parsed again only when it's been rewritten. */
    private async readIndex(path: string): Promise<GitIndex | undefined> {
        const st = await lstat(path, { bigint: true }).catch(() => undefined);
        if (!st?.isFile()) return undefined;
        const stamp = `${path}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        if (this.index?.stamp === stamp) return this.index.parsed;
        let buf: Buffer | undefined;
        const f = await open(path, INDEX_OPEN).catch(() => undefined);
        try {
            if (f && (await f.stat()).isFile()) buf = await f.readFile();
        } catch {
            buf = undefined;
        } finally {
            await f?.close().catch(() => {});
        }
        const parsed = buf && await parseIndex(buf, this.algo === "sha1" ? 20 : 32, st.mtimeNs);
        this.index = parsed ? { stamp, parsed } : undefined;
        return parsed;
    }

    /**
     * `ending`: a turn's end, which no model waits on, has longer (END_BUDGET_MS) than a start (2 s): a turn that
     * changed thousands of files is still read whole, rather than marked incomplete and its diff lost.
     */
    /**
     * A capture from the last one from Git's index (captureIndexed), looking only at the paths the folder's watch saw
     * change since (and what Git's index or that capture had under them): each stat'ed, the untracked ones asked of git
     * (ls-files, for what's ignored), what differs read, and the last tree edited along those paths (editTrees). False,
     * having changed nothing, wherever that can't be told for sure: Git's index records something else, an ignore or
     * attributes file or Git's config changed, the watch missed something or saw too much, or it's been a while
     * (NARROW_MAX, NARROW_FULL_EVERY_MS). The whole folder is looked at then.
     */
    private async captureNarrowed(result: TurnCapture, read: KnownFile[], indexPath: string, deadline: number, inTime: () => void, ending: boolean, given?: { paths: string[]; gen: number; dirty: ReadonlySet<string>; moved?: ReadonlySet<string> }): Promise<boolean> {
        const base = this.indexedBase, w = this.watch, root = this.root!;
        if (!base || !w?.healthy || base.watch !== w || (!given && base.fullMs < (this.options.narrowFromMs ?? NARROW_FROM_MS))) return false;
        if (base.narrowed >= NARROW_MAX || Date.now() - base.fullAt > NARROW_FULL_EVERY_MS) return false;
        if (this.lastTree !== base.tree || !msTimesExact(indexPath)) return false;
        const stamped = lstatSync(indexPath, { throwIfNoEntry: false });
        if (!stamped) return false;
        // Git's index written since: still the base, if what it records is the same (scanIndexPaths says).
        const indexStamp = stampKey(stamped), rewritten = indexStamp !== base.indexStamp;
        if (ignoreKeyOf(root, indexPath) !== base.ignoreKey || (await this.converts(root, indexPath, base.attributes, deadline))) return false;
        // Events arrive a moment after a change (unchanged waits the same). Not for what `git status` said: its count was
        // taken before it looked, so whatever's yet to come in is looked at next time.
        if (!given && Date.now() - this.settledAt > 10) await this.settle(ending);
        inTime();
        if (!w.healthy) return false;
        // Given (a first capture from what `git status` said): as of when it began, so what changed since is looked at next.
        const gen = given ? given.gen : w.gen, genAt = Date.now();
        const seen = given ? given.paths : w.changedSince(base.gen);
        if (!seen || seen.length > NARROW_MAX_PATHS) return false;
        // What changes inside another worktree or a nested repository isn't captured here.
        const nested = new Set([...this.nested].map((p) => p.replace(/\/$/, "")));
        for (const d of base.differs.values()) if (d.kind === KIND.dir) nested.add(d.path.replace(/\/$/, ""));
        // A change inside a repository's Git dir is one of the folder holding it (a repository made, or changed, there).
        const changing = new Set<string>();
        for (const p of seen) {
            const at = p.endsWith("/.git") ? p.length - 5 : p.indexOf("/.git/");
            changing.add(at > 0 ? p.slice(0, at) : p);
        }
        const hashBytes = this.algo === "sha1" ? 20 : 32;
        // Git's index written since: what it records now. Something else (staged, committed), the paths whose entries
        // differ are looked at too, as the trees Git worked out for both say (their cache-trees); without both, everything.
        let contentKey = base.contentKey, cacheRoot = base.cacheRoot;
        /** Paths whose entries in Git's index changed: as the last tree has them, they're the old entries. */
        const moved = new Set<string>(given?.moved);
        /** What to look up in Git's index for `changed` (and what the last capture had under them). */
        const wantedFor = (changed: string[]) => {
            const changedSet = new Set(changed), wanted = new Set(changed);
            for (const p of [...base.differs.keys(), ...base.gone, ...Object.keys(base.skipped)]) if (underAny(p.replace(/\/$/, ""), changedSet)) wanted.add(p);
            return wanted;
        };
        /** Read with the index's new version: the lookup too, when what it records is the same (it was only refreshed). */
        let early: { wanted: Set<string>; scan: Awaited<ReturnType<typeof scanIndexPaths>> } | undefined;
        if (rewritten) {
            const guess = [...changing].filter((p) => !underAny(p, nested));
            const wanted = guess.reduce((n, p) => n + p.length + 1, 0) > NARROW_MAX_ARG_BYTES ? new Set<string>() : wantedFor(guess);
            const now = await scanIndexPaths(root, indexPath, hashBytes, [...wanted], true, deadline);
            early = { wanted, scan: now };
            if (now.unusable || !now.contentKey) return false;
            if (now.contentKey !== base.contentKey) {
                if (!base.cacheRoot || !now.cacheRoot) return false;
                const entries = await git(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", base.cacheRoot, now.cacheRoot], { maxBytes: 1024 * 1024, deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
                if (entries.code || entries.cut) return false;
                for (const p of entries.out.toString("utf-8").split("\0")) if (p) { changing.add(p); moved.add(p); }
                if (changing.size > NARROW_MAX_PATHS) return false;
            }
            contentKey = now.contentKey;
            cacheRoot = now.cacheRoot;
        }
        const changed = [...changing].filter((p) => !underAny(p, nested));
        // What's ignored or how files are stored may have changed for paths that didn't.
        if (changed.some((p) => /(^|\/)\.git(ignore|attributes)$/.test(p))) return false;
        if (!changed.length) {
            Object.assign(result.skipped, base.skipped);
            if (base.skippedStamps) result.skippedStamps = pathMap(base.skippedStamps);
            result.tree = base.tree;
            result.incomplete = Object.keys(result.skipped).length > 0;
            Object.assign(base, { gen, indexStamp, contentKey, cacheRoot });
            this.narrowedCount++;
            this.rememberFast(gen, genAt, result);
            return true;
        }
        if (changed.reduce((n, p) => n + p.length + 1, 0) > NARROW_MAX_ARG_BYTES) return false;
        // What the last capture had under a changed path (a folder moved away names only itself) is looked at again.
        const wanted = wantedFor(changed);
        // As Git's index has them, first: most turns only change files it tracks, and those need no listing.
        const first = early && !moved.size && sameSet(early.wanted, wanted) ? early.scan : await scanIndexPaths(root, indexPath, hashBytes, [...wanted], true, deadline);
        // Written again meanwhile: everything.
        if (first.unusable || first.contentKey !== contentKey) return false;
        let states = first.states;
        // Untracked, as git lists them (not ignored, and what's in a folder that appeared): asked only of paths the index
        // hasn't, or that are folders now. Only the outermost: git lists a nested repository as one (its folder) only when
        // not asked about what's in it.
        const ask = first.states.filter((st) => (st.unknown && st.kind !== KIND.missing) || st.kind === KIND.dir).map((st) => st.path.replace(/\/$/, ""));
        let listed = new Set<string>();
        if (ask.length) {
            const askSet = new Set(ask);
            const outermost = [...askSet].filter((p) => !underAny(p, askSet));
            if (outermost.reduce((n, p) => n + p.length + 1, 0) > NARROW_MAX_ARG_BYTES) return false;
            const others = await git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...outermost], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" } });
            if (others.code || others.cut || others.err.trim()) return false;
            listed = new Set(others.out.toString("utf-8").split("\0").filter(Boolean));
            if (listed.size > NARROW_MAX_PATHS) return false;
            const more = [...listed].filter((p) => !wanted.has(p));
            if (more.length) {
                const second = await scanIndexPaths(root, indexPath, hashBytes, more, true, deadline);
                if (second.unusable || second.contentKey !== contentKey) return false;
                states = [...states, ...second.states];
            }
        }
        inTime();
        const differs = new Map(base.differs), gone = new Set(base.gone);
        const skipped = pathMap(base.skipped), skippedStamps = base.skippedStamps && pathMap(base.skippedStamps);
        const now: Differs[] = [], out: string[] = [], restore: { path: string; mode: string; oid: string }[] = [];
        for (const st of states) {
            const path = st.path;
            // What the last tree has here is something else than Git's index has now: put in, or taken out, whatever it is.
            const was = differs.get(path) ?? moved.has(path), wasGone = gone.has(path), wasSkipped = path in skipped;
            differs.delete(path);
            gone.delete(path);
            delete skipped[path];
            if (skippedStamps) delete skippedStamps[path];
            const d: Differs = { path, tracked: st.tracked, kind: st.kind, stamp: st.stamp, ...(st.special ? { special: st.special } : {}) };
            if (st.tracked) {
                // As Git's index has it: its entry back, where the last capture had changed it. Not one `git status` says
                // differs, whatever its stat says (written within the index's own second, say).
                if (st.clean && !given?.dirty.has(path)) { if (was || wasGone || wasSkipped) restore.push({ path, ...st.clean }); continue; }
                if (st.kind === KIND.missing && !st.special) { gone.add(path); out.push(path); continue; }
                differs.set(path, d);
                now.push(d);
            } else if (st.kind !== KIND.missing && listed.has(path)) {
                differs.set(path, d);
                now.push(d);
            } else if (was && !path.endsWith("/")) {
                // Untracked and gone (or ignored now): out of this session's copy of the index.
                out.push(path);
            }
        }
        Object.assign(result.skipped, skipped);
        if (skippedStamps) result.skippedStamps = skippedStamps;
        const lines = await this.applyDiffers(now, out, result, read, inTime, restore);
        try {
            result.tree = lines.length ? await this.editTrees(root, base.tree, lines, deadline) : base.tree;
        } catch (e) {
            // The edits didn't fit the last tree: the whole capture instead, from nothing this one found.
            if (Date.now() >= deadline) throw e;
            for (const p of Object.keys(result.skipped)) delete result.skipped[p];
            delete result.skippedStamps;
            this.indexedBase = undefined;
            return false;
        }
        this.lastTree = result.tree;
        result.incomplete = Object.keys(result.skipped).length > 0;
        Object.assign(base, {
            gen,
            indexStamp,
            contentKey,
            cacheRoot,
            differs,
            gone,
            tree: result.tree!,
            skipped: pathMap(result.skipped),
            skippedStamps: result.skippedStamps && pathMap(result.skippedStamps),
            narrowed: base.narrowed + 1,
        });
        this.narrowedCount++;
        this.rememberFast(gen, genAt, result);
        return true;
    }

    /**
     * What a capture from `git status` (captureFromStatus) needs before it runs, none of it the folder's files but its
     * attributes files (converts, which goes by what it found only while their stamps hold): read while the folder's
     * watch is set up. No attribute in the top folder's .gitattributes, Git's or the user's that stores other bytes than
     * a file's (git-lfs's, for one: what `git status` says couldn't be taken then); and Git's index, stamped before it's
     * read, with what it records (`index`, wanted once `git status` has said what differs: read alongside). Undefined
     * where `git status` isn't to be used.
     */
    private async statusPrep(indexPath: string, deadline: number): Promise<StatusPrep | undefined> {
        const root = this.root!;
        if (!msTimesExact(indexPath)) return undefined;
        // A small repository's whole capture is quicker here than starting git for it.
        if ((await indexEntries(indexPath)) < (this.options.statusFromEntries ?? STATUS_FROM_ENTRIES)) return undefined;
        const before = lstatSync(indexPath, { throwIfNoEntry: false });
        if (!before) return undefined;
        // Most repositories' attributes are all in the top folder's file, where it's kept (and taken again below). Asked
        // before the index is read: where they store other bytes (git-lfs's), that read would only be thrown away.
        // So are those its index listed last time (in folders below it too): where they store other bytes, `git status`
        // would only be thrown away, every capture.
        const top = lstatSync(join(root, ".gitattributes"), { throwIfNoEntry: false }) ? [".gitattributes"] : [];
        const known = [...new Set([...top, ...(attributesSeen.get(root) ?? [])])];
        if (await this.converts(root, indexPath, known, deadline)) return undefined;
        let indexDone = false;
        const refusedLast = indexRefused.has(root);
        const index = (async (): Promise<IndexPrep | undefined> => {
            const scan = await scanIndexPaths(root, indexPath, this.algo === "sha1" ? 20 : 32, [], true, deadline).catch(() => undefined);
            if (!scan || scan.unusable || !scan.contentKey || scan.specials !== 0) return undefined;
            let headTree: string | undefined;
            if (!scan.cacheRoot) {
                headTree = await this.headTree(root, deadline);
                if (!headTree) return undefined;
            } else if (!treesFound.has(scan.cacheRoot)) {
                const check = await git(root, ["cat-file", "--batch-check=%(objecttype)"], { input: `${scan.cacheRoot}\n`, privateEnv: this.readEnv(), deadline });
                if (check.code || check.cut || check.out.toString().trim() !== "tree") return undefined;
                if (treesFound.size >= 64) treesFound.delete(treesFound.values().next().value!);
                treesFound.add(scan.cacheRoot);
            }
            const attributes = scan.attributes ?? [];
            if (attributesSeen.size >= 64 && !attributesSeen.has(root)) attributesSeen.delete(attributesSeen.keys().next().value!);
            attributesSeen.set(root, attributes);
            if (await this.converts(root, indexPath, attributes, deadline)) return undefined;
            return { contentKey: scan.contentKey, ...(scan.cacheRoot ? { cacheRoot: scan.cacheRoot } : { headTree }), attributes };
        })();
        index.then(
            (ok) => {
                indexDone = true;
                indexRefused.delete(root);
                if (!ok) {
                    if (indexRefused.size >= 64) indexRefused.delete(indexRefused.values().next().value!);
                    indexRefused.add(root);
                }
            },
            () => (indexDone = true),
        );
        return { before, index, indexFirst: () => indexDone || refusedLast, ignoreKey: ignoreKeyOf(root, indexPath) };
    }

    /** HEAD's tree, as Git resolves it for `git status` (no replacement objects); undefined before the first commit. */
    private async headTree(root: string, deadline: number): Promise<string | undefined> {
        const r = await git(root, ["rev-parse", "--verify", "-q", "HEAD^{tree}"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
        const oid = r.out.toString().trim();
        return r.code || r.cut || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid) ? undefined : oid;
    }

    /**
     * A capture from what `git status` says differs from Git's index, on the tree Git last worked out for the index (its
     * cache-tree), or, something staged since, on HEAD's with what's staged put in from the index: what a later capture does with the watch's paths (captureNarrowed), with git's list instead. `git status`
     * is a process of its own, as the agents' are (on a busy machine it isn't queued behind every session's work here),
     * and it compares a hundred thousand files in less CPU than a scan here does. False, having kept nothing, where it
     * can't say plainly what's on disk: an entry it reports otherwise (a conflict, a submodule, assume-unchanged,
     * skip-worktree, intent-to-add), no tree worked out for the index nor a HEAD, the index or HEAD changed meanwhile, more than
     * NARROW_MAX_PATHS paths, or attributes that store other bytes than a file's. The whole capture is taken then, as it
     * is where `git status` can't be kept from running a program (statusGuard, asked just before it runs). What it needs
     * first, but the folder's files, is read while the folder's watch is set up (statusPrep, `prepared`).
     */
    private async captureFromStatus(result: TurnCapture, read: KnownFile[], indexPath: string, deadline: number, inTime: () => void, ending: boolean, prepared?: Promise<StatusPrep | undefined>): Promise<boolean> {
        const w = this.watch, root = this.root!;
        if (!w?.healthy) return false;
        const started = Date.now();
        const prep = await (prepared ?? this.statusPrep(indexPath, deadline));
        inTime();
        if (!prep || !w.healthy) return false;
        // The index read while the watch was set up, where it has been by now or refused last time: what it says refuses,
        // before git is started. (Otherwise side by side: the first capture in a repository whose attributes below its top
        // store other bytes starts a `git status` that's thrown away.)
        if (prep.indexFirst() && !(await prep.index)) return false;
        const guard = await statusGuard(root, this.algo, deadline);
        inTime();
        if (!guard) return false;
        // What changes from here on is looked at by the next capture.
        const gen = w.gen;
        // The tracked files as `git status` compares them, not writing the index (a refresh it would otherwise save), nor
        // looking into submodules (none, below), nor running a filter; and the untracked ones as git lists them, side by
        // side: `git status` lists them one after the other, and each half takes about as long.
        const [status, others] = await Promise.all([
            git(root, [...guard.args, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=no", "--no-renames", "--ignore-submodules=all"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: guard.env }),
            git(root, ["ls-files", "-z", "--others", "--exclude-standard"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }),
        ]);
        const index = await prep.index;
        inTime();
        // A folder that couldn't be read is a warning: that list can't say what's gone.
        if (status.code || status.cut || status.err.trim() || others.code || others.cut || others.err.trim() || !index) return false;
        // Git's index as it was before it was read: what `git status` compared with is what the tree was worked out for.
        const after = lstatSync(indexPath, { throwIfNoEntry: false });
        if (!after || stampKey(after) !== stampKey(prep.before)) return false;
        // Untracked (a nested repository's folder ends in a slash).
        const paths = others.out.toString("utf-8").split("\0").filter(Boolean).map((p) => p.replace(/\/$/, ""));
        const dirty = new Set<string>(), staged = new Set<string>();
        for (const record of status.out.toString("utf-8").split("\0")) {
            if (!record) continue;
            if (record.startsWith("1 ")) {
                // "1 XY sub mH mI mW hH hI path": what differs on disk from the index (Y); and what's staged (X), where
                // the base is HEAD's tree (the index's tree has it otherwise).
                const fields = record.split(" ");
                if (fields.length < 9 || fields[1]!.length !== 2) return false;
                const isStaged = !index.cacheRoot && fields[1]![0] !== ".", isDirty = fields[1]![1] !== ".";
                if (!isStaged && !isDirty) continue;
                const path = fields.slice(8).join(" ");
                paths.push(path);
                if (isDirty) dirty.add(path);
                if (isStaged) staged.add(path);
            } else return false;
        }
        if (paths.length > NARROW_MAX_PATHS) return false;
        const tree = index.cacheRoot ?? index.headTree;
        if (!tree) return false;
        // HEAD moved meanwhile (a soft reset leaves the index as it was): what's staged was against another tree.
        if (!index.cacheRoot && (await this.headTree(root, deadline)) !== index.headTree) return false;
        const base: NonNullable<TurnSnapshots["indexedBase"]> = {
            watch: w,
            gen,
            indexStamp: stampKey(prep.before),
            contentKey: index.contentKey,
            cacheRoot: index.cacheRoot,
            ignoreKey: prep.ignoreKey,
            attributes: index.attributes,
            differs: new Map(),
            gone: new Set(),
            tree,
            skipped: pathMap(),
            narrowed: 0,
            fullAt: Date.now(),
            fullMs: 0,
        };
        // Whatever this session's own index held is no base for the whole capture's next one (fromCacheTree).
        this.indexedBase = base;
        this.indexEntries = new Map();
        this.folders = undefined;
        this.scan = undefined;
        this.index = undefined;
        this.lastTree = tree;
        if (await this.captureNarrowed(result, read, indexPath, deadline, inTime, ending, { paths, gen, dirty, moved: staged })) {
            Object.assign(base, { narrowed: 0, fullMs: Date.now() - started });
            this.statusCount++;
            return true;
        }
        this.indexedBase = undefined;
        this.lastTree = undefined;
        return false;
    }

    /**
     * What a capture that finds nothing changed takes again (unchanged): this one, as of `gen`, the watch's count when
     * it looked (`at`). A turn's start right after the last one's end, with nothing changed between, is that end.
     */
    private rememberFast(gen: number, at: number, result: TurnCapture) {
        this.lastFast = result.tree && !result.notes.length && this.watch?.healthy ? { gen, at, result: structuredClone(result) } : undefined;
    }

    /**
     * A capture from Git's index (index-scan.ts): the index's own file, copied, with what differs from it (read, as any
     * capture reads a file) put in; git works out the trees, reusing the repository's for what didn't change, and the new
     * ones are moved into this session's objects through the quota. Nothing changed since the last one: its tree again.
     * False, having changed nothing, where it can't be used (a split or sparse index; attributes or core.autocrlf that
     * store other bytes than a file's; stat times that can't be compared): the whole capture is taken instead.
     */
    private async captureIndexed(result: TurnCapture, read: KnownFile[], listed: Buffer, indexPath: string, deadline: number, inTime: () => void, gen: number, early?: { stamp: string; scan: Promise<IndexScan> }): Promise<boolean> {
        const root = this.root!;
        if (!msTimesExact(indexPath)) return false;
        const untracked = listed.toString("utf-8").split("\0").filter(Boolean);
        const hashBytes = this.algo === "sha1" ? 20 : 32;
        const stamped = await lstat(indexPath).catch(() => undefined);
        if (!stamped) return false;
        const indexStamp = stampKey(stamped);
        // Whatever the last one found, this looks at everything.
        this.indexedBase = undefined;
        let scan: IndexScan;
        if (early && early.stamp === indexStamp) {
            // Read alongside the listing, and not written since: the untracked files' stats to add.
            scan = await early.scan;
            if (!scan.unusable && untracked.length) {
                const { kinds, stamps } = await statFiles(root, "untracked", [], untracked, deadline, inTime);
                untracked.forEach((path, i) => {
                    if (kinds[i] === KIND.missing) return;
                    scan.differs.push({ path, tracked: false, kind: kinds[i]!, stamp: kinds[i] === KIND.unreadable ? [] : Array.from(stamps.subarray(i * 6, i * 6 + 6)) });
                });
            }
        } else scan = await scanIndexFiles(root, indexPath, hashBytes, untracked, true, deadline);
        if (scan.unusable) return false;
        inTime();
        if (await this.converts(root, indexPath, [...scan.attributes, ...untracked.filter((p) => p === ".gitattributes" || p.endsWith("/.gitattributes"))], deadline)) return false;
        // What differs is as it was at the last capture: so is the tree.
        const key = `${indexStamp}\0${scan.gone.join("\0")}\0${JSON.stringify(scan.differs)}`;
        const last = this.lastIndexed;
        if (last && last.key === key && this.lastTree === last.tree) {
            Object.assign(result.skipped, last.skipped);
            if (last.skippedStamps) result.skippedStamps = pathMap(last.skippedStamps);
            result.tree = last.tree;
            result.incomplete = Object.keys(result.skipped).length > 0;
            await this.rememberIndexed(root, indexPath, gen, indexStamp, scan, result);
            return true;
        }
        const lines = await this.applyDiffers(scan.differs, scan.gone, result, read, inTime);
        if (!(await this.fromCacheTree(root, scan, lines, result, deadline))) await this.writeTrees(indexPath, lines, true, result, deadline, inTime);
        this.lastIndexed = { key, tree: result.tree, skipped: pathMap(result.skipped), skippedStamps: result.skippedStamps && pathMap(result.skippedStamps) };
        await this.rememberIndexed(root, indexPath, gen, indexStamp, scan, result);
        return true;
    }

    /**
     * The tree from the one Git last worked out for its index (its cache-tree, valid after a checkout or a commit),
     * edited along what differs (editTrees): no copy of the index to write, and no trees but those to make. False when
     * there's none, or git doesn't have every tree it names: the trees are worked out from a copy of the index then.
     */
    private async fromCacheTree(root: string, scan: IndexScan, lines: string[], result: TurnCapture, deadline: number): Promise<boolean> {
        const cached = scan.cacheTree;
        if (!cached) return false;
        if (!treesFound.has(cached.root)) {
            const check = await git(root, ["cat-file", "--batch-check=%(objecttype)"], { input: cached.trees.map((t) => `${t}\n`).join(""), privateEnv: this.readEnv(), deadline });
            if (check.code || check.cut || check.out.toString().split("\n").filter(Boolean).some((t) => t !== "tree")) return false;
            if (treesFound.size >= 64) treesFound.delete(treesFound.values().next().value!);
            treesFound.add(cached.root);
        }
        let tree: string;
        try {
            tree = lines.length ? await this.editTrees(root, cached.root, lines, deadline) : cached.root;
        } catch (e) {
            if (Date.now() >= deadline) throw e;
            return false;
        }
        // Whatever this session's own index held is no base for the whole capture's next one.
        this.indexEntries = new Map();
        this.folders = undefined;
        this.scan = undefined;
        this.index = undefined;
        this.lastTree = result.tree = tree;
        result.incomplete = Object.keys(result.skipped).length > 0;
        return true;
    }

    /** What a capture from Git's index found, for the next to look only at what changed since (captureNarrowed). */
    private async rememberIndexed(root: string, indexPath: string, gen: number, indexStamp: string, scan: IndexScan, result: TurnCapture) {
        this.indexedBase = this.watch?.healthy && gen >= 0 && !result.notes.length && scan.contentKey
            ? {
                watch: this.watch,
                gen,
                indexStamp,
                contentKey: scan.contentKey,
                cacheRoot: scan.cacheTree?.root,
                ignoreKey: ignoreKeyOf(root, indexPath),
                attributes: scan.attributes,
                differs: new Map(scan.differs.map((d) => [d.path, d])),
                gone: new Set(scan.gone),
                tree: result.tree!,
                skipped: pathMap(result.skipped),
                skippedStamps: result.skippedStamps && pathMap(result.skippedStamps),
                narrowed: 0,
                fullAt: Date.now(),
                fullMs: 0,
            }
            : undefined;
    }

    /**
     * What differs from Git's index (index-scan.ts), as lines for `update-index --index-info` on a copy of it: each
     * file read and stored (or known by its stamp), each left out with its reason in `result.skipped`, each gone taken
     * out. `restore`: entries to put back as the index records them (a file that differed and no longer does).
     */
    private async applyDiffers(differs: readonly Differs[], gone: readonly string[], result: TurnCapture, read: KnownFile[], inTime: () => void, restore: { path: string; mode: string; oid: string }[] = []): Promise<string[]> {
        const root = this.root!;
        const zero = "0".repeat(this.algo === "sha1" ? 40 : 64);
        const lines: string[] = [];
        /** Out of the copy: with any stages a conflict left, and whatever Git kept aside for it. */
        const remove = (path: string, special?: string) => {
            if (special === "entry") for (const stage of [1, 2, 3]) lines.push(`0 ${zero} ${stage}\t${path}\0`);
            lines.push(`0 ${zero}\t${path}\0`);
        };
        const put = (path: string, e: { mode: string; oid: string }, special?: string) => {
            if (special === "entry") for (const stage of [1, 2, 3]) lines.push(`0 ${zero} ${stage}\t${path}\0`);
            lines.push(`${e.mode} ${e.oid}\t${path}\0`);
        };
        const skip = (path: string, st: FileStat | undefined, reason: string) => {
            result.skipped[path] = reason;
            if (st) (result.skippedStamps ??= pathMap())[path] = stampOf(st).join(":");
        };
        for (const r of restore) put(r.path, r);
        for (const g of gone) {
            if (!safePath(g)) throw new Error("A repository path cannot be safely captured.");
            remove(g);
        }
        const toRead: (Seen & { special?: string; tracked: boolean })[] = [];
        for (const [i, d] of differs.entries()) {
            const path = d.path;
            if (!safePath(path.replace(/\/$/, ""))) throw new Error("A repository path cannot be safely captured.");
            const st: FileStat | undefined = d.stamp.length ? { kind: d.kind, dev: d.stamp[0]!, ino: d.stamp[1]!, mode: d.stamp[2]!, size: d.stamp[3]!, mtimeMs: d.stamp[4]!, ctimeMs: d.stamp[5]! } : undefined;
            if (d.kind === KIND.unreadable) {
                result.skipped[path] = "Unreadable path; not captured, change unknown.";
                if (d.tracked) remove(path, d.special);
                continue;
            }
            if (d.kind === KIND.missing) { if (d.tracked) remove(path, d.special); continue; }
            if (d.special === "gitlink") {
                // Not one of the repository's own worktrees, committed as though a submodule: a place of its own.
                if (d.kind === KIND.dir && !this.nested.has(path) && !hollow(join(root, path))) skip(path, st, NESTED);
                remove(path);
                continue;
            }
            if (d.kind === KIND.dir) {
                // A tracked file replaced by a directory is deleted; its new untracked children are entries of their own.
                if (d.tracked) { remove(path, d.special); continue; }
                if (this.nested.has(path)) continue;
                skip(path, st, NESTED);
                continue;
            }
            if (d.kind !== KIND.file && d.kind !== KIND.link) {
                skip(path, st, "Not a regular file.");
                if (d.tracked) remove(path, d.special);
                continue;
            }
            if (st!.size > MAX_SNAPSHOT_BYTES) {
                skip(path, st, "Over 10 MB; not captured, change unknown.");
                if (d.tracked) remove(path, d.special);
                continue;
            }
            const known = this.known.get(path);
            if (known && sameStamp(known.stamp, st!) && this.stored.has(known.entry.oid)) { put(path, known.entry, d.special); continue; }
            toRead.push({ path, st: st!, at: i, special: d.special, tracked: d.tracked });
        }
        for (let k = 0; k < toRead.length; k += READ_AT_ONCE) {
            const done = await Promise.allSettled(toRead.slice(k, k + READ_AT_ONCE).map(async ({ path, st, special, tracked }) => {
                const { buf, after } = await readChanged(join(root, path), st);
                if (!buf) { skip(path, st, "Unreadable, changed while being read, or over 10 MB; not captured."); if (tracked) remove(path, special); return; }
                inTime();
                if (!after || !sameStamp(stampOf(st), after)) { result.skipped[path] = "Changed while being read; not captured."; if (tracked) remove(path, special); return; }
                const mode = st.kind === KIND.link ? "120000" : st.mode & 0o100 ? "100755" : "100644", oid = blobId(buf, this.algo);
                const had = this.known.get(path);
                const same = had?.entry.oid === oid && had.entry.mode === mode && had.entry.size === buf.length;
                const file: KnownFile = same ? (sameStamp(had.stamp, st) ? had : { path: had.path, stamp: stampOf(st), entry: had.entry }) : { path, stamp: stampOf(st), entry: { mode, oid, size: buf.length } };
                await this.store(buf, "blob", file.entry.oid);
                read.push(file);
                put(path, file.entry, special);
            }));
            for (const d of done) if (d.status === "rejected") throw d.reason;
            if ((this.pack?.bytes ?? 0) >= PACK_MAX_BYTES) await this.finishPack();
        }
        return lines;
    }

    /**
     * `lines` into this session's copy of Git's index (made afresh from it first, with `fresh`), and the tree git works
     * out from it into `result`: what was read goes to disk with the trees git makes (adopt), in one pack when there are
     * many (git needs neither to work the trees out: --missing-ok).
     */
    private async writeTrees(indexPath: string, lines: string[], fresh: boolean, result: TurnCapture, deadline: number, inTime: () => void) {
        const root = this.root!;
        inTime();
        const index = join(this.storage, "index");
        if (fresh) {
            // Opened as the scan opened it: a pipe put there since is no index (a copy would wait on it for good).
            const f = await open(indexPath, INDEX_OPEN);
            try {
                if (!(await f.stat()).isFile()) throw new Error("Could not read Git's index.");
                await writeFile(index, await f.readFile(), { mode: 0o600 });
            } finally {
                await f.close().catch(() => {});
            }
            await chmod(index, 0o600);
            // Whatever this session's own index held is gone: the whole capture starts afresh if it's taken next.
            this.indexEntries = new Map();
            this.folders = undefined;
            this.scan = undefined;
            this.index = undefined;
        }
        const made = join(this.storage, `trees-${randomBytes(6).toString("hex")}`);
        await mkdir(made, { mode: 0o700 });
        try {
            const env = { GIT_NO_REPLACE_OBJECTS: "1", GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: made, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates([join(this.storage, "objects"), objectsOf(indexPath)]) };
            const config = ["-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false", "-c", "core.sharedRepository=0600", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
            if (lines.length) {
                const update = await git(root, [...config, "update-index", "-z", "--index-info"], { input: lines.join(""), privateEnv: env, deadline });
                if (update.code || update.cut) throw new Error("Could not update the private snapshot index.");
            }
            const tree = await git(root, [...config, "write-tree", "--missing-ok"], { privateEnv: env, deadline });
            const oid = tree.out.toString().trim();
            if (tree.code || !OID.test(oid)) throw new Error("Could not write the private snapshot tree.");
            // The trees git made: this session's own objects, through the quota.
            await this.adopt(made);
            this.lastTree = oid;
            result.tree = oid;
        } finally {
            await rm(made, { recursive: true, force: true }).catch(() => {});
        }
        result.incomplete = Object.keys(result.skipped).length > 0;
    }

    /**
     * `base` with what `lines` (as for update-index --index-info) put in or take out: only the trees on the way to
     * those paths read (this session's objects or the repository's) and made again (tree-edit.ts), into this
     * session's objects through the quota.
     */
    private async editTrees(root: string, base: string, lines: string[], deadline: number): Promise<string> {
        const edits = new Map<string, TreeEdit>();
        for (const line of lines) {
            const tab = line.indexOf("\t");
            const meta = line.slice(0, tab).split(" "), path = line.slice(tab + 1, -1);
            // A conflict's other stages are the index's only.
            if (meta.length !== 2) continue;
            edits.set(path, meta[0] === "0" ? null : { mode: meta[0]!, oid: meta[1]! });
        }
        const tree = await editTree(base, edits, this.algo === "sha1" ? 20 : 32, (oid) => this.readTree(root, oid, deadline), async (body) => {
            const oid = objectId("tree", body, this.algo);
            await this.store(body, "tree", oid);
            rememberTree(oid, body);
            return oid;
        });
        await this.writeOut();
        return tree;
    }

    /**
     * The trees git wrote into `fresh`, into this session's objects the way any capture stores them (store: through
     * the quota, as one pack when there are many), each checked against its id.
     */
    private async adopt(fresh: string) {
        for (const dir of await readdir(fresh).catch(() => [] as string[])) {
            if (!/^[0-9a-f]{2}$/.test(dir)) continue;
            for (const name of await readdir(join(fresh, dir))) {
                const oid = dir + name;
                if (this.stored.has(oid)) continue;
                const raw = inflateSync(await readFile(join(fresh, dir, name)));
                const nul = raw.indexOf(0);
                const [type] = raw.toString("latin1", 0, nul).split(" ");
                const bytes = raw.subarray(nul + 1);
                if ((type !== "tree" && type !== "blob") || objectId(type, bytes, this.algo) !== oid) throw new Error("Could not write the private snapshot tree.");
                await this.store(Buffer.from(bytes), type, oid);
            }
        }
        await this.writeOut();
    }

    /**
     * Whether Git may store some file as other bytes than it holds (an attribute that converts, or core.autocrlf), so
     * that what its index records can't be taken for it: the attributes files (the repository's, its info/attributes, the
     * user's) are read for one; asked again only when one of them, or a config file, changes.
     */
    private async converts(root: string, indexPath: string, attributes: string[], deadline: number): Promise<boolean> {
        const home = process.env.HOME ?? "";
        const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
        const common = commonDirOf(indexPath);
        const configs = [join(common, "config"), join(dirname(indexPath), "config.worktree"), join(home, ".gitconfig"), join(xdg, "git", "config"), "/etc/gitconfig"];
        const files = [...attributes.map((p) => join(root, p)), join(common, "info", "attributes"), join(xdg, "git", "attributes"), "/etc/gitattributes", "/usr/local/etc/gitattributes", "/opt/homebrew/etc/gitattributes"];
        const key = [...configs, ...files].map((f) => `${f}:${stampAt(f)}`).join("\0");
        const had = convertsByRoot.get(root);
        if (had?.key === key) return had.converts;
        let converts = false;
        let excludes: string | undefined;
        const config = await git(root, ["config", "-z", "--get-regexp", "^(core\\.autocrlf|core\\.attributesfile|core\\.excludesfile)$"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
        if (config.code > 1 || config.cut) converts = true;
        for (const rec of config.out.toString("utf-8").split("\0").filter(Boolean)) {
            const nl = rec.indexOf("\n");
            const name = rec.slice(0, nl < 0 ? rec.length : nl).toLowerCase(), value = nl < 0 ? "" : rec.slice(nl + 1).trim();
            if (name === "core.autocrlf" && !["false", "no", "off", "0", ""].includes(value.toLowerCase())) converts = true;
            if (name === "core.attributesfile" && value) files.push(value.startsWith("~/") ? join(home, value.slice(2)) : value);
            if (name === "core.excludesfile" && value) excludes = value.startsWith("~/") ? join(home, value.slice(2)) : value;
        }
        const own = new Set(files.slice(0, attributes.length + 1));
        for (const f of files) {
            if (converts) break;
            // The folder's and its Git dir's not through a link (Git doesn't follow a link to a .gitattributes either);
            // the user's as Git finds them. One that's there and can't be read as a file (a pipe), or that's too big to
            // read: no telling, so it may convert.
            const r = await readRegular(f, MAX_SNAPSHOT_BYTES, !own.has(f));
            if (r === null) continue;
            if (!r?.buf) { converts = true; break; }
            for (const line of r.buf.toString("utf-8").split("\n")) {
                const t = line.trim();
                if (!t || t.startsWith("#")) continue;
                // An attribute that converts, set (not unset with -, or ! for unspecified); or a macro defined with one.
                if (t.split(/\s+/).slice(1).some((tok) => !/^[-!]/.test(tok) && CONVERTING.has(tok.split("=")[0]!)) || (t.startsWith("[attr]") && /\b(text|eol|crlf|filter|ident|working-tree-encoding)\b/.test(t))) { converts = true; break; }
            }
        }
        if (convertsByRoot.size >= 256 && !convertsByRoot.has(root)) convertsByRoot.delete(convertsByRoot.keys().next().value!);
        convertsByRoot.set(root, { key, converts, excludes });
        return converts;
    }

    /**
     * The folder as it is now. A whole capture (no earlier one to look only at what changed since, captureNarrowed)
     * can take longer than a turn waits for one: a turn's own budget gone, it's given up for that turn (incomplete,
     * as one out of time is), but it goes on (up to WHOLE_BUDGET_MS) and the next one starts from it, rather than
     * looking at everything again and running out of time again. Captures wait for it; nothing else runs meanwhile.
     */
    private async capture(ending = false, quiet = false): Promise<TurnCapture | undefined> {
        const started = Date.now();
        const deadline = started + (this.options.budgetMs ?? this.options.turnBudgetMs ?? (ending ? END_BUDGET_MS : 2000));
        const late = (): TurnCapture => ({ incomplete: true, notes: ["Snapshot exceeded its time budget (2 seconds by default)."], skipped: pathMap(), durationMs: Date.now() - started, ...(this.root ? { root: this.root } : {}) });
        // One still going (a big repository on a busy machine): not waited for. A turn waiting the whole of its budget
        // for it, and the next turn for that, got no more than this.
        if (this.whole && !(await settlesBy(this.whole, Math.min(deadline, started + WHOLE_WAIT_MS)))) return late();
        if (this.indexedBase || this.options.budgetMs !== undefined) return this.captureBy(ending, quiet, deadline);
        const work = this.captureBy(ending, quiet, Math.max(deadline, started + WHOLE_BUDGET_MS));
        if (await settlesBy(work, deadline)) return work;
        const whole = (this.whole = work.then(() => undefined, () => undefined).finally(() => {
            if (this.whole === whole) this.whole = undefined;
        }));
        this.pending.add(whole);
        void whole.finally(() => this.pending.delete(whole));
        return late();
    }

    private async captureBy(ending: boolean, quiet: boolean, deadline: number): Promise<TurnCapture | undefined> {
        const same = await this.unchanged(quiet, ending);
        if (same) {
            // The worktrees as they are now all the same: the folder's watch doesn't see one made outside it (only Git's
            // own files change in it), and a turn takes one not listed as it began for one it made. No git while nothing
            // that decides them changed. Where git can't say, the list as it was.
            const listed = this.root && this.worktreesListed ? await worktreeListOf(this.root).get(this.root, deadline).catch(() => undefined) : undefined;
            if (listed && this.root) {
                this.worktrees = nearby(listed, this.root);
                this.nested = insideRoot(this.worktrees, this.root);
            }
            return same;
        }
        this.lookedCount++;
        let genAtStart: number | undefined;
        const started = Date.now();
        const result: TurnCapture = { incomplete: false, notes: [], skipped: pathMap(), durationMs: 0 };
        let plannedTrees = new Set<string>();
        let touched = false, planning = false, narrowed = false;
        /** What's been read; known once its objects are on disk. */
        const read: KnownFile[] = [];
        const inTime = () => {
            if (this.stopped) throw new Error("The snapshot session was closed.");
            if (Date.now() >= deadline) throw new Error("Snapshot exceeded its time budget (2 seconds by default).");
        };
        try {
            inTime();
            const metadataEnv = { GIT_NO_REPLACE_OBJECTS: "1" };
            // The repository and its object format, as git last said, while nothing on the way to it has changed;
            // else asked again.
            let where = this.located();
            if (!where) {
                const top = await git(this.cwd, ["rev-parse", "--show-toplevel", "--show-object-format"], { deadline, privateEnv: metadataEnv });
                if (top.code !== 0) return undefined;
                // The format is the last line: a folder's name can hold a newline.
                const asked = top.out.toString().replace(/\n$/, "");
                const cut = asked.lastIndexOf("\n");
                where = this.locate(asked.slice(0, cut), asked.slice(cut + 1).trim() === "sha256" ? "sha256" : "sha1");
            }
            this.root = where.root;
            this.known = knownIn(this.root);
            // The folder's watch (folder-watch.ts): taken once, again a while after one fails.
            if (this.watch && (this.watch.broken || this.watch.root !== this.root)) { releaseWatch(this.watch); this.watch = undefined; }
            if (!this.watch && Date.now() - this.watchTried > 5 * 60_000) {
                this.watchTried = Date.now();
                this.watch = acquireWatch(this.root, where.index ? dirname(where.index) : undefined);
            }
            this.algo = where.algo;
            // Started on its worker (it walks every folder): the folder's files are read from when it's up, so a change
            // can't come before it's watched. A first capture runs on past the turn's budget anyway. Meanwhile, what
            // Git's own files say: the repository's other worktrees in its folder (places of their own, turn-places.ts,
            // not contents left out), this session's store, and what a capture from `git status` needs first.
            const watching = this.watch && !this.watch.broken && (!this.watch.healthy || this.options.holdWatch) ? settlesBy(Promise.all([this.watch.ready, this.options.holdWatch]), deadline) : undefined;
            const prepared = where.index && !this.indexedBase && this.watch && !this.watch.broken ? this.statusPrep(where.index, deadline) : undefined;
            prepared?.catch(() => {});
            const [listed] = await Promise.all([
                worktreeListOf(this.root).get(this.root, deadline),
                (async () => {
                    this.ensure();
                    await this.measureStore(inTime);
                })(),
                watching,
            ]);
            genAtStart = this.watch?.healthy ? this.watch.gen : undefined;
            result.root = this.root;
            this.worktreesListed = listed !== undefined;
            this.worktrees = listed ? nearby(listed, this.root) : [];
            this.nested = insideRoot(this.worktrees, this.root);
            // Only what the folder's watch saw change since the last capture from Git's index, where that's enough.
            if (where.index && (await this.captureNarrowed(result, read, where.index, deadline, inTime, ending))) {
                narrowed = true;
                return result;
            }
            // Else from what `git status` says differs, where it can say: the first capture, and a refresh.
            if (where.index && (await this.captureFromStatus(result, read, where.index, deadline, inTime, ending, prepared))) {
                narrowed = true;
                return result;
            }
            // Untracked files as git lists them (it knows what's ignored); then the tracked ones, from Git's index read
            // after that, so nothing there before the listing slips between the two. Where the index is known, it's
            // read and its files stat'ed alongside the listing, and that's kept if it wasn't written in the meantime.
            let early: { stamp: string; scan: Promise<IndexScan> } | undefined;
            const knownIndex = where.index;
            if (knownIndex && msTimesExact(knownIndex)) {
                const st = await lstat(knownIndex).catch(() => undefined);
                if (st) {
                    early = { stamp: stampKey(st), scan: scanIndexFiles(this.root, knownIndex, where.algo === "sha1" ? 20 : 32, [], true, deadline) };
                    early.scan.catch(() => {});
                }
            }
            const [others, indexAt] = await Promise.all([
                git(this.root, ["ls-files", "-z", "--others", "--exclude-standard"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: metadataEnv }),
                where.index ? { code: 0, out: Buffer.from(where.index) } : git(this.root, ["rev-parse", "--git-path", "index"], { deadline, privateEnv: metadataEnv }),
            ]);
            if (others.code || others.cut) throw new Error("The repository file list is unavailable or exceeds the snapshot budget.");
            // ls-files can succeed while warning that an untracked directory
            // could not be opened. That list cannot establish deletions.
            if (others.err.trim()) throw new Error(`The repository file list is incomplete: ${redact(others.err.trim())}`);
            const indexPath = indexAt.code ? undefined : resolve(this.root, indexAt.out.toString().replace(/\n$/, ""));
            if (indexPath) where.index = indexPath;
            // Git's index as the base: what differs from it is read, and the rest is what it records, so nothing of the
            // files that haven't changed is held here (index-scan.ts). The whole capture below where that can't be.
            if (indexPath && (await this.captureIndexed(result, read, others.out, indexPath, deadline, inTime, genAtStart ?? -1, indexPath === knownIndex ? early : undefined))) {
                if (this.indexedBase) this.indexedBase.fullMs = Date.now() - started;
                return result;
            }
            this.indexedBase = undefined;
            const index = indexPath ? await this.readIndex(indexPath) : undefined;
            let tracked: string[], modeAt: (path: string) => string | undefined;
            /** What names the tracked list (statFiles): the index's stamp, or what git listed. */
            let listId: string;
            if (index) {
                listId = this.index!.stamp;
                tracked = index.paths;
                modeAt = (path) => modeOf(index, path);
            } else {
                // A split or sparse index: as git lists it.
                const listing = await git(this.root, ["ls-files", "-z", "--stage", "--cached"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: metadataEnv });
                if (listing.code || listing.cut) throw new Error("The repository file list is unavailable or exceeds the snapshot budget.");
                const modes = new Map<string, string>();
                for (const record of listing.out.toString("utf-8").split("\0")) {
                    if (!record) continue;
                    const staged = /^(\d{6}) [0-9a-f]+ \d\t/.exec(record);
                    if (!staged) throw new Error("Unrecognized repository file entry.");
                    modes.set(record.slice(staged[0].length), staged[1]!);
                }
                tracked = [...modes.keys()];
                modeAt = (path) => modes.get(path);
                // The same listing (paths, modes, ids and stages), the same list.
                listId = `ls:${listing.out.length}:${Bun.hash(listing.out).toString(36)}`;
            }
            const untracked = others.out.toString("utf-8").split("\0").filter((p) => p && modeAt(p) === undefined);
            let entries = new Map<string, Entry>();
            /** Where in the lists something was left out, or couldn't be read: looked at again next time, whatever its stat. */
            const recheck: number[] = [];
            const skip = (path: string, st: FileStat, reason: string, at: number) => {
                recheck.push(at);
                result.skipped[path] = reason;
                (result.skippedStamps ??= pathMap())[path] = stampOf(st).join(":");
            };
            /** Tracked files not known by this stamp: Git's index may already have them. */
            const candidates: Seen[] = [];
            const toRead: Seen[] = [];
            /** Files as Git's index has them, whose attributes are yet to be asked about. */
            const unverified: (Seen & { entry: Entry })[] = [];
            const root = this.root;
            const msExact = index ? msTimesExact(indexPath!) : false;
            const asIs = storedAsIsIn(root);
            const trackedId = `${root}\0${listId}`;
            const { kinds, stamps } = await statFiles(root, trackedId, tracked, untracked, deadline, inTime);
            inTime();
            const n = tracked.length + untracked.length;
            const pathAt = (i: number) => (i < tracked.length ? tracked[i]! : untracked[i - tracked.length]!);
            // What's known to be stored as it is holds while the attributes files are as they were.
            const attrs: string[] = [infoAttributes(indexPath)];
            for (let i = 0; i < n; i++) {
                const p = pathAt(i);
                if (p === ".gitattributes" || p.endsWith("/.gitattributes")) attrs.push(`${p}:${kinds[i]}:${stamps.subarray(i * 6, i * 6 + 6).join(":")}`);
            }
            const attrsKey = attrs.join("\0");
            if (asIs.attrs !== attrsKey) {
                asIs.paths.clear();
                asIs.attrs = attrsKey;
            }
            // The same lists as the last capture's: only paths whose stat moved since, or that it left out, are looked
            // at; the rest are as it found them (its entries and omissions). Unchanged, that's no more than comparing
            // two arrays.
            const last = this.scan;
            let only: number[] | undefined;
            if (last && this.lastTree && last.trackedId === trackedId && last.kinds.length === n && sameList(last.untracked, untracked)) {
                only = [...last.recheck];
                const was = last.stamps;
                for (let i = 0; i < n; i++) {
                    const o = i * 6;
                    if (kinds[i] !== last.kinds[i] || stamps[o] !== was[o] || stamps[o + 1] !== was[o + 1] || stamps[o + 2] !== was[o + 2] || stamps[o + 3] !== was[o + 3] || stamps[o + 4] !== was[o + 4] || stamps[o + 5] !== was[o + 5]) only.push(i);
                }
                only = [...new Set(only)];
                entries = only.length ? new Map(this.indexEntries) : this.indexEntries;
                Object.assign(result.skipped, last.skipped);
                if (last.skippedStamps) result.skippedStamps = pathMap(last.skippedStamps);
            }
            const pace = new Pace();
            for (let k = 0, count = only ? only.length : n; k < count; k++) {
                if ((k & 1023) === 1023) {
                    inTime();
                    if (pace.due) await pace.rest();
                }
                const i = only ? only[k]! : k;
                const isTracked = i < tracked.length;
                const path = pathAt(i);
                if (only) {
                    entries.delete(path);
                    delete result.skipped[path];
                    if (result.skippedStamps) delete result.skippedStamps[path];
                }
                const known = this.known.get(path);
                if (!known && !safePath(path)) throw new Error("A repository path cannot be safely captured.");
                const kind = kinds[i]!, o = i * 6;
                // Snapshots must distinguish deletion from a path they cannot read.
                if (kind === KIND.unreadable) { result.skipped[path] = "Unreadable path; not captured, change unknown."; recheck.push(i); continue; }
                if (kind === KIND.missing) continue; // A tracked file deleted from disk.
                if (known && sameAt(known.stamp, stamps, o) && (known.borrowed || this.stored.has(known.entry.oid))) { entries.set(known.path, known.entry); continue; }
                const st = statAt(kinds, stamps, i);
                if (kind !== KIND.file && kind !== KIND.link) {
                    // A tracked file replaced by a directory is deleted; its new
                    // untracked children are separate entries, not a nested repo.
                    const mode = isTracked ? modeAt(path) : undefined;
                    if (kind === KIND.dir && mode !== undefined && mode !== "160000") continue;
                    if (kind === KIND.dir && this.nested.has(path)) continue;
                    if (kind === KIND.dir && mode === "160000" && hollow(join(this.root ?? this.cwd, path))) continue;
                    skip(path, st, kind === KIND.dir ? NESTED : "Not a regular file.", i);
                    continue;
                }
                // A file of any size can be taken from Git's index; one to read, only up to the limit.
                if (isTracked && index && msExact) {
                    // As Git last recorded it: its blob is the one the index names, once its attributes are known to
                    // store it as it is.
                    const oid = cleanBlobMs(index, path, { kind: kind === KIND.link ? "link" : "file", mode: st.mode, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
                    if (oid) {
                        const entry: Entry = { mode: kind === KIND.link ? "120000" : st.mode & 0o100 ? "100755" : "100644", oid, size: st.size };
                        if (asIs.paths.has(path)) entries.set(path, entry);
                        else unverified.push({ path, st, at: i, entry });
                        continue;
                    }
                } else if (isTracked && index) {
                    candidates.push({ path, st, at: i });
                    continue;
                }
                if (st.size > MAX_SNAPSHOT_BYTES) skip(path, st, "Over 10 MB; not captured, change unknown.", i);
                else toRead.push({ path, st, at: i });
            }
            // Ones whose attributes haven't been asked about yet: asked now, and known for this repository from then.
            if (unverified.length) {
                const stored = await this.storedAsIs(unverified.map((u) => u.path), deadline, new Map(unverified.map((u) => [u.path, u.entry.oid])));
                for (const u of unverified) {
                    if (stored.has(u.path)) {
                        asIs.paths.add(u.path);
                        entries.set(u.path, u.entry);
                    } else if (u.st.size > MAX_SNAPSHOT_BYTES) skip(u.path, u.st, "Over 10 MB; not captured, change unknown.", u.at);
                    else toRead.push(u);
                }
            }
            // Files as Git last recorded them have the blob its index names: taken from there, not read and hashed.
            if (candidates.length) {
                const taken = await this.fromIndex(index!, candidates, deadline);
                for (const c of candidates) {
                    const file = taken.get(c.path);
                    if (file) entries.set(c.path, file.entry);
                    else if (c.st.size > MAX_SNAPSHOT_BYTES) skip(c.path, c.st, "Over 10 MB; not captured, change unknown.", c.at);
                    else toRead.push(c);
                }
            }
            for (let k = 0; k < toRead.length; k += READ_AT_ONCE) {
                const done = await Promise.allSettled(toRead.slice(k, k + READ_AT_ONCE).map(async ({ path, st, at }) => {
                    const { buf, after } = await readChanged(join(root, path), st);
                    if (!buf) { skip(path, st, "Unreadable, changed while being read, or over 10 MB; not captured.", at); return; }
                    inTime();
                    if (!after || !sameStamp(stampOf(st), after)) { result.skipped[path] = "Changed while being read; not captured."; recheck.push(at); return; }
                    const mode = st.kind === KIND.link ? "120000" : st.mode & 0o100 ? "100755" : "100644", oid = blobId(buf, this.algo);
                    // The same as another session knows it: its strings are kept, not a copy of them.
                    const had = this.known.get(path);
                    const same = had?.entry.oid === oid && had.entry.mode === mode && had.entry.size === buf.length;
                    const stamp = stampOf(st);
                    const file: KnownFile = same ? (sameStamp(had.stamp, st) && !had.borrowed ? had : { path: had.path, stamp, entry: had.entry }) : { path, stamp, entry: { mode, oid, size: buf.length } };
                    await this.store(buf, "blob", file.entry.oid);
                    read.push(file);
                    entries.set(file.path, file.entry);
                }));
                for (const d of done) if (d.status === "rejected") throw d.reason;
                if ((this.pack?.bytes ?? 0) >= PACK_MAX_BYTES) await this.finishPack();
            }
            inTime();
            const updates: string[] = [];
            const changed: string[] = [];
            const compare = (path: string) => {
                const e = entries.get(path), was = this.indexEntries.get(path);
                if (!e) {
                    if (!was) return;
                    updates.push(`0 ${"0".repeat(this.algo === "sha1" ? 40 : 64)}\t${path}\0`);
                } else if (was?.oid !== e.oid || was.mode !== e.mode) updates.push(`${e.mode} ${e.oid}\t${path}\0`);
                else return;
                changed.push(path);
            };
            // Only what was looked at can differ from the last capture.
            if (only) for (const i of only) compare(pathAt(i));
            else {
                for (const path of this.indexEntries.keys()) if (!entries.has(path)) compare(path);
                for (const path of entries.keys()) compare(path);
            }
            // Nothing changed since the last one: it's the same tree.
            if (updates.length || !this.lastTree) {
                // The folders as the last capture left them, and what's changed since; or, the first time or after a
                // failure, all of them afresh.
                planning = true;
                const fresh = !this.folders || !this.lastTree;
                if (fresh) this.folders = folder();
                await placeFiles(this.folders!, fresh ? entries.keys() : changed, entries, inTime, pace);
                const planned = await treeObjects(this.folders!, this.algo, inTime, pace);
                plannedTrees = new Set(planned.objects.keys());
                for (const [oid, bytes] of planned.objects) {
                    inTime();
                    await this.store(bytes, "tree", oid);
                }
                await this.writeOut();
                // Reset only on first use/reopen or after a failed index update.
                // Afterwards update just changed paths; object/stat caches avoid rehashing.
                // From here the private index may not be what indexEntries says: a failure has it written afresh.
                touched = true;
                if (!this.indexEntries.size) {
                    const reset = await this.run(["read-tree", "--empty"], deadline);
                    if (reset.code) throw new Error("Could not initialize the private snapshot index.");
                }
                if (updates.length) {
                    const update = await this.run(["update-index", "-z", "--index-info"], deadline, updates.join(""));
                    if (update.code || update.cut) throw new Error("Could not update the private snapshot index.");
                }
                // Blobs taken from Git's index are in the repository's objects, not these.
                const tree = await this.run(["write-tree", "--missing-ok"], deadline);
                const oid = tree.out.toString().trim();
                if (tree.code || oid !== planned.root) throw new Error("Could not write the private snapshot tree.");
                this.lastTree = oid;
            }
            await this.writeOut();
            this.indexEntries = entries;
            this.scan = { trackedId, untracked, kinds, stamps, recheck, skipped: pathMap(result.skipped), skippedStamps: result.skippedStamps && pathMap(result.skippedStamps) };
            result.tree = this.lastTree;
            result.incomplete = Object.keys(result.skipped).length > 0;
        } catch (e) {
            result.incomplete = true;
            result.notes.push((e as Error).message);
            // Out of time before the private index was touched, it's still as the last capture left it: the next one
            // updates what changed, rather than writing all of it again (and running out of time again).
            if (touched) {
                this.indexEntries = new Map();
                this.lastTree = undefined;
                this.scan = undefined;
            }
            // Its folders may be partway between two captures: worked out afresh next time.
            if (planning) this.folders = undefined;
            // What it read in the time it had isn't read again next time.
            await this.writeOut().catch(() => {});
        } finally {
            for (const file of read) if (this.stored.has(file.entry.oid)) this.known.set(file.path, file);
            if (this.saved) {
                await this.harden(plannedTrees).catch(() => { result.incomplete = true; result.notes.push("Could not set snapshot storage permissions."); });
                await rm(join(this.storage, "index.lock"), { force: true }).catch(() => {});
            }
            if (result.tree && Date.now() > deadline) {
                delete result.tree;
                result.incomplete = true;
                result.notes.push("Snapshot exceeded its time budget while finalizing storage.");
            }
            result.durationMs = Date.now() - started;
            // What a capture that finds nothing changed takes again (unchanged). A narrowed one says as of when it looked.
            if (!narrowed) {
                if (genAtStart !== undefined) this.rememberFast(genAtStart, Date.now(), result);
                else this.lastFast = undefined;
            }
            // One that went on past stop (a whole capture: capture): what it kept is let go of too.
            if (this.stopped) this.dropCaptureCaches();
        }
        return result;
    }

    /**
     * The paths whose entries differ between two captured trees, each with both (git diff-tree, raw: no rename
     * detection, no blob read), so a turn's end reads what changed rather than both whole trees.
     */
    /**
     * While a turn runs, the trees on the way to what it changes are read ahead, a second after a change: at its end
     * they're known, and the capture the next prompt waits for edits them without asking git (on a busy machine, a
     * second or more for each). Only along the paths the watch saw change, at most WARM_MAX_PATHS of them.
     */
    private listenForWarming() {
        this.stopWarming?.();
        const w = this.watch;
        if (!w?.healthy) return;
        this.stopWarming = w.onChange(() => {
            if (this.warmTimer) return;
            this.warmTimer = setTimeout(() => {
                this.warmTimer = undefined;
                void this.warmTrees();
            }, 1000);
            this.warmTimer.unref?.();
        });
    }

    private async warmTrees() {
        const base = this.indexedBase, w = this.watch, root = this.root;
        if (this.warming || this.stopped || !this.active || !base || !w?.healthy || !root || base.watch !== w) return;
        const paths = w.changedSince(base.gen);
        if (!paths || paths.length > WARM_MAX_PATHS) return;
        this.warming = true;
        const hashBytes = this.algo === "sha1" ? 20 : 32;
        const deadline = Date.now() + 30_000;
        try {
            for (const path of paths) {
                let tree = base.tree;
                const parts = path.split("/");
                for (let i = 0; i < parts.length - 1 && !this.stopped; i++) {
                    const e = parseTree(await this.readTree(root, tree, deadline), hashBytes).get(Buffer.from(parts[i]!, "utf-8").toString("latin1"));
                    if (e?.mode !== "40000") break;
                    tree = e.oid.toString("hex");
                }
            }
        } catch {
            // Read again at the turn's end, as without this.
        } finally {
            this.warming = false;
        }
    }

    /**
     * A tree's bytes: known (treeBodies), or read by this session's `git cat-file` (ObjectReader), kept between captures (a
     * turn's end reads the trees of the folders it changed, most of them new to it) and let go of after a minute idle.
     */
    private async readTree(root: string, oid: string, deadline: number): Promise<Buffer> {
        const known = treeBodies.get(oid);
        if (known) return known;
        const body = await this.withReader(root, deadline, (r) => r.read(oid, "tree"));
        rememberTree(oid, body);
        return body;
    }

    /** `f` with this session's reader (started if there's none for `root`), after whatever it's reading already. */
    private async withReader<T>(root: string, deadline: number, f: (r: ObjectReader) => Promise<T>): Promise<T> {
        const env = this.readEnv();
        const key = `${root}\0${JSON.stringify(env)}`;
        let r = this.reader;
        if (!r || r.key !== key) {
            r?.reader.close();
            keepReaders(READERS_MAX - 1);
            const made: SessionReader = { key, reader: new ObjectReader(root, env, Date.now() + READER_MAX_MS), queue: Promise.resolve(), jobs: 0 };
            // However it's closed (let go, out of time, its own deadline, the session stopping), it's no longer open.
            made.reader.onClose = () => {
                clearTimeout(made.idle);
                openReaders.delete(made);
                if (this.reader === made) this.reader = undefined;
            };
            r = this.reader = made;
        }
        const mine = r;
        readerUsed(mine);
        mine.jobs++;
        clearTimeout(mine.idle);
        mine.reader.busy();
        const job = mine.queue.then(() => {
            if (Date.now() >= deadline) throw new Error("Snapshot exceeded its time budget (2 seconds by default).");
            let timer: ReturnType<typeof setTimeout> | undefined;
            return Promise.race([
                f(mine.reader),
                new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error("Snapshot exceeded its time budget (2 seconds by default).")), deadline - Date.now()))),
            ]).finally(() => clearTimeout(timer));
        });
        mine.queue = job.catch(() => undefined);
        try {
            return await job;
        } catch (e) {
            // Out of time or broken: what it was reading is unknown; the next read starts another.
            mine.reader.close();
            throw e;
        } finally {
            mine.jobs--;
            mine.readAt = Date.now();
            if (this.reader === mine && !mine.jobs) {
                mine.reader.idle();
                mine.idle = setTimeout(() => mine.reader.close(), READER_IDLE_MS);
                mine.idle.unref?.();
            }
            // Over the limit only while every reader was reading: back to it once they've been idle a moment.
            trimReaders();
        }
    }

    private async differ(start: TurnCapture, end: TurnCapture, deadline: number, trees?: Set<string>): Promise<Map<string, { old?: Entry; now?: Entry }>> {
        if (!start.tree || !end.tree) throw new Error("This turn has an incomplete snapshot with no tree.");
        // As `git diff-tree -r -t` says it, worked out here: only the folders whose trees differ are read, most of them
        // already known (the captures that made them: treeBodies). The trees of what didn't change may be the
        // repository's (captureIndexed): read, never written, from there too.
        const hashBytes = this.algo === "sha1" ? 20 : 32;
        const read = (oid: string) => this.readTree(start.root ?? this.cwd, oid, deadline);
        const out = new Map<string, { old?: Entry; now?: Entry }>();
        const entry = (e: { mode: string; oid: Buffer }): Entry => ({ mode: e.mode.padStart(6, "0"), oid: e.oid.toString("hex") });
        const walk = async (a: string | undefined, b: string | undefined, prefix: string): Promise<void> => {
            const was = a ? parseTree(await read(a), hashBytes) : new Map<string, { mode: string; oid: Buffer }>();
            const now = b ? parseTree(await read(b), hashBytes) : new Map<string, { mode: string; oid: Buffer }>();
            for (const name of new Set([...was.keys(), ...now.keys()])) {
                const x = was.get(name), y = now.get(name);
                if (x && y && x.mode === y.mode && x.oid.equals(y.oid)) continue;
                const path = prefix + Buffer.from(name, "latin1").toString("utf-8");
                if (!safePath(path)) throw new Error("Snapshot contains an unsafe repository path.");
                const xTree = x?.mode === "40000" ? x.oid.toString("hex") : undefined, yTree = y?.mode === "40000" ? y.oid.toString("hex") : undefined;
                // A folder on either side: its trees are on the way to what changed in it (a file that became one, or
                // the reverse, is that folder's files and the file, each on its own side).
                if (xTree || yTree) {
                    if (xTree) trees?.add(xTree);
                    if (yTree) trees?.add(yTree);
                    await walk(xTree, yTree, `${path}/`);
                }
                const xFile = x && !xTree ? x : undefined, yFile = y && !yTree ? y : undefined;
                if (xFile || yFile) out.set(path, { old: xFile && entry(xFile), now: yFile && entry(yFile) });
            }
        };
        try {
            await walk(start.tree, end.tree, "");
        } catch (e) {
            if ((e as Error).message === "Snapshot contains an unsafe repository path.") throw e;
            throw new Error("Snapshot objects are missing or unreadable; this turn is incomplete.");
        }
        return out;
    }

    /** This session's objects, with the repository's (when its index is known) to read what a capture took from it. */
    private readEnv(): Record<string, string> {
        const index = locations.get(this.cwd)?.index;
        return index ? { ...this.env(), GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates([objectsOf(index)]) } : this.env();
    }

    private async compare(turn: SnapshotTurn, deadline: number, trees?: Set<string>): Promise<Change[]> {
        if (!turn.end) return [];
        if (turn.start.tree && turn.start.tree === turn.end.tree && !Object.keys(turn.start.skipped).length && !Object.keys(turn.end.skipped).length) return [];
        const differs = await this.differ(turn.start, turn.end, deadline, trees);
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

    /** Each listed change's blob sizes, from this session's objects, for what a reply can carry (render). */
    private async sizes(changes: Change[], root: string, deadline: number) {
        const entries = changes.flatMap((c) => [c.old, c.now]).filter((e): e is Entry => !!e && e.mode !== "160000" && e.size === undefined);
        if (!entries.length) return;
        const r = await git(root, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], { input: [...new Set(entries.map((e) => e.oid))].join("\n") + "\n", privateEnv: this.readEnv(), deadline });
        const size = new Map<string, number>();
        for (const line of r.out.toString().split("\n")) {
            const [oid, n] = line.split(" ");
            if (oid && n && /^\d+$/.test(n)) size.set(oid, Number(n));
        }
        for (const e of entries) e.size = size.get(e.oid);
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
            if (!this.stopped && !this.active) captured = await this.capture(true, false);
        }).then(() => captured);
    }

    /** What differs between two captures of this repository, by repository-relative path; a side without the file has no entry. */
    between(a: TurnCapture, b: TurnCapture): Promise<Map<string, { old?: Entry; now?: Entry }>> {
        if (a.tree === b.tree) return Promise.resolve(new Map());
        return this.differ(a, b, Date.now() + 20_000);
    }

    /** Each of `paths`' entry in a capture's tree (none where it has no such file). */
    async entriesIn(c: TurnCapture, paths: string[]): Promise<Map<string, Entry | undefined>> {
        const out = new Map<string, Entry | undefined>();
        if (!c.tree) throw new Error("This capture has no tree.");
        const deadline = Date.now() + 20_000, hashBytes = this.algo === "sha1" ? 20 : 32;
        for (const path of paths) {
            let oid: string | undefined = c.tree, found: Entry | undefined;
            const parts = path.split("/");
            for (let i = 0; i < parts.length && oid; i++) {
                const e = parseTree(await this.readTree(c.root ?? this.cwd, oid, deadline), hashBytes).get(Buffer.from(parts[i]!, "utf-8").toString("latin1"));
                oid = undefined;
                if (!e) break;
                if (i < parts.length - 1) { if (e.mode === "40000") oid = e.oid.toString("hex"); }
                else if (e.mode !== "40000") found = { mode: e.mode.padStart(6, "0"), oid: e.oid.toString("hex") };
            }
            out.set(path, found);
        }
        return out;
    }

    /** A file version's bytes, from this session's objects or the repository's, checked against its id. */
    async blob(oid: string): Promise<Buffer> {
        const buf = await this.withReader(this.root ?? this.cwd, Date.now() + 30_000, (r) => r.read(oid, "blob"));
        if (objectId("blob", buf, oid.length === 64 ? "sha256" : "sha1") !== oid) throw new Error("Snapshot objects are missing or unreadable.");
        return buf;
    }

    /** These versions copied into this session's own objects, so they outlast the repository's (what a restore can be undone to). */
    async keepVersions(entries: Entry[]): Promise<void> {
        if (!entries.length) return;
        await this.keep(entries.map((now) => ({ path: "", change: "modified", now })), this.root ?? this.cwd, Date.now() + END_BUDGET_MS);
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
        await this.ensureLocated(deadline);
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
                await this.keepBlobs(entries, span.syntheticBlobs, turn.start.root ?? this.root ?? this.cwd, deadline);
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

    /** These versions in this session's own objects: `made` ones written, the rest copied from the repository's. Throws when one can't be. */
    private async keepBlobs(entries: readonly Entry[], made: ReadonlyMap<string, Buffer>, root: string, deadline: number) {
        this.ensure();
        await this.measureStore(() => {});
        try {
            for (const e of entries) {
                const buf = made.get(e.oid);
                if (buf) await this.store(buf, "blob", e.oid);
            }
            await this.keep(entries.filter((e) => !made.has(e.oid)).map((now) => ({ path: "", change: "modified" as const, now })), root, deadline);
        } finally {
            await this.writeOut();
        }
    }

    /**
     * A file the listed changes moved, as one: a file they only deleted and one they only added, paired as Git's
     * diff pairs them (renames.ts), the deleted one's last version the start of the added one's change. Only files
     * with one change in the folder: one with several pieces (changed between turns, or left on a branch) stays as
     * its pieces. Exact renames are told by their ids alone; the versions of the others are read only where there's
     * both a deleted and an added file left to compare, through this session's reader.
     */
    private async renamed(all: Listed[], root: string, made: ReadonlyMap<string, Buffer> | undefined, deadline: number): Promise<Listed[]> {
        const one = (f: Listed) => (!f.note && !f.from && f.pieces.length === 1 && !f.pieces[0]!.at ? f.pieces[0]! : undefined);
        const gone = all.filter((f) => one(f)?.old && !one(f)!.now), came = all.filter((f) => one(f)?.now && !one(f)!.old);
        if (!gone.length || !came.length) return all;
        const side = (f: Listed, e: Entry) => ({ path: f.path, mode: e.mode, oid: e.oid });
        const pairs = await pairRenames(gone.map((f) => side(f, f.pieces[0]!.old!)), came.map((f) => side(f, f.pieces[0]!.now!)), async (oids) => {
            const out = new Map<string, Buffer>();
            for (const oid of oids) if (made?.has(oid)) out.set(oid, made.get(oid)!);
            const rest = oids.filter((oid) => !out.has(oid));
            if (!rest.length) return out;
            // Not read (out of time, missing): what's drawn isn't kept, and is asked again the next time; and no more is read.
            if (Date.now() >= deadline) throw new Error(String(++this.unanswered));
            const read = await this.withReader(root, deadline, (r) => r.readAll(rest, MAX_DIFF_INPUT)).catch((e) => { this.unanswered++; throw e; });
            if (rest.some((oid) => !read.has(oid))) this.unanswered++;
            for (const [oid, o] of read) if (o.type === "blob" && o.buf) out.set(oid, o.buf);
            return out;
        });
        if (!pairs.size) return all;
        const taken = new Set<Listed>();
        const moved = new Map<Listed, Listed>();
        for (const [d, k] of pairs) {
            const to = came[d]!, was = gone[k]!;
            const a = was.pieces[0]!, b = to.pieces[0]!;
            const turns = a.turns || b.turns ? [...new Set([...(a.turns ?? []), ...(b.turns ?? [])])].sort((x, y) => x - y) : undefined;
            taken.add(was);
            moved.set(to, { path: to.path, from: was.path, pieces: [{ ...b, old: a.old, ...(turns ? { turns } : {}) }] });
        }
        return all.filter((f) => !taken.has(f)).map((f) => moved.get(f) ?? f);
    }

    /** A turn's answer as its view lists it: per file, the work it left on a branch (in the order it left it), then what's in the folder. */
    private turnListed(own: TurnOwn): Listed[] {
        const entry = (e?: Kept): Entry | undefined => (e ? { mode: e[0], oid: e[1] } : undefined);
        const by = new Map<string, Listed>();
        const at = (path: string) => {
            let l = by.get(path);
            if (!l) by.set(path, (l = { path, pieces: [] }));
            return l;
        };
        for (const l of own.left ?? []) for (const [path, f] of Object.entries(l.files)) at(path).pieces.push({ old: entry(f.o), now: entry(f.n), at: l.at, on: l.on ?? l.at.slice(0, 7) });
        for (const [path, f] of Object.entries(own.files)) {
            if (f.note) at(path).note = f.note;
            else at(path).pieces.push({ old: entry(f.o), now: entry(f.n), ...(f.r ? { raw: entry(f.r) } : {}) });
        }
        return [...by.values()].sort((a, b) => a.path.localeCompare(b.path));
    }

    /**
     * Turns' answers combined, in order: the session's view. Per file, from how the first turn that changed it found
     * it to how the last one left it, while each began where the one before left it. Where it didn't (something else
     * changed the file in between), the earlier turns' change is taken out of the version the later one began from,
     * by Git's own three-way merge (join), and the file's change runs from that to what the later one left. Where
     * that can't be done exactly the two stay apart, each as its turns recorded it: a file then has several pieces.
     * Nothing here reads the folder, a reflog or a commit: what happened between turns never changes the answer.
     */
    private async fold(parts: readonly { n: number; id?: number; files: Record<string, OwnFile>; left?: TurnOwn["left"]; over?: TurnOwn["over"] }[], deadline: number, made: Map<string, Buffer>): Promise<Listed[]> {
        const entry = (e?: Kept): Entry | undefined => (e ? { mode: e[0], oid: e[1] } : undefined);
        const files = new Map<string, { done: Piece[]; cur?: Piece; note?: string; between?: true }>();
        const add = async (n: number, path: string, f: OwnFile, on?: { at: string; on: string }) => {
            let st = files.get(path);
            if (!st) files.set(path, (st = { done: [] }));
            if (f.note) {
                st.note = f.note;
                return;
            }
            let old = entry(f.o), now = entry(f.n), raw = entry(f.r);
            const cur = st.cur;
            // A file shown as its commits have it (OwnFile.r), written again by a turn that left it as the folder has
            // it: that turn's versions without the line endings a checkout adds, so the two are told in one way.
            if (cur?.raw && !on && !raw) {
                const [flatOld, flatNow] = await Promise.all([this.flat(old, deadline, made), this.flat(now, deadline, made)]);
                if (flatNow !== now) raw = now;
                [old, now] = [flatOld, flatNow];
            }
            const next = (): Piece => ({ old, now, turns: [n], ...(on ?? {}), ...(raw ? { raw } : {}) });
            if (!cur) {
                st.cur = next();
                return;
            }
            // A turn's own two, what it left on a branch and what it left in the folder or on another branch, are apart by
            // where they are: joined, the one would be drawn where the other is.
            const same = cur.turns!.includes(n);
            const joined = same ? undefined : sameEntry(cur.now, old) ? { old: cur.old } : await this.join(cur.old, cur.now, old, deadline, made);
            if (!joined) {
                // Apart from another turn's change: something else changed the file between the two.
                if (!same) st.between = true;
                st.done.push(cur);
                st.cur = next();
                return;
            }
            st.cur = { old: joined.old, now, turns: [...cur.turns!, n], ...(on ?? {}), ...(raw ? { raw } : {}) };
        };
        // A file told once over several turns (TurnOwn.over) takes the place of what each of them said of it.
        const told = overridden(parts);
        for (const [i, part] of parts.entries()) {
            // (What they left of it on a branch too: a commit the rebase went on to replay is in the folder, not left.)
            const lefts = [...(part.left ?? []).map((l) => ({ ...l, files: Object.entries(l.files).filter(([path]) => !told.cut[i]?.has(path)) })), ...(told.by.has(i) ? (part.over!.left ?? []).map((l) => ({ ...l, files: Object.entries(l.files) })) : [])];
            for (const l of lefts) for (const [path, f] of l.files) await add(part.n, path, f, { at: l.at, on: l.on ?? l.at.slice(0, 7) });
            for (const [path, f] of Object.entries(part.files)) if (!told.cut[i]?.has(path)) await add(part.n, path, f);
            if (told.by.has(i)) for (const [path, f] of Object.entries(part.over!.files)) await add(part.n, path, f);
        }
        const out: Listed[] = [];
        for (const [path, st] of files) {
            // A change a later turn undid isn't one; a file left with none isn't listed, unless it couldn't be captured.
            const pieces = [...st.done, ...(st.cur ? [st.cur] : [])].filter((p) => !sameEntry(p.old, p.now));
            if (!pieces.length && !st.note) continue;
            out.push({ path, pieces, ...(pieces.length ? {} : { note: st.note }), ...(st.between && pieces.length > 1 ? { between: true as const } : {}) });
        }
        return out.sort((a, b) => a.path.localeCompare(b.path));
    }

    /** A version without the line endings a checkout adds (CRLF as LF), kept as a version of its own where that changes it. */
    private async flat(e: Entry | undefined, deadline: number, made: Map<string, Buffer>): Promise<Entry | undefined> {
        if (!e || (e.mode !== "100644" && e.mode !== "100755")) return e;
        const root = this.root ?? this.cwd;
        const buf = made.get(e.oid) ?? (await blobs(root, [e.oid], deadline, this.readEnv()).catch(() => undefined))?.get(e.oid);
        if (!buf || buf.length > MAX_DIFF_INPUT || textOf(buf) === undefined) return e;
        const flat = normalizeLf(buf);
        if (flat.equals(buf)) return e;
        const out: Entry = { mode: e.mode, oid: blobId(flat, e.oid.length === 64 ? "sha256" : "sha1") };
        if (!made.has(out.oid)) {
            made.set(out.oid, flat);
            await this.queued(async () => {
                if (!this.stopped) await this.keepBlobs([out], made, root, deadline).catch(() => undefined);
            });
        }
        return out;
    }

    /** What `git merge-file` made of three versions before, by their blob ids: a version's id, "-" (no file), or "x" (they don't join). */
    private joins?: Map<string, string>;
    /** How often Git couldn't say whether versions join: a view made meanwhile is made again the next time. */
    private unanswered = 0;

    /**
     * `other` (the version a later turn began from) without the change from `old` to `now` (what the turns before it
     * did to the file): the version the file's joined change starts from. Undefined when the two can't be joined
     * exactly: `git merge-file` reports a conflict, or its answer with the earlier change put back isn't `other` again
     * (the change was undone in between, in whole or in part, which merges cleanly and would drop the turns' lines
     * without a word). Text files only. Each answer is kept (`joins`), so Git is asked once per three versions.
     */
    private async join(old: Entry | undefined, now: Entry | undefined, other: Entry | undefined, deadline: number, made: Map<string, Buffer>): Promise<{ old?: Entry } | undefined> {
        const plain = (e?: Entry) => !e || e.mode === "100644" || e.mode === "100755";
        if (!plain(old) || !plain(now) || !plain(other)) return undefined;
        const id = (e?: Entry) => e?.oid ?? "-";
        const key = `${id(old)} ${id(now)} ${id(other)}`;
        // (The mode likewise: the turns' change of it taken out of the later one, where that still has it.)
        const mode = old && now && other && other.mode === now.mode ? old.mode : ((other ?? now ?? old)?.mode ?? "100644");
        const file = join(this.storage, "joins");
        if (!this.joins) {
            this.joins = new Map();
            for (const line of (readRegularSync(file, 16 * 1024 * 1024)?.buf?.toString("utf-8") ?? "").split("\n")) {
                const m = /^((?:[0-9a-f]+|-) (?:[0-9a-f]+|-) (?:[0-9a-f]+|-)) ([0-9a-f]+|-|x)$/.exec(line);
                if (m) this.joins.set(m[1]!, m[2]!);
            }
        }
        const had = this.joins.get(key);
        if (had === "x") return undefined;
        if (had === "-") return {};
        if (had !== undefined) {
            // In a process that hasn't looked at its store yet: looked at now.
            if (!this.stored.has(had) && !made.has(had)) {
                this.ensure();
                await this.measureStore(() => {}).catch(() => undefined);
            }
            if (this.stored.has(had) || made.has(had)) return { old: { mode, oid: had } };
        }
        const root = this.root ?? this.cwd;
        const need = [old, now, other].filter((e): e is Entry => !!e && !made.has(e.oid)).map((e) => e.oid);
        const read = need.length ? await blobs(root, [...new Set(need)], deadline, this.readEnv()) : new Map<string, Buffer>();
        const bytes = (e?: Entry) => (e ? (made.get(e.oid) ?? read.get(e.oid)) : Buffer.alloc(0));
        const a = bytes(old), b = bytes(now), c = bytes(other);
        // A version that can't be read says nothing, and isn't remembered as one that doesn't join.
        if (!a || !b || !c) return undefined;
        let answer = "x";
        let out: Buffer | undefined;
        if ([a, b, c].every((x) => x.length <= MAX_DIFF_INPUT && textOf(x) !== undefined)) {
            const without = await this.mergeFile(a, b, c, deadline);
            const back = without && (await this.mergeFile(without, a, b, deadline));
            // Git couldn't say (it took too long, or couldn't run): no answer, and none remembered.
            if (without === undefined || back === undefined) return void this.unanswered++;
            if (without && back?.equals(c)) {
                // Nothing left of a file the turns made: there was none.
                if (!old && !without.length) answer = "-";
                else answer = blobId((out = without), (other ?? now ?? old)!.oid.length === 64 ? "sha256" : "sha1");
            }
        }
        if (out) {
            made.set(answer, out);
            const stored = await this.queued(async () => {
                if (this.stopped) return false;
                try {
                    await this.keepBlobs([{ mode, oid: answer }], made, root, deadline);
                    return true;
                } catch {
                    return false;
                }
            });
            // Not stored (the store is full): good for this answer, and asked of Git again the next time.
            if (!stored) return { old: { mode, oid: answer } };
        }
        this.joins.set(key, answer);
        try {
            this.ensure();
            appendFileSync(file, `${key} ${answer}\n`, { mode: 0o600 });
        } catch {
            // Asked of Git again after a restart.
        }
        return answer === "x" ? undefined : answer === "-" ? {} : { old: { mode, oid: answer } };
    }

    /**
     * Whether `there` still has the change from `old` to `now`: every line that change put in, as often as `now` has
     * it, and no more of a line it took out than `now` has. Lines are counted, not followed: a line moved is there
     * still. Not text, or not read: only where `there` is `now` itself.
     */
    private async holds(old: Entry | undefined, now: Entry | undefined, there: Entry | undefined, deadline: number, made: Map<string, Buffer>, unread?: () => void, flat = false): Promise<boolean> {
        if (sameEntry(there, now)) return true;
        const plain = (e?: Entry) => !e || e.mode === "100644" || e.mode === "100755";
        if (!plain(old) || !plain(now) || !plain(there)) return false;
        const need = [old, now, there].filter((e): e is Entry => !!e && !made.has(e.oid)).map((e) => e.oid);
        const read = need.length ? await blobs(this.root ?? this.cwd, [...new Set(need)], deadline, this.readEnv()) : new Map<string, Buffer>();
        const counted = (e?: Entry) => {
            const buf = e ? (made.get(e.oid) ?? read.get(e.oid)) : Buffer.alloc(0);
            // (A version that couldn't be read says nothing: `unread`.)
            if (!buf) unread?.();
            // `flat`: each of the three without the line endings a checkout adds, so a line is the same line in all.
            const text = buf && buf.length <= MAX_DIFF_INPUT ? textOf(flat ? normalizeLf(buf) : buf) : undefined;
            if (text === undefined) return undefined;
            const by = new Map<string, number>();
            for (const line of (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n")) if (text.length) by.set(line, (by.get(line) ?? 0) + 1);
            return by;
        };
        const a = counted(old), b = counted(now), c = counted(there);
        if (!a || !b || !c) return false;
        for (const line of new Set([...a.keys(), ...b.keys()])) {
            const was = a.get(line) ?? 0, is = b.get(line) ?? 0, has = c.get(line) ?? 0;
            if (is > was ? has < is : is < was && has > is) return false;
        }
        return true;
    }

    /**
     * `git merge-file -p current base other`: what `current` becomes with the change from `base` to `other` made to it.
     * Null on a conflict; undefined when Git can't say. It reads three files in a folder of its own and no repository;
     * the person's merge settings aren't read (they'd change what a conflict looks like, not whether there is one).
     */
    private async mergeFile(current: Buffer, base: Buffer, other: Buffer, deadline: number): Promise<Buffer | null | undefined> {
        this.ensure();
        const dir = join(this.storage, `merge-${randomBytes(6).toString("hex")}`);
        await mkdir(dir, { mode: 0o700 });
        try {
            await Promise.all([writeFile(join(dir, "current"), current, { mode: 0o600 }), writeFile(join(dir, "base"), base, { mode: 0o600 }), writeFile(join(dir, "other"), other, { mode: 0o600 })]);
            const r = await git(dir, ["merge-file", "-p", "current", "base", "other"], { deadline, maxBytes: 3 * MAX_DIFF_INPUT + 1024, privateEnv: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: dirname(dir) } });
            // (Its exit code is the number of conflicts, up to 127; anything else is an error.)
            return r.cut ? undefined : r.code === 0 ? r.out : r.code >= 1 && r.code <= 127 ? null : undefined;
        } catch {
            return undefined;
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    }

    /**
     * Whether `folder` still has the file at `path` as a view's last piece left it (`last`; none: it deleted the file):
     * undefined when it does, "changed" when what's there is something else, "gone" when nothing is. An exact
     * comparison of the file's kind and bytes (by blob id), read only where its stat isn't the one the last capture saw.
     * No line is said to be anyone's.
     */
    private async sinceOf(folder: string, path: string, last: Entry | undefined, linked: Map<string, boolean>, o: { raw?: Entry; left?: boolean } = {}): Promise<"changed" | "gone" | undefined> {
        if (last?.mode === "160000") return undefined;
        // Only inside the folder: no folder on the way swapped for a link to somewhere else.
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice(0, i).join("/");
            let is = linked.get(dir);
            if (is === undefined) linked.set(dir, (is = !!(await lstat(join(folder, dir)).catch(() => undefined))?.isSymbolicLink()));
            if (is) return last ? "gone" : undefined;
        }
        const abs = join(folder, path);
        const st = await lstat(abs).catch(() => undefined);
        if (!st) return last ? "gone" : undefined;
        if (!last) return "changed";
        const algo = last.oid.length === 64 ? "sha256" : "sha1";
        if (st.isSymbolicLink()) {
            const target = await readlink(abs, { encoding: "buffer" }).catch(() => undefined);
            return last.mode === "120000" && target && blobId(target, algo) === last.oid ? undefined : "changed";
        }
        if (!st.isFile() || last.mode === "120000") return "changed";
        if ((st.mode & 0o111 ? "100755" : "100644") !== last.mode) return "changed";
        const known = folder === this.root ? this.known.get(path) : undefined;
        // As the folder had it when the turn ended, where the view shows it as its commits have it.
        const want = o.raw && o.raw.mode === last.mode ? o.raw.oid : last.oid;
        if (known && sameStamp(known.stamp, st) && (known.entry.oid === want || !o.left)) return known.entry.oid === want ? undefined : "changed";
        if (st.size > MAX_SNAPSHOT_BYTES) return "changed";
        const buf = (await readRegular(abs, MAX_SNAPSHOT_BYTES).catch(() => undefined))?.buf;
        if (!buf) return "changed";
        if (blobId(buf, algo) === want) return undefined;
        // A commit's file, back in the folder: with the line endings Git gives it on the way out, where it does.
        if (o.left && buf.includes("\r\n") && blobId(normalizeLf(buf), algo) === last.oid && (folder !== this.root || !(await this.storedAsIs([path], Date.now() + 5000).catch(() => new Set([path]))).has(path))) return undefined;
        return "changed";
    }

    /**
     * A listed file's mark (markedBy, sinceOf). Work left on a branch is apart while the folder's file isn't that
     * commit's and hasn't every line of the work either (holds: counted, as where the work is listed): on several
     * branches, while that's so of any one. Once the folder has it (the branch merged or switched back to, whatever
     * was written in the file since), the file goes by its last piece like any other: in the session's view, that
     * compared exactly (where the folder's file is one of those commits' as it is: by whether it has that piece's
     * lines); in a turn's, no mark.
     */
    private async markOf(folder: string, f: Listed, marks: "all" | "left", linked: Map<string, boolean>, made: ReadonlyMap<string, Buffer>): Promise<"changed" | "gone" | undefined> {
        const since = await this.markAt(folder, f, marks, linked, made);
        // A moved file is as the session left it while nothing is at its old name either: a file by that very name
        // (not the new name in other letters, on a volume that doesn't tell them apart, nor a folder the move made).
        if (since || f.from === undefined || marks !== "all" || !(await this.sinceOf(folder, f.from, undefined, linked).catch(() => undefined))) return since;
        const parts = f.from.split("/");
        for (let i = 0; i < parts.length; i++) {
            const there = await readdir(join(folder, ...parts.slice(0, i)), { withFileTypes: true }).catch(() => []);
            if (!there.some((e) => e.name === parts[i] && (i < parts.length - 1) === e.isDirectory())) return undefined;
        }
        return "changed";
    }

    private async markAt(folder: string, f: Listed, marks: "all" | "left", linked: Map<string, boolean>, made: ReadonlyMap<string, Buffer>): Promise<"changed" | "gone" | undefined> {
        let held = false, same = false;
        for (const piece of markedBy(f, marks)) {
            const since = await this.sinceOf(folder, f.path, piece.now, linked, { raw: piece.raw, left: !!piece.at }).catch(() => undefined);
            if (!since) same ||= !!piece.at;
            else if (since === "changed" && piece.at && (await this.heldIn(folder, f.path, piece, made).catch(() => false))) held = true;
            else return since;
        }
        const last = f.pieces.at(-1);
        if (marks !== "all" || !last || (!held && !same)) return undefined;
        // (One of those commits' file as it is: nothing was written in it since, and what's asked is whether it has
        // what the session left in the folder.)
        if (same) return last.at || !(await this.sinceOf(folder, f.path, last.now, linked, { raw: last.raw }).catch(() => undefined)) || (await this.heldIn(folder, f.path, last, made).catch(() => false)) ? undefined : "changed";
        return this.sinceOf(folder, f.path, last.now, linked, { raw: last.raw, left: !!last.at }).catch(() => undefined);
    }

    /** Whether the file in `folder` has every line of a piece's change (holds), whatever line endings each has. */
    private async heldIn(folder: string, path: string, piece: Piece, made: ReadonlyMap<string, Buffer>): Promise<boolean> {
        const abs = join(folder, path);
        const st = await lstat(abs).catch(() => undefined);
        if (!st?.isFile() || st.size > MAX_DIFF_INPUT) return false;
        const buf = (await readRegular(abs, MAX_SNAPSHOT_BYTES).catch(() => undefined))?.buf;
        const side = piece.now ?? piece.old;
        if (!buf || !side) return false;
        // A change of the file's mode is there only while the folder's file has that mode.
        if (piece.old && piece.now && piece.old.mode !== piece.now.mode && (st.mode & 0o111 ? "100755" : "100644") !== piece.now.mode) return false;
        const there: Entry = { mode: side.mode, oid: blobId(buf, side.oid.length === 64 ? "sha256" : "sha1") };
        // Asked once for the same three versions: a view read again reads the folder's file, and no more.
        const key = `${piece.old?.oid ?? "-"} ${piece.now?.oid ?? "-"} ${there.oid}`;
        let is = this.heldBefore.get(key);
        if (is === undefined) {
            let read = true;
            // Line for line, whatever each version's line endings (a checkout may have added the folder's).
            is = await this.holds(piece.old, piece.now, there, Date.now() + 5000, new Map([...made, [there.oid, buf]]), () => (read = false), true);
            if (this.heldBefore.size >= 1024) this.heldBefore.delete(this.heldBefore.keys().next().value!);
            if (read) this.heldBefore.set(key, is);
        }
        return is;
    }
    /** What `holds` said of a piece's two versions and a version of the folder's file (heldIn), by their ids. */
    private heldBefore = new Map<string, boolean>();

    /**
     * `listed` drawn into `out`: one engine for the counts and the lines (render), each piece of a file compared by
     * itself and the file's counts their sum. `marks`: which files are compared with `folder` as it is now (sinceOf,
     * markedBy): every one (the session's view), or those with work left on a branch (a turn's).
     */
    private async renderListed(out: GitChangesInfo, all: Listed[], o: {
        /** Where the objects are read; and the folder the files are in. */
        root: string;
        folder: string;
        shown: (path: string) => string;
        wanted?: string;
        req: { ignoreWhitespace?: boolean; full?: boolean };
        deadline: number;
        made: ReadonlyMap<string, Buffer>;
        /** Every version is one the answers kept: read from this session's own objects only, and one that's gone is said to be. */
        own?: boolean;
        missing: string;
        marks: "all" | "left";
        /** A file's old name, where it was renamed (another worktree's files). */
        from?: ReadonlyMap<string, string>;
        onMissing?: () => void;
    }) {
        const listed = o.wanted !== undefined ? all.filter((f) => o.shown(f.path) === o.wanted).slice(0, 1) : all.slice(0, 300);
        out.more = o.wanted === undefined ? Math.max(0, all.length - listed.length) : 0;
        const changeOf = (f: Listed, p: Piece | undefined): Change => {
            const from = f.from ?? (f.pieces.length === 1 ? o.from?.get(f.path) : undefined);
            const old = p?.old && { ...p.old }, now = p?.now && { ...p.now };
            // `indexed`: both sides from what was kept, not the disk.
            return { path: f.path, old, now, indexed: true, ...(from ? { from } : {}), change: !p ? "modified" : !old ? "added" : !now ? "deleted" : from ? "renamed" : old.mode.slice(0, 3) !== now.mode.slice(0, 3) ? "typechange" : "modified", ...(p ? {} : { note: f.note }), kind: (now ?? old)?.mode === "120000" ? "link" : undefined };
        };
        const flat = listed.flatMap((f) => (f.pieces.length ? f.pieces.map((p) => ({ f, c: changeOf(f, p) })) : [{ f, c: changeOf(f, undefined) }]));
        const changes = flat.map((x) => x.c);
        await this.sizes(changes, o.root, o.deadline);
        for (const c of changes) for (const e of [c.old, c.now]) if (e && e.size === undefined && o.made.has(e.oid)) e.size = o.made.get(e.oid)!.length;
        out.snapshotAvailable = true;
        const drawn = await render(changes, {
            root: o.folder, wt: new WorkTree(o.folder, this.algo, true, () => {}, o.deadline), shown: o.shown, single: o.wanted !== undefined, deadline: o.deadline,
            eolOf: () => undefined, indexOid: () => undefined, diff: { ignoreWhitespace: o.req.ignoreWhitespace, full: o.req.full },
            readBlobs: async (oids, until) => {
                const found = new Map<string, Buffer>();
                for (const oid of oids) if (o.made.has(oid)) found.set(oid, o.made.get(oid)!);
                const rest = oids.filter((oid) => !found.has(oid));
                for (const [oid, buf] of rest.length ? await blobs(o.root, rest, until, o.own ? this.env() : this.readEnv()) : []) if (blobId(buf, oid.length === 64 ? "sha256" : "sha1") === oid) found.set(oid, buf);
                for (const c of changes) {
                    if ([c.old, c.now].some((e) => e && (e.size ?? 0) <= MAX_DIFF_INPUT && oids.includes(e.oid) && !found.has(e.oid))) {
                        c.note = o.missing;
                        out.incomplete = true;
                        o.onMissing?.();
                    }
                }
                return found;
            },
        });
        // A file's pieces as one: its lines one piece after the other, its counts their sum.
        const turnsOf = (p: Piece) => {
            const t = p.turns!;
            const run = t.length > 1 && t.every((n, i) => i === 0 || n === t[i - 1]! + 1);
            return t.length === 1 ? `Turn ${t[0]}` : `Turns ${run ? `${t[0]}–${t.at(-1)}` : t.join(", ")}`;
        };
        const labelOf = (f: Listed, p: Piece) => (p.turns && f.pieces.length > 1 ? `${turnsOf(p)}${p.on ? `, on ${p.on}` : ""}` : p.on ? `On ${p.on}` : "In the folder");
        const files: GitFileDiff[] = [];
        for (let i = 0; i < flat.length; ) {
            const f = flat[i]!.f;
            const n = Math.max(1, f.pieces.length);
            const parts = drawn.slice(i, i + n);
            i += n;
            if (n === 1 && !f.pieces[0]?.on) {
                files.push(parts[0]!);
                continue;
            }
            // One piece not drawn (the reply's budget): the file is asked for by itself, whole.
            const later = parts.some((d) => d.deferred);
            const first = f.pieces[0]!, last = f.pieces.at(-1)!;
            const { lines: _, at: __, note: ___, truncated: ____, ...head } = parts[0]!;
            files.push({
                ...head,
                status: !first.old ? "added" : !last.now ? "deleted" : "modified",
                change: !first.old ? "added" : !last.now ? "deleted" : "modified",
                added: parts.reduce((s, d) => s + d.added, 0),
                removed: parts.reduce((s, d) => s + d.removed, 0),
                hunks: later ? [] : parts.flatMap((d) => d.hunks),
                ...(later ? { deferred: true } : {}),
                ...(parts.some((d) => d.truncated) ? { truncated: true } : {}),
                pieces: parts.map((d, k) => ({ label: labelOf(f, f.pieces[k]!), hunks: later ? 0 : d.hunks.length, added: d.added, removed: d.removed, ...(d.note ? { note: d.note } : {}) })),
                ...(f.between ? { between: true } : {}),
            });
        }
        // Against the folder as it is now.
        const linked = new Map<string, boolean>();
        await Promise.all(listed.map(async (f, i) => {
            if (files[i]!.note === o.missing) return;
            const since = await this.markOf(o.folder, f, o.marks, linked, o.made);
            if (since) files[i]!.since = since;
        }));
        out.files = files;
        out.added = out.files.reduce((n, f) => n + f.added, 0);
        out.removed = out.files.reduce((n, f) => n + f.removed, 0);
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
            await this.ensureLocated(deadline);
            const a = await this.answer(turn, deadline);
            const setAside = setAsideLine(a.own.aside ?? []);
            if (setAside) out.setAside = setAside;
            out.notes!.push(...this.ownNotes([a.own], !!a.unread));
            const root = turn.start.root ?? this.cwd, here = canonical(this.cwd);
            const shown = (path: string) => relative(here, join(root, path)) || ".";
            await this.renderListed(out, await this.renamed(this.turnListed(a.own), root, a.made, deadline), { root, folder: root, shown, wanted: req.path && isAbsolute(req.path) ? relative(here, req.path) : req.path, req, deadline, made: a.made ?? new Map(), own: !a.made, missing: "Snapshot object is missing; this turn is incomplete.", marks: "left" });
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
            await this.ensureLocated(deadline);
            const asked = this.unanswered;
            const listed = had?.listed ?? (await this.renamed(await this.fold(parts.map((p) => ({ n: p.n, id: p.id, files: p.own.files, left: p.own.left, over: p.own.over })), deadline, made), root, made, deadline));
            if (this.unanswered !== asked) fine = false;
            if (had) {
                // Drawn before from the same answers: only the folder is looked at again.
                Object.assign(out, { files: had.out.files.map((f) => { const { since: _, ...rest } = f; return rest; }), added: had.out.added, removed: had.out.removed, more: had.out.more, snapshotAvailable: true });
                await this.markSince(out.files, listed, root, shown, deadline);
            } else {
                await this.renderListed(out, listed, { root, folder: root, shown, wanted, req, deadline, made, own: kept, missing: "Snapshot object is missing.", marks: "all", onMissing: () => { fine = false; } });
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

    /** `files` (a session's view drawn before, in `listed`'s order) compared with the folder as it is now (sinceOf). */
    private async markSince(files: GitFileDiff[], listed: readonly Listed[], folder: string, shown: (path: string) => string, deadline: number) {
        void deadline;
        const by = new Map(files.map((f) => [f.path, f]));
        const linked = new Map<string, boolean>();
        await Promise.all(listed.slice(0, 300).map(async (l) => {
            const f = by.get(shown(l.path));
            const since = f ? await this.markOf(folder, l, "all", linked, new Map()) : undefined;
            if (since) f!.since = since;
        }));
    }
}
