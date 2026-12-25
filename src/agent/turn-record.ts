// A turn as its session's journal keeps it (turn-snapshots.jsonl): what's in a record, and reading one back.

import { isAbsolute, relative } from "path";
import type { TurnOther, TurnPlace } from "../server/protocol";
import type { ReflogMark } from "./turn-places";
import type { Merging, MoveKind, ReflogEntry, Stopped } from "./turn-baseline";
import { OID, safePath } from "./snapshot-paths";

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
export type Kept = [string, string];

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

/** A merge or rebase left stopped: the turn that began it (by id), and the files Git couldn't merge at its stops. */
export interface Stops { since: number; unmerged: string[] }

/** Files in conflict in a folder, and the commit HEAD is on (SnapshotTurn.stuck). */
export interface Stuck { head: string; paths: string[] }

/** HEAD moves kept with a turn, at most (one with more is read from the reflog each time). */
export const MAX_MOVED = 1024;

/** Files a merge couldn't merge that are kept with a turn, at most (one with more is told as before: whole, and said). */
export const MAX_UNMERGED = 4096;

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

const validStuck = (v: any): v is Stuck => !!v && typeof v === "object" && typeof v.head === "string" && OID.test(v.head) && Array.isArray(v.paths) && v.paths.length > 0 && v.paths.length <= MAX_UNMERGED && v.paths.every((p: unknown) => typeof p === "string" && safePath(p));

const validStops = (v: any): v is Stops => !!v && typeof v === "object" && Number.isSafeInteger(v.since) && Array.isArray(v.unmerged) && v.unmerged.length <= MAX_UNMERGED && v.unmerged.every((p: unknown) => typeof p === "string" && safePath(p));

function validMerging(value: unknown): value is Merging {
    const v = value as Merging;
    return !!v && typeof v === "object" && typeof v.head === "string" && OID.test(v.head) && typeof v.with === "string" && OID.test(v.with)
        && Array.isArray(v.unmerged) && v.unmerged.length <= MAX_UNMERGED && v.unmerged.every((p) => typeof p === "string" && safePath(p));
}

export function validMoved(value: unknown): value is ReflogEntry[] {
    return Array.isArray(value) && value.length <= MAX_MOVED && value.every((e) => !!e && typeof e === "object" && typeof e.from === "string" && OID.test(e.from) && typeof e.to === "string" && OID.test(e.to)
        && typeof e.time === "number" && Number.isFinite(e.time) && typeof e.msg === "string" && e.msg.length <= 512);
}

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

function validTime(value: unknown): boolean {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validCapture(c: TurnCapture, root: string): boolean {
    const paths = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([path, text]) => safePath(path) && typeof text === "string");
    return !!c && typeof c.incomplete === "boolean" && validTime(c.durationMs) && (c.root === undefined || c.root === root) && (c.tree === undefined ? c.incomplete : (typeof c.tree === "string" && OID.test(c.tree) && c.root === root)) && Array.isArray(c.notes) && c.notes.every((note) => typeof note === "string") && paths(c.skipped) && (c.skippedStamps === undefined || paths(c.skippedStamps)) && (c.places === undefined || (!!c.places && typeof c.places === "object" && !Array.isArray(c.places) && Object.entries(c.places).every(([p, print]) => isAbsolute(p) && typeof print === "string"))) && (c.reflog === undefined || validReflogMark(c.reflog));
}

/**
 * One line of the journal as the turn it holds: nothing for a line that's torn or isn't one. What's malformed in a
 * turn's extras is let go, not the turn. `root`: the folder's own repository, asked of git, never of the journal.
 */
export function readTurn(line: string, root: string): SnapshotTurn | undefined {
    try {
        const r = JSON.parse(line);
        if (!r || (r.version !== 1 && r.version !== 2) || !Number.isSafeInteger(r.id) || r.id <= 0 || typeof r.prompt !== "string" || !validTime(r.startedAt) || (r.endedAt !== undefined && !validTime(r.endedAt)) || !validCapture(r.start, root) || (r.end !== undefined && !validCapture(r.end, root))) return undefined;
        if ((r.end === undefined) !== (r.endedAt === undefined)) return undefined;
        if (r.changed !== undefined) {
            if (!r.start.tree || !r.end?.tree || !Array.isArray(r.changed) || !r.changed.every((p: unknown) => typeof p === "string")) return undefined;
            if (r.version === 1) {
                // Read old absolute paths only when they are contained in this repository.
                if (!r.start.root || !r.changed.every((p: string) => isAbsolute(p) && !p.split("/").includes(".."))) return undefined;
                r.changed = r.changed.map((p: string) => relative(root, p));
            }
            if (!r.changed.every(safePath)) return undefined;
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
        if (r.prompted !== undefined && !(r.start.tree && validCapture({ ...r.start, ...r.prompted }, root))) delete r.prompted;
        if (r.prompted?.changed !== undefined && !(Array.isArray(r.prompted.changed) && r.prompted.changed.every((f: unknown) => typeof f === "string" && safePath(f)))) delete r.prompted.changed;
        // An answer that can't be read is worked out again (and kept again).
        if (r.own !== undefined && !(r.end?.tree && validOwn(r.own))) delete r.own;
        return { ...r, version: 2 };
    } catch {
        // A crash may leave the last line torn.
        return undefined;
    }
}
