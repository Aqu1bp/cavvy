// The other worktrees of a session's repository that a turn works in: an agent that entered one, sub-agents
// that each made their own. A turn's snapshot covers only the session's own folder (turn-snapshots.ts), so
// as a turn starts every worktree inside the main checkout's folder (.claude/worktrees, say) gets a token: its
// HEAD, branch and index file's stamp, without reading its files or its index. As it ends, a worktree the turn reached
// whose token changed, that appeared, or with a file changed since it began (by ctime) was worked in; it's summed
// up as the diff reader shows another worktree (git-changes.ts, branch scope): its branch against the main
// branch, committed or not. Only reached worktrees have their files read, so many sessions in many worktrees of
// a large repository don't each read all of them every turn.
//
// As in the snapshot, nothing here runs a program the repository names: no `git status` or working-tree diff
// (a clean or process filter would run), only listings and stat; the summary is the diff reader's own pinned,
// filter-safe read. A worktree is read only once its folder is checked to be that worktree (as session-worktrees.ts checks).

import { createHash } from "crypto";
import { lstatSync, realpathSync } from "fs";
import { lstat, realpath } from "fs/promises";
import { dirname, join, posix, relative, resolve } from "path";
import { git, gitChanges, readRegular, readRegularSync } from "../server/git-changes";
import type { GitChangesInfo, TurnPlace } from "../server/protocol";
import { sameFolder } from "../server/session-worktrees";
import { normalPath, worktreeOf } from "../server/worktree-agents";

/**
 * Worktrees marked as a turn begins (where each one's reflog ends, kept with the turn), at most. The rest listed then are
 * still looked at as it ends, when it reached them: from where their HEAD was by their reflog's times (headAt).
 */
export const MAX_PLACES = 16;
/**
 * The diff reader's answer for a worktree, as a turn's place there (summarize): only the turn's files, when it kept
 * their names, and answered as that turn's.
 */
export function turnInPlace(info: GitChangesInfo, place: TurnPlace, turnId: number): GitChangesInfo {
    const out: GitChangesInfo = { ...info, scope: "turn", turnId };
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

/** A worktree whose folder session-worktrees.ts found to be that worktree: its real folder and its own Git dir. */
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
    for (const w of places) {
        if (!within(w.path, root)) continue;
        const rel = relative(root, w.path);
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
 * Worktrees whose folders really are them (session-worktrees.ts: the same repository, its entry naming that folder,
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
 * The checks session-worktrees.ts sessionWorktree makes, with this file's private runs (nothing inherited is traced):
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
    /**
     * The files the turn wrote there, relative to it, when its every write there named its file (an edit, not a
     * command): only these are its. Otherwise, any file written there during the turn is counted.
     */
    files?: ReadonlySet<string>;
    /** Files (relative to it) other sessions' edits wrote there while it ran: theirs, unless it edited them too. */
    theirs?: ReadonlySet<string>;
}

/**
 * A worktree as a turn left it: what changed since the turn began, or since it was made (from the commit its HEAD was at
 * then, by its reflog), only the files the turn wrote, or wrote to during it. Read the way the diff reader reads it
 * (pinned, filter-safe). Out of time, or with nothing to compare with, only where it is and its branch.
 */
export async function summarize(w: Checked, deadline: number, turn: TurnInPlace): Promise<TurnPlace> {
    const place: TurnPlace = { path: w.path, ...(w.main ? { main: true as const } : {}), ...(w.branch ? { branch: w.branch } : {}) };
    const from = await headAt(w, turn.startedAt, turn.since, turn.mark);
    if (!from) return place;
    // Its own commits there during it (its reflog: not merges, fast-forwards, pulls or rebases, which bring others' work);
    // an edit makes none, so commits there during a turn that only edited (another session's) aren't its.
    const own = turn.files ? { files: new Set<string>(), commits: 0 } : await committedWhile(w, [[turn.startedAt, turn.endedAt ?? Date.now()]], deadline, turn.mark);
    // What's not committed now, read as the diff reader reads it (no repository program runs): written during the turn, its.
    // Every one of them (not a list cut at its first 300), names only; a file moved, both its names.
    const open = turn.files ? undefined : await inTime(gitChanges(w.real, { scope: "uncommitted", names: true }, undefined, { gitDir: w.gitDir }), deadline - Date.now());
    if (!turn.files && !open?.repo) return place;
    const candidates = turn.files ? [...turn.files] : [...new Set([...own.files, ...(open!.allNames ?? [])])];
    const during = await writtenSince(w, candidates, turn.since, deadline);
    const written = (p: string) => during === undefined || during.has(p);
    const mine = candidates.filter((p) => (turn.files ? written(p) : !turn.theirs?.has(p) && (own.files.has(p) || written(p))));
    // Just those, from where it stood as the turn began: before the list's cap, however much else changed there.
    const info = mine.length ? await inTime(gitChanges(w.real, { scope: "branch", from, only: mine }, undefined, { gitDir: w.gitDir }), deadline - Date.now()) : undefined;
    if (mine.length && (!info?.repo || !info.base)) return place;
    const ours = info?.files ?? [];
    // Past the list's cap (more than 300 of its own): every one of those it picked that differs, names only (none read).
    const listed = new Set(ours.map((f) => f.path));
    const all = info?.more ? await inTime(gitChanges(w.real, { scope: "branch", from, only: mine, names: true }, undefined, { gitDir: w.gitDir }), deadline - Date.now()) : undefined;
    const past = (all?.allNames ?? []).filter((p) => !listed.has(p) && mine.includes(p));
    place.from = from;
    place.files = ours.length + (info?.more ?? 0);
    place.added = ours.reduce((n, f) => n + f.added, 0);
    place.removed = ours.reduce((n, f) => n + f.removed, 0);
    place.top = [...ours].sort((a, b) => b.added + b.removed - (a.added + a.removed)).slice(0, TOP).map((f) => ({ path: f.path, change: changeOf(f.change), added: f.added, removed: f.removed }));
    place.paths = [...listed, ...past];
    const renamed = ours.filter((f) => f.from !== undefined);
    if (renamed.length) place.renamed = Object.fromEntries(renamed.map((f) => [f.path, f.from!]));
    if (own.commits) place.commits = own.commits;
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

/**
 * The files a worktree's own commits changed while any of `spans` ran (Date.now() times, [from, to]), by its reflog's
 * times (to the second), or after `mark` (where its reflog ended as a turn began) when it's this worktree's, to the end
 * of the spans: commits,
 * cherry-picks and reverts; not merges, fast-forwards, pulls or rebases (what they bring in is others' work), nor
 * checkouts or resets (a branch switched isn't work). And how many commits. A turn's (summarize). `brought`: the other
 * way round, what those others brought in (TurnSnapshots.turnWork).
 */
export async function committedWhile(w: Checked, spans: readonly (readonly [number, number])[], deadline: number, mark?: ReflogMark, brought = false): Promise<{ files: Set<string>; commits: number; last: Map<string, string> }> {
    const files = new Set<string>();
    /** Each file, with the commit the last of those moves to change it went to. */
    const last = new Map<string, string>();
    const moves = await movesWhile(w.gitDir, spans, mark, brought);
    for (const [a, b] of moves.slice(0, MAX_MOVES)) {
        const r = await run(w.real, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", a, b, "--"], { deadline, maxBytes: 16 * 1024 * 1024, pin: w }).catch(() => undefined);
        if (r && !r.code && !r.cut) for (const f of r.out.toString("utf-8").split("\0")) if (f) (files.add(f), last.set(f, b));
    }
    return { files, commits: moves.length, last };
}
/**
 * A git dir's HEAD moves while any of `spans` ran, or after `mark` (committedWhile), as [before, after]: its own commits,
 * or (`brought`) the rest. Read from the reflog's file: no git is run.
 */
export async function movesWhile(gitDir: string, spans: readonly (readonly [number, number])[], mark?: ReflogMark, brought = false): Promise<[string, string][]> {
    const log = await readRegular(join(gitDir, "logs", "HEAD"), REFLOG_MAX).catch(() => undefined);
    if (!log?.buf) return [];
    const marked = mark && mark.gitDir === gitDir && Number.isSafeInteger(mark.size) && mark.size >= 0 && mark.size <= log.buf.length ? mark.size : undefined;
    // To the second it began and the one it ended in (not the next: another's commit then isn't its).
    const last = Math.max(...spans.map(([, b]) => Math.floor(b / 1000)));
    const during = (at: number) => (marked !== undefined ? at <= last : spans.some(([a, b]) => at >= Math.floor(a / 1000) && at <= Math.floor(b / 1000)));
    const moves: [string, string][] = [];
    for (const line of log.buf.subarray(marked ?? 0).toString("utf-8").split("\n")) {
        const m = REFLOG_LINE.exec(line);
        if (!m || /^0+$/.test(m[1]!) || m[1] === m[2] || !during(Number(m[3])) || COMMITTING.test(line.slice(m[0].length)) === brought) continue;
        moves.push([m[1]!, m[2]!]);
    }
    return moves;
}

/** A reflog entry that makes a commit of its own (its message's start): not a merge, pull or rebase (others' work brought in), nor a move. */
const COMMITTING = /^(?:commit(?: \((?:amend|initial|cherry-pick)\))?|cherry-pick|revert):/;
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
