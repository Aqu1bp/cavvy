// Which worktrees a session made: the ones that appeared while one of its calls ran, and that the call names. A
// worktree it made is its own: the header, the side panel and the diff reader count its branch, and a turn's card
// lists only those (docs/git.md). Read from git's own folder for them (<common git dir>/worktrees): no git is run.

import { lstat, readdir, realpath } from "fs/promises";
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
 * `text` names the worktree: its folder's name, or its branch's, as a word of its own (not part of a longer name: a
 * folder's ends at a slash, a branch's doesn't).
 */
export function namesWorktree(text: string, w: Pick<MadeWorktree, "path" | "branch">): boolean {
    return named(text, basename(w.path), /[A-Za-z0-9._-]/) || (w.branch !== undefined && named(text, w.branch, /[A-Za-z0-9._/-]/));
}

function named(text: string, name: string, part: RegExp): boolean {
    if (!name) return false;
    for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
        if (!part.test(text[i - 1] ?? "") && !part.test(text[i + name.length] ?? "")) return true;
    }
    return false;
}

/** Of `made`, the worktrees one of `calls` made: made while it ran, and named by it (namesWorktree). */
export function madeBy(made: readonly MadeWorktree[], calls: readonly CallWindow[]): MadeWorktree[] {
    const texts = new Map<CallWindow, string>();
    const text = (c: CallWindow) => texts.get(c) ?? (texts.set(c, c.text()), texts.get(c)!);
    return made.filter((w) => calls.some((c) => w.at >= c.start - MADE_SLACK_MS && w.at <= c.end + MADE_SLACK_MS && namesWorktree(text(c), w)));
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

/** `path` is one of `owned` (worktrees' folders as made): as named, or the same folder (sameFolder's test). */
export function ownedPath(owned: readonly string[], path: string): boolean {
    return owned.includes(path) || owned.some((o) => resolve(o) === resolve(path));
}

/** A worktree the session recorded making is still that one: the same folder, made at the same time (not made again since). */
export function sameMade(a: { path: string; at: number }, b: { path: string; at: number }): boolean {
    return a.path === b.path && a.at === b.at;
}
