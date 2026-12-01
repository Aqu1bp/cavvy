// Which worktrees a session made: the ones that appeared while one of its calls ran, and that the call names. A
// worktree it made is its own: the header, the side panel and the diff reader count its branch, and a turn's card
// lists only those (docs/git.md). Read from git's own folder for them (<common git dir>/worktrees): no git is run.

import { lstat, readdir, realpath, rename, rm, writeFile } from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { readRegular } from "../server/git-changes";

/** A linked worktree of a repository, and when it was made (ms). */
export interface MadeWorktree {
    /** Its folder, as its entry's gitdir file names it (as `git worktree list` gives it). */
    path: string;
    at: number;
    /** The branch it's on now. */
    branch?: string;
    /** Its own git dir (its entry in <common>/worktrees). */
    gitDir: string;
}

/** A call of the session's (its sub-agents' too): when it ran (ms), and its input and result as text (asked for only when needed). */
export interface CallWindow {
    start: number;
    end: number;
    text: () => string;
    /** Its input alone, where that's known apart from what it gave back: what it asked for, not what it was told. */
    asked?: () => string;
}

/**
 * Around a call: its start is when Cavvy heard of it (before it runs), its end when its result came, and git stamps a
 * worktree to the ms; a moment either way for a file's time being a little behind the clock.
 */
export const MADE_SLACK_MS = 1000;
/** An entry's files read: a gitdir file names one folder. */
const SMALL = 64 * 1024;

const commonDirs = new Map<string, Promise<string | undefined>>();

/** The common git dir of the repository `cwd` is in, by its `.git` (a folder, or a file naming one): no git is run. */
export function commonDirOf(cwd: string): Promise<string | undefined> {
    const key = resolve(cwd);
    let found = commonDirs.get(key);
    if (!found) {
        found = findCommonDir(key).catch(() => undefined);
        commonDirs.set(key, found);
    }
    return found;
}

async function findCommonDir(cwd: string): Promise<string | undefined> {
    for (let dir = cwd; ; ) {
        const dotGit = join(dir, ".git");
        const st = await lstat(dotGit).catch(() => undefined);
        if (st?.isDirectory()) return dotGit;
        if (st?.isFile()) {
            const named = /^gitdir: (.+?)\r?\n?$/.exec(await small(dotGit))?.[1];
            if (!named) return undefined;
            const gitDir = resolve(dir, named);
            // A linked worktree's git dir names the common one; a main checkout's kept elsewhere is it.
            const common = (await small(join(gitDir, "commondir")).catch(() => "")).replace(/\r?\n$/, "");
            return common ? resolve(gitDir, common) : gitDir;
        }
        const up = dirname(dir);
        if (up === dir) return undefined;
        dir = up;
    }
}

/** A small regular file's text (not following a link, nor waiting on a pipe); thrown otherwise. */
async function small(path: string): Promise<string> {
    const r = await readRegular(path, SMALL);
    if (!r?.buf) throw new Error("Not a small file.");
    return r.buf.toString("utf-8");
}

const listed = new Map<string, { stamp: string; list: Promise<MadeWorktree[]> }>();

/**
 * The linked worktrees of the repository `cwd` is in, each with when it was made: its entry's commondir file, which
 * `git worktree add` writes once. Read again only once an entry was added or removed (the worktrees folder's time).
 */
export async function madeWorktrees(cwd: string): Promise<MadeWorktree[]> {
    const common = await commonDirOf(cwd);
    if (!common) return [];
    const dir = join(common, "worktrees");
    const st = await lstat(dir).catch(() => undefined);
    if (!st?.isDirectory()) return [];
    const stamp = `${st.ino}:${st.mtimeMs}`;
    const last = listed.get(dir);
    if (last?.stamp === stamp) return last.list;
    const started = Date.now();
    const read = readEntries(dir);
    // One being made as it was read may be missing from it, so it's read again next time (as one changed since the
    // read began: a file's time is a little behind the clock).
    const list = read.then((r) => r.list);
    listed.set(dir, { stamp, list });
    void read.then((r) => (r.partial || st.mtimeMs >= started - 50) && listed.get(dir)?.list === list && listed.delete(dir), () => listed.delete(dir));
    return list;
}

async function readEntries(dir: string): Promise<{ list: MadeWorktree[]; partial: boolean }> {
    const list: MadeWorktree[] = [];
    let partial = false;
    for (const e of await readdir(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const entry = join(dir, e.name);
        try {
            const gitdir = (await small(join(entry, "gitdir"))).replace(/\r?\n$/, "");
            const made = gitdir ? await lstat(join(entry, "commondir")).catch(() => undefined) : undefined;
            if (!gitdir || !made?.isFile()) {
                partial = true;
                continue;
            }
            const head = /^ref: refs\/heads\/(.+?)\r?\n?$/.exec(await small(join(entry, "HEAD")).catch(() => ""))?.[1];
            list.push({ path: dirname(resolve(entry, gitdir)), at: Math.floor(made.mtimeMs), ...(head ? { branch: head } : {}), gitDir: entry });
        } catch {
            // Not a worktree's entry, or half made: read again next time.
            partial = true;
        }
    }
    return { list, partial };
}

/**
 * The worktree as it is now, from git's files for it (no git run): its branch (or detached, its commit); undefined once
 * its folder is gone or is no longer that worktree (its .git names another entry).
 */
export async function worktreeNow(w: MadeWorktree): Promise<{ path: string; branch?: string; head?: string } | undefined> {
    try {
        const named = /^gitdir: (.+?)\r?\n?$/.exec(await small(join(w.path, ".git")))?.[1];
        if (!named) return undefined;
        // The same entry, named through a link or not (a project opened by a linked path).
        const back = resolve(w.path, named);
        if (back !== resolve(w.gitDir) && (await realpath(back).catch(() => back)) !== (await realpath(w.gitDir).catch(() => w.gitDir))) return undefined;
        const head = (await small(join(w.gitDir, "HEAD"))).trim();
        const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
        return { path: w.path, ...(branch ? { branch } : /^[0-9a-f]{40,64}$/.test(head) ? { head } : {}) };
    } catch {
        return undefined;
    }
}

/** When something last moved the worktree's HEAD (a commit, a checkout: its reflog file's time), or else when it was made. */
export async function lastMoved(w: MadeWorktree): Promise<number> {
    const st = await lstat(join(w.gitDir, "logs", "HEAD")).catch(() => undefined);
    return Math.max(w.at, st?.isFile() ? st.mtimeMs : 0);
}

/**
 * `text` names the worktree: its branch, as a word of its own (a branch's name goes on past a slash); or a path that ends
 * at its folder (`../wt`, `.claude/worktrees/wt`, `/abs/wt`), not a folder of that name inside another path (`gui/src/lib`).
 * What the path says before the folder (from the last `.`, `..` or variable on) is where the folder is; a shell variable
 * in the folder's own name stands for any part of it (`remix-$n`).
 */
export function namesWorktree(text: string, w: Pick<MadeWorktree, "path" | "branch">): boolean {
    if (w.branch && named(text, w.branch, /[A-Za-z0-9._/-]/)) return true;
    const parts = w.path.split("/").filter(Boolean);
    const folder = parts.pop();
    if (!folder) return false;
    for (const token of text.split(/[\s'"`;&|()<>=,:\\]+/)) {
        const segs = token.replace(/\/+$/, "").split("/");
        if (!folderIs(segs.at(-1)!, folder)) continue;
        // The folders it says this one is in, nearest last.
        const before: string[] = [];
        for (let i = segs.length - 2; i >= 0 && !["", ".", "..", "~"].includes(segs[i]!) && !segs[i]!.includes("$"); i--) before.unshift(segs[i]!);
        if (before.length <= parts.length && before.every((p, i) => parts[parts.length - before.length + i] === p)) return true;
    }
    return false;
}

/** `seg` is the folder's name: as it is, or with shell variables standing for some of it (at least 3 characters of it as written). */
function folderIs(seg: string, folder: string): boolean {
    if (seg === folder) return true;
    if (!seg.includes("$")) return false;
    const VAR = /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/g;
    if (seg.replace(VAR, "").length < 3) return false;
    const pattern = seg.split(VAR).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+");
    return new RegExp(`^${pattern}$`).test(folder);
}

function named(text: string, name: string, part: RegExp): boolean {
    if (!name) return false;
    for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
        if (!part.test(text[i - 1] ?? "") && !part.test(text[i + name.length] ?? "")) return true;
    }
    return false;
}

/**
 * The worktree (one the session made) is on a branch of the session's own: made as the worktree was or since (its
 * reflog's first entry, to the second; `git worktree add -b` makes it just before), from a commit the main branch was
 * at (local or the remote's, as their reflogs have it) or one committed in this worktree. Then everything on it is the
 * session's: the Branch view counts it. Not a branch that was there already, nor one from another's commit (another
 * branch, a detached checkout of one). Read from git's files: no git is run.
 */
export async function onBranchOfItsOwn(w: MadeWorktree, branch: string): Promise<boolean> {
    const common = dirname(dirname(w.gitDir));
    const first = /^0+ ([0-9a-f]{40,64}) .*?> (\d+) [+-]\d{4}/.exec(await firstLine(join(common, "logs", "refs", "heads", branch)))?.slice(1);
    // To the second: one made in the second before the worktree's counts.
    if (!first || Number(first[1]) < Math.floor(w.at / 1000) - 1) return false;
    return (await mainTips(common)).has(first[0]!) || (await committedIn(w)).has(first[0]!);
}

/** The commit the worktree was made at: its HEAD's reflog's first entry, written as it was made. */
export async function startCommit(w: Pick<MadeWorktree, "gitDir">): Promise<string | undefined> {
    return /^0+ ([0-9a-f]{40,64}) /.exec(await firstLine(join(w.gitDir, "logs", "HEAD")))?.[1];
}

/**
 * The worktree (one the session made) is on no branch, as a new chat's own starts (its agent makes one): made from a
 * commit the main branch was at (its HEAD's reflog's first entry, written as it was made), and at that commit or one
 * committed in it since. Then everything since the main branch is the session's, as onBranchOfItsOwn has it for a branch.
 */
export async function detachedOfItsOwn(w: MadeWorktree, head: string): Promise<boolean> {
    const first = /^0+ ([0-9a-f]{40,64}) .*?> (\d+) [+-]\d{4}/.exec(await firstLine(join(w.gitDir, "logs", "HEAD")))?.slice(1);
    if (!first || Number(first[1]) < Math.floor(w.at / 1000) - 1) return false;
    if (!(await mainTips(dirname(dirname(w.gitDir)))).has(first[0]!)) return false;
    return head === first[0] || (await committedIn(w)).has(head);
}

/** The commits made in a worktree (its HEAD's reflog): commits, cherry-picks, reverts, not what a checkout or reset moved it to. */
async function committedIn(w: MadeWorktree): Promise<Set<string>> {
    const out = new Set<string>();
    const r = await readRegular(join(w.gitDir, "logs", "HEAD"), REFLOG_MAX).catch(() => undefined);
    for (const line of r?.buf?.toString("utf-8").split("\n") ?? []) {
        const m = /^[0-9a-f]+ ([0-9a-f]{40,64}) [^\t]*\t(.*)$/.exec(line);
        if (m && /^(?:commit(?: \([^)]*\))?|cherry-pick|revert):/.test(m[2]!)) out.add(m[1]!);
    }
    return out;
}

/** A reflog's first line; none for one too long to read whole (unknown, then). */
async function firstLine(path: string): Promise<string> {
    const r = await readRegular(path, 1024 * 1024).catch(() => undefined);
    const text = r?.buf?.toString("utf-8") ?? "";
    return text.slice(0, text.indexOf("\n") >>> 0);
}
/** Reflogs read: a main branch's, of years of fetches, is a few MB. */
const REFLOG_MAX = 32 * 1024 * 1024;

const tips = new Map<string, { stamp: string; tips: Promise<Set<string>> }>();

/** Every commit the main branch was at, by its reflogs: main, master, the remote's, and what origin/HEAD names. Read again once one changes. */
async function mainTips(common: string): Promise<Set<string>> {
    const originHead = /^ref: refs\/remotes\/(.+?)\r?\n?$/.exec(await small(join(common, "refs", "remotes", "origin", "HEAD")).catch(() => ""))?.[1];
    const refs = [...new Set(["refs/heads/main", "refs/heads/master", "refs/remotes/origin/main", "refs/remotes/origin/master", "refs/remotes/origin/HEAD", ...(originHead ? [`refs/remotes/${originHead}`] : [])])];
    const logs = refs.map((r) => join(common, "logs", r));
    const stamps = await Promise.all(logs.map((l) => lstat(l).then((st) => `${st.ino}:${st.size}:${st.mtimeMs}`, () => "-")));
    const stamp = stamps.join("|");
    const last = tips.get(common);
    if (last?.stamp === stamp) return last.tips;
    const read = (async () => {
        const out = new Set<string>();
        for (const l of logs) {
            const r = await readRegular(l, REFLOG_MAX).catch(() => undefined);
            // Where each entry moved it from and to (the first left after expiry starts from one).
            for (const line of r?.buf?.toString("utf-8").split("\n") ?? []) {
                const m = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) /.exec(line);
                for (const sha of m ? [m[1]!, m[2]!] : []) if (!/^0+$/.test(sha)) out.add(sha);
            }
        }
        return out;
    })();
    tips.set(common, { stamp, tips: read });
    return read;
}

/** Of `made`, the worktrees one of `calls` made: made while it ran, and named by it (namesWorktree). */
export function madeBy(made: readonly MadeWorktree[], calls: readonly CallWindow[]): MadeWorktree[] {
    return madeByHow(made, calls).map((m) => m.made);
}

/** madeBy, with whether a call that made it asked for it by name (`sure`), not only printed its name. */
export function madeByHow(made: readonly MadeWorktree[], calls: readonly CallWindow[]): { made: MadeWorktree; sure: boolean }[] {
    const texts = new Map<CallWindow, string>();
    const text = (c: CallWindow) => texts.get(c) ?? (texts.set(c, c.text()), texts.get(c)!);
    const out: { made: MadeWorktree; sure: boolean }[] = [];
    for (const w of made) {
        const by = calls.filter((c) => w.at >= c.start - MADE_SLACK_MS && w.at <= c.end + MADE_SLACK_MS && namesWorktree(text(c), w));
        if (by.length) out.push({ made: w, sure: by.some((c) => c.asked !== undefined && namesWorktree(c.asked(), w)) });
    }
    return out;
}

/** A call's input and what it gave back, as text to look for a worktree's name in. */
export function callText(input: unknown, output: string | undefined): string {
    let i = "";
    try {
        i = typeof input === "string" ? input : (JSON.stringify(input) ?? "");
    } catch {
        // Not JSON: its output only.
    }
    return `${i}\n${output ?? ""}`;
}

/** In a worktree's own entry: the session that made it (claim). It goes with the entry, so a worktree made again there is nobody's yet. */
const MADE_BY = "cavvy-session";
const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Notes that session `id` made the worktree whose entry is `gitDir`, for other sessions to know it isn't theirs
 * (madeBySession). `sure`: its call asked for the worktree by name; not sure, the call only printed its name (a
 * listing of worktrees does, of one another session is making). The first to make it keeps it, but one not sure
 * gives way to one that is.
 */
export async function claim(gitDir: string, id: string, sure = true): Promise<void> {
    if (!SESSION_ID.test(id)) return;
    const file = join(gitDir, MADE_BY), line = `${id}${sure ? "" : " ?"}\n`;
    const had = await madeBySession(gitDir);
    // Written only where there's none (a link there isn't followed).
    if (!had) return void (await writeFile(file, line, { flag: "wx", mode: 0o600 }).catch(() => undefined));
    if (had.sure || !sure) return;
    // Put in its place whole: never half written, and not through a link left there.
    const next = `${file}.${process.pid}.${Date.now()}`;
    try {
        await writeFile(next, line, { flag: "wx", mode: 0o600 });
        await rename(next, file);
    } catch {
        await rm(next, { force: true }).catch(() => undefined);
    }
}

/** The session noted as having made the worktree (claim), and whether it was sure; undefined when none is. */
export async function madeBySession(gitDir: string): Promise<{ id: string; sure: boolean } | undefined> {
    const m = /^(\S+)( \?)?$/.exec((await small(join(gitDir, MADE_BY)).catch(() => "")).trim());
    return m && SESSION_ID.test(m[1]!) ? { id: m[1]!, sure: !m[2] } : undefined;
}

/** `path` is one of `owned` (worktrees' folders as made): as named, or the same folder (sameFolder's test). */
export function ownedPath(owned: readonly string[], path: string): boolean {
    return owned.includes(path) || owned.some((o) => resolve(o) === resolve(path));
}

/** A worktree the session recorded making is still that one: the same folder, made at the same time (not made again since). */
export function sameMade(a: { path: string; at: number }, b: { path: string; at: number }): boolean {
    return a.path === b.path && a.at === b.at;
}
