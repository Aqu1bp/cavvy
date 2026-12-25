// The other worktrees of a session's repository that a turn works in: an agent that entered one, sub-agents
// that each made their own. A turn's snapshot covers only the session's own folder (turn-snapshots.ts), so
// as a turn starts every worktree inside the main checkout's folder (.claude/worktrees, say) gets a token: its
// HEAD, branch and index file's stamp, without reading its files or its index. As it ends, a worktree the turn reached
// whose token changed, that appeared, or with a file changed since it began (by ctime) was worked in; it's summed
// up as the diff reader shows another worktree (src/git/changes.ts, branch scope): its branch against the main
// branch, committed or not. Only reached worktrees have their files read, so many sessions in many worktrees of
// a large repository don't each read all of them every turn.
//
// As in the snapshot, nothing here runs a program the repository names: no `git status` or working-tree diff
// (a clean or process filter would run), only listings and stat; the summary is the diff reader's own pinned,
// filter-safe read. A worktree is read only once its folder is checked to be that worktree (as src/git/session-worktrees.ts checks).

import { createHash } from "crypto";
import { constants, lstatSync, realpathSync } from "fs";
import { lstat, open, readlink, realpath } from "fs/promises";
import { dirname, join, posix, relative, resolve } from "path";
import { blobId, blobs, git, gitChanges, readRegular, readRegularSync, render, WorkTree, type Change, type Entry } from "../git/changes";
import { MAX_SNAPSHOT_BYTES } from "./checkpoints";
import type { GitChangesInfo, TurnPlace } from "../server/protocol";
import { sameFolder } from "../git/session-worktrees";
import { normalPath, worktreeOf } from "../git/worktree-agents";
import { classifyReflogMoves, diffTreeEntries, nonByteComparable, normalizeLf, readReflogEntries, sameEntry, setAsideLine, transportBaseline, type TransportResult, type BroughtMove, type ReflogRange, type ResetDecision } from "./turn-baseline";

/**
 * Worktrees marked as a turn begins (where each one's reflog ends, kept with the turn), at most. The rest listed then are
 * still looked at as it ends, when it reached them: from where their HEAD was by their reflog's times (headAt).
 */
export const MAX_PLACES = 16;
/** Said of a turn's or a session's changes where some of what moved HEAD couldn't be read: what it brought in isn't told apart. */
export const NOTE_UNREAD = "May include merged-in lines: Git couldn't be read.";
/** Said of a turn that ends with a merge unfinished (stopped on a conflict, `--no-commit`): what it put in the folder isn't told from the turn's work. */
export const NOTE_UNFINISHED_MERGE = "May include changes from an unfinished merge.";
/** The same of a rebase stopped part-way (on a conflict, to edit): what it had put in the folder by then, and its conflict's block. */
export const NOTE_UNFINISHED_REBASE = "May include changes from an unfinished rebase.";
/**
 * Said of a turn that ends with files Git couldn't merge (a merge or rebase it began that stopped there, or a rebase it
 * quit): the folder has Git's block in them, which isn't counted. What is, is the side of each that HEAD has.
 */
export const noteConflict = (paths: readonly string[]) => (paths.length === 1 ? `${paths[0]} was left in conflict.` : `${paths.length} files were left in conflict.`);
export const isConflictNote = (note: string) => / (?:was|files were) left in conflict\.$/.test(note);
/** When the rebase a Git directory has under way last went on (its own record's time), if it has one. */
export async function rebaseUnderWay(gitDir: string): Promise<number | undefined> {
    const merge = await lstat(join(gitDir, "rebase-merge")).catch(() => undefined);
    if (merge?.isDirectory()) return merge.mtimeMs;
    // (`git am` keeps its patches in the same place: not a rebase.)
    const apply = (await lstat(join(gitDir, "rebase-apply", "rebasing")).catch(() => undefined)) && (await lstat(join(gitDir, "rebase-apply")).catch(() => undefined));
    return apply ? apply.mtimeMs : undefined;
}
/**
 * The diff reader's answer for a worktree, as a turn's place there (summarize): only the turn's files, when it kept
 * their names, and answered as that turn's.
 */
export function turnInPlace(info: GitChangesInfo, place: TurnPlace, turnId: number): GitChangesInfo {
    const out: GitChangesInfo = { ...info, scope: "turn", turnId };
    if (place.setAside && !out.setAside) out.setAside = place.setAside;
    const notes = [...(out.notes ?? []), ...(place.notes ?? [])];
    if (!place.frozen && place.from) notes.push("Turn snapshot was not kept; showing current files.");
    if (notes.length) out.notes = [...new Set(notes)];
    if (!place.paths) return out;
    const ours = new Set(place.paths);
    out.files = info.files.filter((f) => ours.has(f.path));
    out.added = out.files.reduce((n, f) => n + f.added, 0);
    out.removed = out.files.reduce((n, f) => n + f.removed, 0);
    // Asked for just its files (only): what's past the list's cap is still its.
    out.more = info.more;
    return out;
}

/** The diff reader's answer for a worktree as the session's work there (TurnSnapshots.sessionIn): only its turns' files. */
export function sessionInPlace(info: GitChangesInfo, paths: readonly string[]): GitChangesInfo {
    const ours = new Set(paths);
    const files = info.files.filter((f) => ours.has(f.path));
    // Not a base of its own: it's counted from where the session began there, not against a branch.
    return { ...info, scope: "session", sessionShown: true, base: undefined, files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0), more: info.more };
}

/** The files a place lists, the most lines changed first. */
const TOP = 6;
/** A token that couldn't be taken: neither it nor what it's compared with says anything. */
export const UNKNOWN = "?";
/**
 * A worktree marked at a turn's start as there, its token not taken: whether it moved is told at the end, for the
 * few the turn reached, by when its files were written (movedSince).
 */
export const THERE = "+";
/** Files stamped at once. */
const STAT_WIDTH = 32;

/**
 * Git, as the snapshot's own reads run it: privately (nothing inherited, a GIT_TRACE path say, writes trace files
 * or slips warnings into what's read; no replace refs), and, given a checked worktree, pinned to its folder and
 * Git dir so its config can't move the read elsewhere.
 */
function run(cwd: string, args: string[], o: { deadline: number; maxBytes?: number; pin?: Checked }) {
    const pin: Record<string, string> = o.pin ? { GIT_DIR: o.pin.gitDir, GIT_WORK_TREE: o.pin.real } : {};
    return git(cwd, args, { deadline: o.deadline, maxBytes: o.maxBytes, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", ...pin } });
}

export interface Worktree {
    path: string;
    branch?: string;
    main: boolean;
}

/** A worktree whose folder src/git/session-worktrees.ts found to be that worktree: its real folder and its own Git dir. */
export interface Checked extends Worktree {
    real: string;
    gitDir: string;
}

/**
 * The repository's worktrees as `git worktree list` gives them, but bare and prunable ones; the main checkout first.
 * Undefined when git can't list them: not knowing which there are isn't the same as there being none.
 */
export async function listWorktrees(root: string, deadline: number): Promise<Worktree[] | undefined> {
    const r = await run(root, ["worktree", "list", "--porcelain", "-z"], { deadline, maxBytes: 1024 * 1024 }).catch(() => undefined);
    if (!r || r.code || r.cut) return undefined;
    const out: Worktree[] = [];
    let cur: { path?: string; branch?: string; skip?: boolean; first: boolean } = { first: true };
    // Fields end in NUL; an empty one ends a worktree's record.
    for (const field of r.out.toString("utf-8").split("\0")) {
        if (!field) {
            if (cur.path && !cur.skip) out.push({ path: cur.path, branch: cur.branch, main: cur.first });
            if (cur.path) cur = { first: false };
            continue;
        }
        if (field.startsWith("worktree ")) cur.path = field.slice(9);
        else if (field.startsWith("branch ")) cur.branch = field.slice(7).replace(/^refs\/heads\//, "");
        else if (field === "bare" || field.startsWith("prunable")) cur.skip = true;
    }
    return out;
}

/**
 * The repository's worktrees (listWorktrees), listed again only once something that decides them has changed: the
 * common Git dir's worktrees folder (one added or removed), a worktree's HEAD (its branch), or a worktree's folder
 * (gone: prunable). Without a common Git dir to watch (a bare or unusual layout), listed every time.
 */
export class WorktreeList {
    private last?: { list: Worktree[]; paths: string[]; stamps: string[] };

    async get(root: string, deadline: number): Promise<Worktree[] | undefined> {
        const last = this.last;
        if (last && last.paths.every((p, i) => listStamp(p) === last.stamps[i])) return last.list;
        const started = Date.now();
        const list = await listWorktrees(root, deadline);
        this.last = undefined;
        if (!list) return list;
        const paths = decidedBy(list);
        const stamps = paths?.map(listStamp);
        // Something that changed once the listing had begun may not be in it, so it isn't taken as what it says (a
        // file's time is a little behind the clock: kernels stamp files with a coarse one).
        if (paths && stamps && !stamps.some((s) => s === "?" || Number(s.split(":")[3] ?? 0) >= started - 50)) this.last = { list, paths, stamps };
        return list;
    }
}

/** A path's kind, inode, size and time (its folder's own time, for a folder): "-" for nothing there. */
function listStamp(path: string): string {
    try {
        const st = lstatSync(path, { throwIfNoEntry: false });
        return st ? `${st.mode}:${st.ino}:${st.isFile() ? st.size : 0}:${st.mtimeMs}` : "-";
    } catch {
        return "?";
    }
}

/** What a listing of `list` depends on, as paths; undefined when its common Git dir isn't a folder in the main worktree. */
function decidedBy(list: readonly Worktree[]): string[] | undefined {
    const main = list.find((w) => w.main);
    if (!main) return undefined;
    const common = join(main.path, ".git");
    try {
        if (!lstatSync(common).isDirectory()) return undefined;
    } catch {
        return undefined;
    }
    const paths = [join(common, "worktrees"), join(common, "HEAD")];
    for (const w of list) {
        if (w.main) continue;
        paths.push(w.path, join(w.path, ".git"));
        // Not waiting on a pipe there (this runs on the server's only thread for JavaScript), nor following a link.
        const file = readRegularSync(join(w.path, ".git"), GIT_FILE_MAX);
        // Gone: its folder's stamp says so. Something else: no telling where its HEAD is.
        if (file === null) continue;
        if (!file?.buf) return undefined;
        const named = /^gitdir: (.+)\n?$/.exec(file.buf.toString("utf-8"))?.[1];
        if (named) paths.push(join(resolve(w.path, named), "HEAD"));
    }
    return paths;
}

const within = (path: string, dir: string) => path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * The worktrees beside the session's own folder: the main checkout and the others inside its folder first, then those
 * elsewhere (one an agent made beside the checkout). A turn gets one only if it reached it (reachedPlaces).
 */
export function nearby(all: readonly Worktree[], own: string): Worktree[] {
    const main = all.find((w) => w.main);
    if (!main) return [];
    const others = all.filter((w) => w.path !== own);
    const inside = (w: Worktree) => w.main || within(w.path, main.path);
    return [...others.filter(inside), ...others.filter((w) => !inside(w))];
}

/** The repository-relative folders of `places` inside `root`, as the snapshot's file list names them (with and without the slash). */
export function insideRoot(places: readonly Worktree[], root: string): Set<string> {
    const out = new Set<string>();
    let real: string | undefined;
    for (const w of places) {
        let rel = within(w.path, root) ? relative(root, w.path) : undefined;
        // Spelled in other letters than the folder is (a disk that doesn't tell upper case from lower keeps the ones
        // Git was given for it): by where it really is.
        if (rel === undefined && within(w.path.toLowerCase(), root.toLowerCase())) {
            try {
                const at = realpathSync.native(w.path);
                real ??= realpathSync.native(root);
                if (within(at, real)) rel = relative(real, at);
            } catch {
                // Gone: not inside it.
            }
        }
        if (rel === undefined) continue;
        out.add(rel);
        out.add(`${rel}/`);
    }
    return out;
}

/**
 * Of the worktrees that `changed`, the ones a turn reached: each path in `reached` (where its agent worked, the files and
 * folders its tool calls named) counts for the deepest of `folders` (the session's own and each nearby worktree) holding
 * it, so a file of a worktree inside the main checkout's folder is that worktree's, not the checkout's. A path is matched
 * as given, then with its links resolved.
 */
export function reachedPlaces<T extends { path: string }>(changed: readonly T[], folders: readonly string[], reached: Iterable<string>): T[] {
    if (!changed.length) return [];
    const holder = holderOf(folders);
    const hit = new Set<string>();
    for (const p of reached) {
        const f = holder(p)?.folder;
        if (f) hit.add(f);
    }
    return changed.filter((w) => hit.has(w.path));
}

/**
 * Which of `folders` holds a path, the deepest that does, and the path relative to it (as git names its files).
 * A path is matched as given, then with its links resolved; each folder by both its forms, /private/tmp and /tmp
 * alike (normalPath).
 */
export function holderOf(folders: readonly string[]): (path: string) => { folder: string; rel: string } | undefined {
    const byForm = new Map<string, string>();
    for (const f of folders) for (const form of [f, canonical(f)]) {
        const n = normalPath(form);
        if (n && !byForm.has(n)) byForm.set(n, f);
    }
    const forms = [...byForm.keys()];
    const find = (p: string) => {
        const n = normalPath(p);
        const w = n ? worktreeOf(n, forms) : undefined;
        const folder = w ? byForm.get(w) : undefined;
        return folder && n ? { folder, rel: posix.relative(w!, n) } : undefined;
    };
    return (p) => find(p) ?? find(canonical(p));
}

/**
 * Worktrees whose folders really are them (src/git/session-worktrees.ts: the same repository, its entry naming that folder,
 * not a link or a folder put in its place), checked once while the folder stays the same one (its device and inode).
 */
export class WorktreeChecks {
    /** For every session: many in one repository's worktrees would each check every one of them otherwise. */
    private static known = new Map<string, { at: string; checked: Checked }>();
    private static readonly MAX = 1024;

    async check(root: string, w: Worktree): Promise<Checked | undefined> {
        const st = await lstat(w.path).catch(() => undefined);
        if (!st?.isDirectory()) return undefined;
        const at = `${st.dev}:${st.ino}`;
        const key = `${root}\0${w.path}\0${w.main ? 1 : 0}`;
        const known = WorktreeChecks.known;
        const had = known.get(key);
        if (had?.at === at) return { ...had.checked, branch: w.branch };
        const found = await identify(root, w.path, w.main).catch(() => undefined);
        if (!found) {
            known.delete(key);
            return undefined;
        }
        const checked: Checked = { ...w, ...found };
        known.delete(key);
        known.set(key, { at, checked });
        if (known.size > WorktreeChecks.MAX) known.delete(known.keys().next().value!);
        return checked;
    }
}

/**
 * The checks src/git/session-worktrees.ts sessionWorktree makes, with this file's private runs (nothing inherited is traced):
 * the folder's repository is `root`'s, it is its own top level (not a link into another), its Git dir is an entry
 * of the repository's worktrees, and that entry's gitdir file names this folder.
 */
async function identify(root: string, path: string, main: boolean): Promise<{ real: string; gitDir: string } | undefined> {
    const deadline = Date.now() + 2000;
    const real = canonical(path);
    const ask = async (cwd: string, flags: string[]) => {
        const r = await run(cwd, ["rev-parse", ...flags], { deadline });
        const out = r.out.toString("utf-8").replace(/\n$/, "");
        return r.code === 0 && out ? canonical(out) : undefined;
    };
    const [expected, common, own, top] = await Promise.all([
        ask(root, ["--path-format=absolute", "--git-common-dir"]),
        ask(real, ["--path-format=absolute", "--git-common-dir"]),
        ask(real, ["--absolute-git-dir"]),
        ask(real, ["--show-toplevel"]),
    ]);
    if (!expected || common !== expected || !own || top !== real) return undefined;
    if (main) return own === expected ? { real, gitDir: own } : undefined;
    if (dirname(own) !== join(expected, "worktrees")) return undefined;
    const named = ((await gitFile(join(own, "gitdir"))) ?? "").replace(/\r?\n$/, "");
    return named && sameFolder(dirname(resolve(own, named)), path) ? { real, gitDir: own } : undefined;
}

function canonical(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return resolve(path);
    }
}

/**
 * A worktree's HEAD, branch and index (its file's stamp), in a hash: what a turn's start needs to know of a worktree
 * it may yet work in, without reading its files or its index (with a session in each of many worktrees, their indexes
 * change all the time). At the end, a reached worktree whose token changed counts as worked in: a `git status` alone
 * rewrites the index too, but it's read-only, so it doesn't reach one. UNKNOWN when it can't all be read in time.
 */
export async function token(w: Checked, deadline: number): Promise<string> {
    try {
        const index = join(w.gitDir, "index");
        // HEAD and its branch as the files say (no git started for each worktree, each turn); as git says otherwise.
        const read = await headOf(w.gitDir);
        const [head, ref, st] = await Promise.all([
            read ? { out: Buffer.from(read.oid) } : run(w.real, ["rev-parse", "--verify", "-q", "HEAD"], { deadline, pin: w }),
            read ? { out: Buffer.from(read.ref) } : run(w.real, ["symbolic-ref", "-q", "HEAD"], { deadline, pin: w }),
            lstat(index, { bigint: true }).catch(() => undefined),
        ]);
        if (Date.now() >= deadline) return UNKNOWN;
        const stamp = st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "-";
        return createHash("sha256").update(`${head.out.toString().trim()}\0${ref.out.toString().trim()}\0${stamp}`).digest("hex");
    } catch {
        return UNKNOWN;
    }
}

/** Bigger than any HEAD, ref or .git file Git writes. */
const GIT_FILE_MAX = 64 * 1024;
const PACKED_REFS_MAX = 256 * 1024 * 1024;

/**
 * A file of a Git dir, as text: read without waiting or following a link (a pipe or a link put there would hold up
 * every file read in the server, or point elsewhere). Null when there's nothing there; undefined when there's something
 * that can't be read so (git's asked then).
 */
async function gitFile(path: string, max = GIT_FILE_MAX): Promise<string | null | undefined> {
    const r = await readRegular(path, max);
    return r === null ? null : r?.buf?.toString("utf-8");
}

/** A Git dir's common dir: its own, or the one its commondir file names; undefined when that can't be read. */
async function commonOf(gitDir: string): Promise<string | undefined> {
    const named = await gitFile(join(gitDir, "commondir"));
    return named === undefined ? undefined : named === null ? gitDir : resolve(gitDir, named.trim());
}

/**
 * Whether a worktree's HEAD, branch or index was written since `since` (the file system's clock, in nanoseconds): what
 * its token, taken then, would show changed now, told by its files' times rather than by reading them. A branch that
 * moves is written to a file of its own (packed before or not); packed-refs written with no such file counts too.
 * Undefined when it can't be told (a reftable repository, HEAD unreadable).
 */
export async function movedSince(w: Checked, since: bigint): Promise<boolean | undefined> {
    const written = async (p: string) => {
        const st = await lstat(p, { bigint: true }).catch(() => undefined);
        return st === undefined ? undefined : st.ctimeNs >= since;
    };
    try {
        const common = await commonOf(w.gitDir);
        if (common === undefined) return undefined;
        if (await lstat(join(common, "reftable")).then(() => true, () => false)) return undefined;
        const head = await written(join(w.gitDir, "HEAD"));
        if (head !== false) return head;
        if ((await written(join(w.gitDir, "index"))) === true) return true;
        const text = (await gitFile(join(w.gitDir, "HEAD")))?.trim();
        if (text === undefined) return undefined;
        // Detached: HEAD's own file says it all.
        if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(text)) return false;
        const ref = /^ref: (refs\/\S+)$/.exec(text)?.[1];
        if (!ref || ref.split("/").includes("..")) return undefined;
        const loose = await written(join(common, ref));
        if (loose !== undefined) return loose;
        // Packed, or a branch with no commits yet (no packed-refs either).
        return (await written(join(common, "packed-refs"))) ?? false;
    } catch {
        return undefined;
    }
}

/**
 * A worktree's HEAD from its files: the commit (or "" for a branch with none yet) and the branch it's on ("" when
 * detached), as `rev-parse --verify HEAD` and `symbolic-ref HEAD` would say. Undefined when the files don't simply say
 * (a reftable repository, a ref to a ref): git's asked then.
 */
export async function headOf(gitDir: string): Promise<{ oid: string; ref: string } | undefined> {
    try {
        const common = await commonOf(gitDir);
        if (common === undefined) return undefined;
        if (await lstat(join(common, "reftable")).then(() => true, () => false)) return undefined;
        const head = (await gitFile(join(gitDir, "HEAD")))?.trim();
        if (head === undefined) return undefined;
        if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) return { oid: head, ref: "" };
        const ref = /^ref: (refs\/\S+)$/.exec(head)?.[1];
        if (!ref || ref.split("/").includes("..")) return undefined;
        const loose = await gitFile(join(common, ref));
        if (loose === undefined) return undefined;
        if (loose !== null) return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(loose.trim()) ? { oid: loose.trim(), ref } : undefined;
        const packed = await gitFile(join(common, "packed-refs"), PACKED_REFS_MAX);
        if (packed === undefined) return undefined;
        for (const line of (packed ?? "").split("\n")) {
            const m = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (\S+)$/.exec(line);
            if (m?.[2] === ref) return { oid: m[1]!, ref };
        }
        // A branch with no commits yet.
        return { oid: "", ref };
    } catch {
        return undefined;
    }
}

/**
 * Whether a file the worktree tracks or lists as new has changed since `since` (a time on the file system's own
 * clock, in nanoseconds): its ctime, which every write, rename and mode change moves and no tool can set back (an
 * mtime can be), so an edit, a rename-save or a new file each count. A tracked file that's gone counts when the
 * folder it was in changed since. Undefined when it can't all be read in time.
 */
export async function changedSince(w: Checked, since: bigint, deadline: number): Promise<boolean | undefined> {
    try {
        const listed = await run(w.real, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { deadline, maxBytes: 48 * 1024 * 1024, pin: w });
        if (listed.code || listed.cut) return undefined;
        // Without --directory, a trailing slash names a nested repository, not one of this checkout's files.
        const paths = [...new Set(listed.out.toString("utf-8").split("\0").filter((p) => p && !p.endsWith("/")))];
        const gone = new Set<string>();
        let next = 0, found = false, late = false;
        await Promise.all(Array.from({ length: Math.min(STAT_WIDTH, paths.length) }, async () => {
            while (next < paths.length && !found && !late) {
                if (Date.now() >= deadline) { late = true; return; }
                const p = paths[next++]!;
                const st = await lstat(join(w.real, p), { bigint: true }).catch(() => undefined);
                if (!st) gone.add(dirname(p));
                else if (st.ctimeNs >= since) found = true;
            }
        }));
        if (found) return true;
        if (late) return undefined;
        // Its nearest folder still there changed since: something in it was deleted or moved.
        for (let d of gone) for (;;) {
            const st = await lstat(join(w.real, d), { bigint: true }).catch(() => undefined);
            if (st?.isDirectory()) { if (st.ctimeNs >= since) return true; break; }
            if (d === "." || d === "") break;
            d = dirname(d);
        }
        return false;
    } catch {
        return undefined;
    }
}

/** `work`, or undefined once `ms` have passed (it's left to finish, and be thrown away). */
async function inTime<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.max(0, ms)); });
    try {
        return await Promise.race([work.catch(() => undefined), late]);
    } finally {
        clearTimeout(timer);
    }
}

const changeOf = (c: GitChangesInfo["files"][number]["change"]): NonNullable<TurnPlace["top"]>[number]["change"] => (c === "added" || c === "untracked" ? "added" : c === "deleted" ? "deleted" : "modified");

/**
 * Filters a turn response's `places` by `keep` (e.g. session worktree ownership) and then aggregates
 * `setAside` and `notes` from the session's own folder plus only the surviving visible places.
 */
export function applyVisiblePlaces(info: GitChangesInfo, keep?: (place: TurnPlace) => boolean): GitChangesInfo {
    if (!info.places?.length) return info;
    const places = keep ? info.places.filter(keep) : info.places;
    const aside = [...new Set([info.setAside, ...places.map((p) => p.setAside)].filter(Boolean))].join(" ");
    const notes = [...new Set([...(info.notes ?? []), ...places.flatMap((p) => p.notes ?? [])])];
    return {
        ...info,
        places,
        ...(aside ? { setAside: aside } : {}),
        ...(notes.length ? { notes } : {}),
    };
}

/**
 * Transported entries, in-memory buffers, and unreadable paths produced by `summarize`, keyed by the TurnPlace object
 * (never serialized), for `freeze`, which lets them go. `moved`: what TurnPlace.moved is to hold; `left`: those of
 * them the turn didn't write to, as an earlier turn left them (their bytes are in the session's store already).
 */
export const placeBaselines = new WeakMap<TurnPlace, { entries: Map<string, { old?: Entry; now?: Entry }>; bufs: Map<string, Buffer>; unreadable: Set<string>; moved?: Map<string, Entry | undefined>; left?: Set<string> }>();

/** What a turn did in a worktree it worked in, as far as it's known (summarize). */
export interface TurnInPlace {
    /** When the turn began (Date.now()), for the worktree's record of where its HEAD was. */
    startedAt: number;
    /** When it ended (its end was asked for): a commit there after it isn't its. */
    endedAt?: number;
    /** When it began on the file system's clock (TurnCapture.since): a file written after it changed during the turn. */
    since?: bigint;
    /** Where its reflog ended as the turn began (reflogMark). */
    mark?: ReflogMark;
    /** Where its reflog ended as the turn ended (folderReflogMark). */
    endMark?: ReflogMark;
    /**
     * The files the turn wrote there, relative to it, when its every write there named its file (an edit, not a
     * command): only these are its. Otherwise, any file written there during the turn is counted.
     */
    files?: ReadonlySet<string>;
    /** Files (relative to it) other sessions' edits wrote there while it ran: theirs, unless it edited them too. */
    theirs?: ReadonlySet<string>;
    /** Files as the session's earlier turns left them there (PriorFiles): what this turn starts from, for those. */
    prior?: PriorFiles;
}

/**
 * A worktree's files as a session's earlier turns left them, where nothing but commits has moved its HEAD since: a turn
 * starts from these, not from the commit, so what an earlier turn wrote there and didn't commit isn't counted again
 * (a later turn that only commits it changed nothing). `load` reads their bytes, kept with the session.
 */
export interface PriorFiles {
    entries: ReadonlyMap<string, Entry | undefined>;
    load: (oids: string[]) => Promise<Map<string, Buffer>>;
}

/** Reads `paths` from commit `treeish` in `w` via pinned `git ls-tree`. */
async function lsTreeEntries(w: Checked, treeish: string, paths: readonly string[], deadline: number): Promise<Map<string, Entry | undefined>> {
    const out = new Map<string, Entry | undefined>();
    for (const p of paths) out.set(p, undefined);
    if (!paths.length) return out;
    const r = await run(w.real, ["ls-tree", "-z", "-r", treeish, "--", ...paths], { deadline, maxBytes: 16 * 1024 * 1024, pin: w }).catch(() => undefined);
    if (!r || r.code || r.cut) return out;
    for (const rec of r.out.toString("utf-8").split("\0")) {
        const m = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/s.exec(rec);
        if (m) out.set(m[3]!, { mode: m[1]!, oid: m[2]! });
    }
    return out;
}

/** Reads the current on-disk entries (hashed with `algo`, without following symlinks) for `paths` in `w`. Tracks unreadable/oversized/non-file paths separately from absent files so `freeze` never persists a false deletion. */
async function worktreeDiskEntries(w: Checked, paths: readonly string[], algo: "sha1" | "sha256", deadline: number): Promise<{ entries: Map<string, Entry | undefined>; bufs: Map<string, Buffer>; unreadable: Set<string> }> {
    const entries = new Map<string, Entry | undefined>();
    const bufs = new Map<string, Buffer>();
    const unreadable = new Set<string>();
    for (const p of paths) {
        if (Date.now() > deadline) { unreadable.add(p); entries.set(p, undefined); continue; }
        const parts = p.split("/");
        let linked = false;
        for (let i = 1; i < parts.length; i++) {
            if ((await lstat(join(w.real, ...parts.slice(0, i))).catch(() => undefined))?.isSymbolicLink()) { linked = true; break; }
        }
        if (linked) { unreadable.add(p); entries.set(p, undefined); continue; }
        const abs = join(w.real, p);
        const st = await lstat(abs).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" || e.code === "ENOTDIR" ? null : undefined));
        if (st === null) { entries.set(p, undefined); continue; }
        if (!st) { unreadable.add(p); entries.set(p, undefined); continue; }
        if (st.isSymbolicLink()) {
            const target = await readlink(abs, { encoding: "buffer" }).catch(() => undefined);
            if (!target) { unreadable.add(p); entries.set(p, undefined); continue; }
            const oid = blobId(target, algo);
            entries.set(p, { mode: "120000", oid, size: target.length });
            bufs.set(oid, target);
        } else if (st.isFile()) {
            const r = await readRegular(abs, MAX_SNAPSHOT_BYTES);
            if (!r?.buf) { unreadable.add(p); entries.set(p, undefined); continue; }
            const oid = blobId(r.buf, algo);
            entries.set(p, { mode: st.mode & 0o111 ? "100755" : "100644", oid, size: r.buf.length });
            bufs.set(oid, r.buf);
        } else {
            unreadable.add(p);
            entries.set(p, undefined);
        }
    }
    return { entries, bufs, unreadable };
}

/** Checks which of `paths` in `w` Git stores without EOL or filter conversion. */
async function storedAsIsInWorktree(w: Checked, paths: readonly string[], deadline: number): Promise<Set<string>> {
    const out = new Set<string>();
    if (!paths.length) return out;
    const cfg = await run(w.real, ["config", "-z", "--get", "core.autocrlf"], { deadline, pin: w }).catch(() => undefined);
    const autocrlf = cfg && !cfg.code && /^(true|input|yes|on|1)$/i.test(cfg.out.toString("utf-8").replace(/\0$/, "").trim());
    const attrs = await git(w.real, ["check-attr", "-z", "--stdin", "text", "eol", "crlf", "filter", "ident", "working-tree-encoding"], {
        input: paths.join("\0") + "\0",
        deadline,
        privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", GIT_DIR: w.gitDir, GIT_WORK_TREE: w.real },
    }).catch(() => undefined);
    if (!attrs || attrs.code || attrs.cut) return out;
    const converts = new Set<string>();
    const unsetText = new Set<string>();
    const fields = attrs.out.toString("utf-8").split("\0");
    for (let i = 0; i + 2 < fields.length; i += 3) {
        const [path, attr, val] = [fields[i]!, fields[i + 1]!, fields[i + 2]!];
        if (attr === "text" && val === "unset") { unsetText.add(path); continue; }
        if (val !== "unset" && val !== "unspecified") converts.add(path);
    }
    for (const p of paths) if (!converts.has(p) && (!autocrlf || unsetText.has(p))) out.add(p);
    return out;
}

interface PlaceDiffOptions {
    from: string;
    paths: readonly string[];
    startMark?: ReflogMark;
    endMark?: ReflogMark;
    spans?: readonly (readonly [number, number])[];
    ranges?: readonly ReflogRange[];
    resetDecisions?: ReadonlyMap<string, ResetDecision>;
    moves?: readonly BroughtMove[];
    ownCommits?: readonly [string, string][];
    path?: string;
    ignoreWhitespace?: boolean;
    full?: boolean;
    prior?: PriorFiles;
    deadline: number;
}

interface PlaceDiff {
    info: GitChangesInfo;
    entries?: Map<string, { old?: Entry; now?: Entry }>;
    bufs?: Map<string, Buffer>;
    unreadable?: Set<string>;
    resets?: Record<string, ResetDecision>;
    /**
     * Where HEAD was moved in the span: the files among `paths` that the session's earlier turns left there (`prior`)
     * and the span didn't change itself, each as it is now: as a move left it (a switch away from the branch it was
     * committed on took it out of the folder), or as it was.
     */
    moved?: Map<string, Entry | undefined>;
}

/**
 * Diffs `paths` in another worktree `w` from commit `from`, transporting the baseline across any external Git
 * transitions (merges, pulls, rebases, checkouts, resets) recorded in `w`'s reflog during the span.
 * When no external transitions occurred, delegates directly to `gitChanges`.
 */
export async function transportedPlaceDiff(w: Checked, o: PlaceDiffOptions): Promise<PlaceDiff | undefined> {
    let moves = o.moves;
    let ownCommits = o.ownCommits;
    if (moves === undefined) {
        const entries = await readReflogEntries(w.gitDir, { start: o.startMark, end: o.endMark, spans: o.spans, ranges: o.ranges });
        const classified = await classifyReflogMoves(w.real, entries, o.deadline, w);
        moves = classified.moves;
        ownCommits = classified.ownCommits;
    }
    const prior = o.prior && o.paths.some((p) => o.prior!.entries.has(p)) ? o.prior : undefined;
    if (!moves.length && !prior) {
        const info = await inTime(
            gitChanges(w.real, { scope: "branch", from: o.from, only: o.paths, path: o.path, ignoreWhitespace: o.ignoreWhitespace, full: o.full }, undefined, { gitDir: w.gitDir }),
            o.deadline - Date.now(),
        );
        return info ? { info } : undefined;
    }
    const algo: "sha1" | "sha256" = o.from.length === 64 ? "sha256" : "sha1";
    const pinEnv = { GIT_NO_REPLACE_OBJECTS: "1", GIT_DIR: w.gitDir, GIT_WORK_TREE: w.real };
    const work = new PlaceComparison(w, o, algo, pinEnv);
    return work.compare(moves, ownCommits, prior);
}

class PlaceComparison {
    private readonly startCache = new Map<string, Entry | undefined>();
    private readonly diskCache = new Map<string, Entry | undefined>();
    private readonly diskBufs = new Map<string, Buffer>();
    private readonly diskUnreadable = new Set<string>();

    constructor(
        private readonly w: Checked,
        private readonly o: PlaceDiffOptions,
        private readonly algo: "sha1" | "sha256",
        private readonly pinEnv: Record<string, string>,
    ) {}

    private readonly getStart = async (ps: readonly string[]) => {
        const { startCache, w, o } = this;
        const missing = ps.filter((p) => !startCache.has(p));
        if (missing.length) for (const [p, e] of await lsTreeEntries(w, o.from, missing, o.deadline)) startCache.set(p, e);
        return new Map(ps.map((p) => [p, startCache.get(p)]));
    };

    private readonly getEnd = async (ps: readonly string[]) => {
        const { diskCache, diskBufs, diskUnreadable, w, algo, o } = this;
        const missing = ps.filter((p) => !diskCache.has(p));
        if (missing.length) {
            const { entries, bufs, unreadable } = await worktreeDiskEntries(w, missing, algo, o.deadline);
            for (const [p, e] of entries) diskCache.set(p, e);
            for (const [id, b] of bufs) diskBufs.set(id, b);
            for (const p of unreadable) diskUnreadable.add(p);
        }
        return new Map(ps.map((p) => [p, diskCache.get(p)]));
    };

    async compare(moves: readonly BroughtMove[], ownCommits?: PlaceDiffOptions["ownCommits"], prior?: PriorFiles): Promise<PlaceDiff> {
        const { w, o, algo, pinEnv, startCache, diskCache, diskBufs, diskUnreadable, getStart, getEnd } = this;
        // As an earlier turn of the session left a file, where it did: its bytes are the session's, not the repository's.
        if (prior) {
            const left = o.paths.filter((p) => prior.entries.has(p));
            for (const p of left) startCache.set(p, prior.entries.get(p));
            const oids = left.map((p) => prior.entries.get(p)).filter((e): e is Entry => !!e && e.mode !== "160000").map((e) => e.oid);
            if (oids.length) for (const [id, b] of await prior.load([...new Set(oids)]).catch(() => new Map<string, Buffer>())) diskBufs.set(id, b);
        }

        const transported = await transportBaseline({
            root: w.real,
            algo,
            moves,
            ownCommits,
            getStart,
            getEnd,
            readEnv: pinEnv,
            extraBlobs: diskBufs,
            isUnreadable: (p) => diskUnreadable.has(p),
            resetDecisions: o.resetDecisions,
            storedAsIs: (ps, dl) => storedAsIsInWorktree(w, ps, dl),
            pin: w,
            deadline: o.deadline,
        });

        const wanted = o.path !== undefined ? o.paths.filter((p) => p === o.path) : [...o.paths];
        await Promise.all([getStart(wanted), getEnd(wanted)]);
        const allBufs = new Map<string, Buffer>([...diskBufs, ...transported.syntheticBlobs]);
        const { changes, candidates } = await this.compareFiles(wanted, transported, allBufs);
        const info = await this.renderChanges(changes, transported, allBufs);
        const own = new Set(candidates.map((c) => c.path));
        const moved = new Map<string, Entry | undefined>();
        if (prior && moves.length) for (const p of wanted) if (prior.entries.has(p) && !own.has(p)) moved.set(p, diskCache.get(p));
        return { info, entries: new Map(changes.filter((c) => !c.note).map((c) => [c.path, { old: c.old, now: c.now }])), bufs: allBufs, unreadable: diskUnreadable, ...(transported.resets ? { resets: transported.resets } : {}), ...(moved.size ? { moved } : {}) };
    }

    private async compareFiles(wanted: string[], transported: TransportResult, allBufs: Map<string, Buffer>) {
        const { w, o, algo, pinEnv, startCache, diskCache, diskUnreadable } = this;
        // Compare each wanted path's transported baseline against disk (with EOL/filter handling).
        const candidates: { path: string; old?: Entry; now?: Entry; fromCommit: boolean; note?: string }[] = [];
        for (const p of wanted) {
            const b = transported.baseline.get(p);
            const old = b ? b.entry : startCache.get(p);
            const now = diskCache.get(p);
            if (diskUnreadable.has(p)) {
                candidates.push({ path: p, old, now: undefined, fromCommit: !!b?.fromCommit, note: "File could not be read or exceeds the size limit." });
                continue;
            }
            if (sameEntry(old, now)) continue;
            candidates.push({ path: p, old, now, fromCommit: !!b?.fromCommit });
        }

        const isFileMode = (m?: string) => m === "100644" || m === "100755";
        const eolCheck = candidates.filter((c) => !c.note && c.old && c.now && isFileMode(c.old.mode) && isFileMode(c.now.mode));
        const drop = new Set<string>();
        const overrideOld = new Map<string, Entry>();
        const overrideNow = new Map<string, Entry>();
        if (eolCheck.length) {
            const asIs = await storedAsIsInWorktree(w, eolCheck.map((c) => c.path), o.deadline);
            const converted = eolCheck.filter((c) => !asIs.has(c.path));
            if (converted.length) {
                const filtered = await nonByteComparable(w.real, converted.map((c) => c.path), o.deadline, w);
                for (const c of converted) {
                    if (!filtered.has(c.path)) continue;
                    const committed = transported.ownCommitBlobs?.get(c.path);
                    if (committed && !sameEntry(c.old, committed)) {
                        // Its bytes as the turn committed them; its mode as it is now (made executable after the commit).
                        overrideNow.set(c.path, { ...committed, mode: c.now!.mode });
                    } else if (!c.fromCommit || c.old!.mode !== c.now!.mode) {
                        // Unrelated filtered file (or mode change on a filtered file) edited uncommitted: keep listed with a
                        // filter-safe note rather than diffing raw smudged working-tree bytes against the repository's stored blob.
                        const modeNote = c.old!.mode !== c.now!.mode ? `Mode changed (${c.old!.mode} → ${c.now!.mode}). ` : "";
                        c.note = `${modeNote}Uses a repository filter or encoding and may have changed on disk. Its diff isn't shown, because comparing it would mean running that filter.`;
                        diskUnreadable.add(c.path);
                    } else {
                        drop.add(c.path);
                    }
                }
                const eolOnly = converted.filter((c) => !filtered.has(c.path));
                if (eolOnly.length) {
                    const needOld = eolOnly.map((c) => c.old!.oid).filter((id) => !allBufs.has(id));
                    if (needOld.length) {
                        const loaded = await blobs(w.real, [...new Set(needOld)], o.deadline, pinEnv).catch(() => new Map<string, Buffer>());
                        for (const [id, b] of loaded) allBufs.set(id, b);
                    }
                    for (const c of eolOnly) {
                        const oldBuf = allBufs.get(c.old!.oid);
                        const nowBuf = allBufs.get(c.now!.oid);
                        if (!oldBuf || !nowBuf) continue;
                        const lfOld = normalizeLf(oldBuf);
                        const lfNow = normalizeLf(nowBuf);
                        if (lfOld.equals(lfNow) && c.old!.mode === c.now!.mode) {
                            drop.add(c.path);
                        } else {
                            if (!lfOld.equals(oldBuf)) {
                                const oid = blobId(lfOld, algo);
                                allBufs.set(oid, lfOld);
                                overrideOld.set(c.path, { mode: c.old!.mode, oid, size: lfOld.length });
                            }
                            if (!lfNow.equals(nowBuf)) {
                                const nid = blobId(lfNow, algo);
                                allBufs.set(nid, lfNow);
                                overrideNow.set(c.path, { mode: c.now!.mode, oid: nid, size: lfNow.length });
                            }
                        }
                    }
                }
            }
        }

        const changes: Change[] = [];
        for (const c of candidates) {
            if (drop.has(c.path)) continue;
            const old = overrideOld.get(c.path) ?? c.old;
            const now = overrideNow.get(c.path) ?? c.now;
            if (!c.note && sameEntry(old, now)) continue;
            changes.push({
                path: c.path,
                old,
                now,
                indexed: true,
                change: c.note ? "modified" : !old ? "added" : !now ? "deleted" : old.mode.slice(0, 3) !== now.mode.slice(0, 3) ? "typechange" : "modified",
                note: c.note,
                kind: (now ?? old)?.mode === "120000" ? "link" : undefined,
            });
        }
        changes.sort((a, b) => a.path.localeCompare(b.path));
        return { changes, candidates };
    }

    private async renderChanges(changes: Change[], transported: TransportResult, allBufs: Map<string, Buffer>) {
        const { w, o, algo, pinEnv } = this;
        const listed = o.path !== undefined ? changes.slice(0, 1) : changes.slice(0, 300);
        // Size any commit blobs not already in memory.
        const needSize = listed.flatMap((c) => [c.old, c.now]).filter((e): e is Entry => !!e && e.mode !== "160000" && e.size === undefined && !allBufs.has(e.oid));
        if (needSize.length) {
            const r = await git(w.real, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], {
                input: [...new Set(needSize.map((e) => e.oid))].join("\n") + "\n",
                privateEnv: pinEnv,
                deadline: o.deadline,
            }).catch(() => undefined);
            if (r && !r.code) {
                const sizes = new Map<string, number>();
                for (const line of r.out.toString().split("\n")) {
                    const [oid, n] = line.split(" ");
                    if (oid && n && /^\d+$/.test(n)) sizes.set(oid, Number(n));
                }
                for (const e of needSize) e.size = sizes.get(e.oid);
            }
        }
        for (const c of listed) {
            for (const e of [c.old, c.now]) if (e && e.size === undefined && allBufs.has(e.oid)) e.size = allBufs.get(e.oid)!.length;
        }

        const files = await render(listed, {
            root: w.real,
            wt: new WorkTree(w.real, algo, true, () => {}, o.deadline),
            shown: (p) => p,
            single: o.path !== undefined,
            deadline: o.deadline,
            eolOf: () => undefined,
            indexOid: () => undefined,
            diff: { ignoreWhitespace: o.ignoreWhitespace, full: o.full },
            readBlobs: async (oids, until) => {
                const out = new Map<string, Buffer>();
                const missing: string[] = [];
                for (const oid of oids) {
                    const known = allBufs.get(oid);
                    if (known) out.set(oid, known);
                    else missing.push(oid);
                }
                if (missing.length) {
                    const found = await blobs(w.real, missing, until, pinEnv);
                    for (const [id, b] of found) out.set(id, b);
                }
                return out;
            },
        });
        const setAside = setAsideLine(transported.applied);
        const notes: string[] = [];
        if (transported.conflicts.length === 1) notes.push(`May include merged-in lines in ${transported.conflicts[0]}.`);
        else if (transported.conflicts.length > 1) notes.push(`May include merged-in lines in ${transported.conflicts.length} files.`);
        if (transported.ambiguousReset) notes.push("May include changes from a reset.");
        if (transported.unread) notes.push(NOTE_UNREAD);
        const info: GitChangesInfo = {
            repo: true,
            scope: "branch",
            base: { ref: o.from.slice(0, 12), sha: o.from },
            files,
            added: files.reduce((n, f) => n + f.added, 0),
            removed: files.reduce((n, f) => n + f.removed, 0),
            tracked: true,
            bases: [],
            more: o.path === undefined ? Math.max(0, changes.length - listed.length) : 0,
            ...(setAside ? { setAside } : {}),
            ...(notes.length ? { notes } : {}),
        };
        return info;
    }
}

/**
 * A worktree as a turn left it: what changed since the turn began, or since it was made (from the commit its HEAD was at
 * then, by its reflog), transported across any merges/pulls/rebases/checkouts/resets in it during the turn, for only the
 * files the turn wrote, or wrote to during it. Read the way the diff reader reads it (pinned, filter-safe). Out of time,
 * or with nothing to compare with, only where it is and its branch.
 */
export async function summarize(w: Checked, deadline: number, turn: TurnInPlace): Promise<TurnPlace> {
    const place: TurnPlace = { path: w.path, ...(w.main ? { main: true as const } : {}), ...(w.branch ? { branch: w.branch } : {}) };
    const from = await headAt(w, turn.startedAt, turn.since, turn.mark);
    const endMark = turn.endMark ?? (await folderReflogMark(w.real));
    /** What can't be told apart there, said with the place whatever else is known of it. */
    const said: string[] = [];
    const entries = await readReflogEntries(w.gitDir, { start: turn.mark, end: endMark, spans: [[turn.startedAt, turn.endedAt ?? Date.now()]], onUnread: () => said.push(NOTE_UNREAD) });
    if (!from) return said.length ? { ...place, notes: said } : place;
    const classified = await classifyReflogMoves(w.real, entries, deadline, w);
    // More moves than are read, or a merge base Git couldn't give.
    if (classified.unread) said.push(NOTE_UNREAD);
    // Its own commits there during it (not merges, fast-forwards, pulls or rebases); an edit makes none.
    const ownFiles = new Set<string>();
    let ownCommits = 0;
    if (!turn.files) {
        ownCommits = classified.ownCommits.length;
        for (const [a, b] of classified.ownCommits.slice(0, MAX_MOVES)) {
            for (const p of (await diffTreeEntries(w.real, a, b, deadline, w)).keys()) ownFiles.add(p);
        }
    }
    // What's not committed now, read as the diff reader reads it (no repository program runs): written during the turn, its.
    // Every one of them (not a list cut at its first 300), names only; a file moved, both its names.
    const open = turn.files ? undefined : await inTime(gitChanges(w.real, { scope: "uncommitted", names: true }, undefined, { gitDir: w.gitDir }), deadline - Date.now());
    if (!turn.files && !open?.repo) return place;
    // And what the session's earlier turns left changed there: one this turn put back (a checkout of the files, a stash)
    // isn't among what's uncommitted now.
    const candidates = turn.files ? [...turn.files] : [...new Set([...ownFiles, ...(open!.allNames ?? []), ...(turn.prior?.entries.keys() ?? [])])];
    const during = await writtenSince(w, candidates, turn.since, deadline);
    const written = (p: string) => during === undefined || during.has(p);
    const mine = candidates.filter((p) => (turn.files ? written(p) : !turn.theirs?.has(p) && (ownFiles.has(p) || written(p))));
    // Just those, from where it stood as the turn began, transported across any external moves.
    // Even with zero own files, run transport when external moves happened so `setAside` and `endMark` are recorded.
    const result = mine.length || classified.moves.length
        ? await transportedPlaceDiff(w, { from, paths: mine, moves: classified.moves, ownCommits: classified.ownCommits, prior: turn.prior, deadline })
        : undefined;
    const info = result?.info;
    if ((mine.length || classified.moves.length) && (!info?.repo || !info.base)) return place;
    const ours = info?.files ?? [];
    // Past the list's cap (more than 300 of its own): every one of those it picked that differs. Where its start was
    // carried (across a move, or from what an earlier turn left), those that comparison found, with the ones it couldn't
    // read; else by name only (none read).
    const listed = new Set(ours.map((f) => f.path));
    const all = info?.more && !result?.entries ? await inTime(gitChanges(w.real, { scope: "branch", from, only: mine, names: true }, undefined, { gitDir: w.gitDir }), deadline - Date.now()) : undefined;
    const past = (!info?.more ? [] : result?.entries ? [...new Set([...result.entries.keys(), ...(result.unreadable ?? [])])] : (all?.allNames ?? [])).filter((p) => !listed.has(p) && mine.includes(p));
    place.from = from;
    place.files = ours.length + (info?.more ?? 0);
    place.added = ours.reduce((n, f) => n + f.added, 0);
    place.removed = ours.reduce((n, f) => n + f.removed, 0);
    place.top = [...ours].sort((a, b) => b.added + b.removed - (a.added + a.removed)).slice(0, TOP).map((f) => ({ path: f.path, change: changeOf(f.change), added: f.added, removed: f.removed }));
    place.paths = [...listed, ...past];
    const renamed = ours.filter((f) => f.from !== undefined);
    if (renamed.length) place.renamed = Object.fromEntries(renamed.map((f) => [f.path, f.from!]));
    if (ownCommits) place.commits = ownCommits;
    if (info?.setAside) place.setAside = info.setAside;
    // A merge left unfinished as it ends hasn't moved HEAD: what it put in the folder can't be told from the turn's
    // work, where it lists any.
    if (place.files && (await lstat(join(w.gitDir, "MERGE_HEAD")).catch(() => undefined))) said.push(NOTE_UNFINISHED_MERGE);
    if (place.files && (await rebaseUnderWay(w.gitDir)) !== undefined) said.push(NOTE_UNFINISHED_REBASE);
    const notes = [...new Set([...(info?.notes ?? []), ...said])];
    if (notes.length) place.notes = notes;
    if (turn.mark) place.startMark = turn.mark;
    if (endMark) place.endMark = endMark;
    if (result?.resets && Object.keys(result.resets).length) place.resets = result.resets;
    // Where HEAD was moved, every file the session's earlier turns left there that isn't this turn's own work is kept
    // with the place (TurnPlace.moved), the ones no move touched too (not written during the turn: as they were left).
    // The turn after reads what was left there no further back than a move (leftThere), so it finds them here.
    const moved = new Map(result?.moved), left = new Set<string>();
    if (turn.prior && classified.moves.length && during && !turn.files && result?.entries) {
        for (const [p, e] of turn.prior.entries) {
            if (during.has(p) || moved.has(p) || result.entries.has(p) || result.unreadable?.has(p)) continue;
            moved.set(p, e);
            left.add(p);
        }
    }
    if (result?.entries && result.bufs) placeBaselines.set(place, { entries: result.entries, bufs: result.bufs, unreadable: result.unreadable ?? new Set(), ...(moved.size ? { moved, left } : {}) });
    return place;
}

/**
 * Of `paths` (relative to the worktree), those written since `since`, by their ctime; one that's gone, when the
 * nearest folder above it that's still there changed since. Undefined when it can't be told (no time to go by).
 */
async function writtenSince(w: Checked, paths: readonly string[], since: bigint | undefined, deadline: number): Promise<Set<string> | undefined> {
    if (since === undefined) return undefined;
    const out = new Set<string>();
    let next = 0, late = false;
    await Promise.all(Array.from({ length: Math.min(STAT_WIDTH, paths.length) }, async () => {
        while (next < paths.length && !late) {
            if (Date.now() >= deadline) { late = true; return; }
            const p = paths[next++]!;
            const st = await lstat(join(w.real, p), { bigint: true }).catch(() => undefined);
            if (st) { if (st.ctimeNs >= since) out.add(p); continue; }
            for (let d = dirname(p); ; d = dirname(d)) {
                const at = await lstat(join(w.real, d), { bigint: true }).catch(() => undefined);
                if (at?.isDirectory()) { if (at.ctimeNs >= since) out.add(p); break; }
                if (d === "." || d === "") break;
            }
        }
    }));
    return late ? undefined : out;
}

/** Where a worktree's HEAD reflog ended, and the Git dir it's in, as a turn began. */
export interface ReflogMark {
    gitDir: string;
    size: number;
}

/**
 * Where a worktree's reflog ends now (headAt), read as a turn begins without starting git or checking the worktree: its
 * Git dir as its .git names it, and the size of the reflog there. It's taken as the worktree's only once that Git dir
 * is the one its check finds. Undefined when there's no telling.
 */
export async function reflogMark(w: Worktree): Promise<ReflogMark | undefined> {
    try {
        let gitDir = join(w.path, ".git");
        // A linked worktree's .git names its git dir; a main checkout's may too (its git dir kept elsewhere).
        const named = /^gitdir: (.+?)\r?\n?$/.exec((await gitFile(gitDir)) ?? "")?.[1];
        if (named) gitDir = resolve(w.path, named);
        else if (!w.main) return undefined;
        const st = await lstat(join(gitDir, "logs", "HEAD")).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : undefined));
        if (st === undefined || (st && !st.isFile())) return undefined;
        return { gitDir, size: st ? st.size : 0 };
    } catch {
        return undefined;
    }
}

/** Where a repository or linked worktree's HEAD reflog ends now, without spawning git. */
export async function folderReflogMark(folder: string): Promise<ReflogMark | undefined> {
    try {
        let gitDir = join(folder, ".git");
        const named = /^gitdir: (.+?)\r?\n?$/.exec((await gitFile(gitDir)) ?? "")?.[1];
        if (named) gitDir = resolve(folder, named);
        else if (!(await lstat(gitDir).catch(() => undefined))?.isDirectory()) return undefined;
        const st = await lstat(join(gitDir, "logs", "HEAD")).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : undefined));
        if (st === undefined || (st && !st.isFile())) return undefined;
        return { gitDir, size: st ? st.size : 0 };
    } catch {
        return undefined;
    }
}

/**
 * The files a worktree's own commits changed while any of `spans` ran (Date.now() times, [from, to]), by its reflog's
 * times (to the second), or after `mark`: commits, cherry-picks and reverts; not merges, fast-forwards, pulls, rebases,
 * checkouts or resets.
 */
export async function committedWhile(w: Checked, spans: readonly (readonly [number, number])[], deadline: number, mark?: ReflogMark): Promise<{ files: Set<string>; commits: number; last: Map<string, string> }> {
    const files = new Set<string>();
    const last = new Map<string, string>();
    const entries = await readReflogEntries(w.gitDir, { start: mark, spans });
    const { ownCommits } = await classifyReflogMoves(w.real, entries, deadline, w);
    for (const [a, b] of ownCommits.slice(0, MAX_MOVES)) {
        for (const f of (await diffTreeEntries(w.real, a, b, deadline, w)).keys()) {
            files.add(f);
            last.set(f, b);
        }
    }
    return { files, commits: ownCommits.length, last };
}

/** Commits read for one turn, at most. */
const MAX_MOVES = 64;

/** A reflog line: the commit before, the commit after, who, when (seconds) and the zone. */
const REFLOG_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [^\t]*> (\d+) [+-]\d{4}\t/;
const REFLOG_MAX = 16 * 1024 * 1024;

/**
 * The commit a worktree's HEAD was at when a turn began (`startedAt`, Date.now()): before the first move its reflog
 * records after then, or where it is now when none is. Git stamps its reflog to the second, so a move in the second
 * the turn began is taken as before it: an agent's first commit comes after its model has answered. Undefined when that can't be told: no commit then (a branch with none yet), a
 * HEAD that moved with no reflog to say from where, or files that don't simply say.
 */
export async function headAt(w: Checked, startedAt: number, since?: bigint, mark?: ReflogMark): Promise<string | undefined> {
    const now = await headOf(w.gitDir);
    if (!now) return undefined;
    const log = await readRegular(join(w.gitDir, "logs", "HEAD"), REFLOG_MAX).catch(() => undefined);
    // Where its reflog ended as the turn began, if that was this worktree's: the first move after it is the turn's first.
    if (log?.buf && mark && Number.isSafeInteger(mark.size) && mark.size >= 0 && log.buf.length >= mark.size && (await realpath(mark.gitDir).catch(() => undefined)) === w.gitDir) {
        for (const line of log.buf.subarray(mark.size).toString("utf-8").split("\n")) {
            const m = REFLOG_LINE.exec(line);
            // Its first entry (all zeros before): where it was made.
            if (m) return /^0+$/.test(m[1]!) ? m[2] : m[1];
        }
        return now.oid || undefined;
    }
    const from = Math.floor(startedAt / 1000);
    if (log?.buf) {
        for (const line of log.buf.toString("utf-8").split("\n")) {
            const m = REFLOG_LINE.exec(line);
            if (!m || Number(m[3]) <= from) continue;
            return /^0+$/.test(m[1]!) ? m[2] : m[1];
        }
        return now.oid || undefined;
    }
    // No reflog: only a HEAD that hasn't moved since says where it was.
    const moved = await movedSince(w, since ?? BigInt(startedAt) * 1_000_000n).catch(() => undefined);
    return moved === false && now.oid ? now.oid : undefined;
}

/**
 * When a worktree was there by, in seconds: its reflog's first entry (where it was made, unless older ones were
 * expired). Undefined when it has none.
 */
export async function madeAt(w: Checked): Promise<number | undefined> {
    // Its first line only: not waiting on a pipe there, nor following a link.
    const fh = await open(join(w.gitDir, "logs", "HEAD"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!fh) return undefined;
    try {
        if (!(await fh.stat()).isFile()) return undefined;
        const buf = Buffer.alloc(4096);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        // (`git worktree add` writes that one with no message: no tab after the zone.)
        const m = /^(?:[0-9a-f]{40}|[0-9a-f]{64}) (?:[0-9a-f]{40}|[0-9a-f]{64}) [^\t\n]*> (\d+) [+-]\d{4}(?:\t|\n|$)/.exec(buf.subarray(0, bytesRead).toString("utf-8"));
        return m ? Number(m[1]) : undefined;
    } finally {
        await fh.close().catch(() => {});
    }
}

/** Runs `work` on each of `items`, `width` at a time. */
export async function eachLimited<T, R>(items: readonly T[], width: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await work(items[i]!);
        }
    }));
    return out;
}
