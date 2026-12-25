import { lstatSync } from "fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "path";
import { git, readRegularSync } from "../git/changes";
import { insideRoot, nearby, WorktreeList } from "./turn-places";
import type { TurnCapture, SnapshotTurn } from "./turn-record";

/** Why a submodule's or nested repository's folder is left out: what's in it is never looked at. */
export const NESTED = "Submodule or nested repository contents are not captured.";

/** A path both captures left out, and it's as it was. */
export function stood(start: TurnCapture, end: TurnCapture, path: string): boolean {
    const was = own(start.skippedStamps, path);
    return Object.hasOwn(start.skipped, path) && Object.hasOwn(end.skipped, path) && Boolean(was) && was === own(end.skippedStamps, path);
}

export const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const safePath = (p: string) => p.length > 0 && !p.includes("\0") && !isAbsolute(p) && !p.split("/").some((part) => part === ".." || part.toLowerCase() === ".git");
export const pathMap = (...sources: Record<string, string>[]): Record<string, string> => Object.assign(Object.create(null), ...sources);
export const own = (map: Record<string, string> | undefined, path: string) => map && Object.hasOwn(map, path) ? map[path] : undefined;

/**
 * What's at a path, to see it's still the same thing: nothing, or its kind and inode (a folder's times move whenever
 * something in it does), and a file's size and time too (a .git file naming another folder).
 */
export const stampAt = (path: string) => {
    try {
        const st = lstatSync(path, { throwIfNoEntry: false });
        return !st ? "-" : st.isFile() ? `${st.mode}:${st.ino}:${st.size}:${st.mtimeMs}` : `${st.mode}:${st.ino}`;
    } catch {
        return "?";
    }
};

/** Each repository's worktrees, listed again only once something that decides them changes (for every session in it). */
const worktreeLists = new Map<string, WorktreeList>();
export function worktreeListOf(root: string): WorktreeList {
    let list = worktreeLists.get(root);
    if (!list) {
        if (worktreeLists.size >= 256) worktreeLists.delete(worktreeLists.keys().next().value!);
        worktreeLists.set(root, (list = new WorktreeList()));
    }
    return list;
}

/**
 * The common Git dir of the repository whose index is at `index` (its own Git dir, or the one a worktree's names).
 * Its commondir file is read without waiting or following a link: a pipe there would stop the server.
 */
export function commonDirOf(index: string): string {
    const dir = dirname(index);
    const named = readRegularSync(join(dir, "commondir"), 64 * 1024)?.buf;
    return named ? resolve(dir, named.toString("utf-8").trim()) : dir;
}

/** The repository's objects, as git reads them (its common dir's). */
export const objectsOf = (index: string) => join(commonDirOf(index), "objects");

/**
 * Folders as GIT_ALTERNATE_OBJECT_DIRECTORIES lists them: git splits the list at each `delimiter` except within one
 * in double quotes, where `\` escapes as in C.
 */
export function alternates(dirs: string[]): string {
    const quote = (d: string) => `"${d.replace(/[\\"\x00-\x1f\x7f]/g, (c) => (c === "\\" || c === '"' ? `\\${c}` : `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`))}"`;
    return dirs.map((d) => (/[":;\\\x00-\x1f\x7f]/.test(d) ? quote(d) : d)).join(delimiter);
}

export function hasReflogTracking(t: SnapshotTurn): boolean {
    return t.start.reflog !== undefined || t.start.reflogs !== undefined;
}

/** Nested worktree folders inside `root`, so another worktree's folder isn't counted as this folder's change. */
export async function nestedWorktreeFilter(root: string | undefined, deadline: number): Promise<(p: string) => boolean> {
    if (!root) return () => false;
    const nested = [...insideRoot(nearby((await worktreeListOf(root).get(root, deadline)) ?? [], root), root)];
    if (!nested.length) return () => false;
    return (p: string) => nested.some((d) => p === d || p.startsWith(d.endsWith("/") ? d : `${d}/`));
}

/**
 * The repository a folder is in, as git said: its top folder, object format and index, with the stamps of what
 * decides that (each folder from there up to it, and its .git), to know it's still so without asking again. Kept
 * for every session in the folder.
 */
export interface Located { root: string; algo: "sha1" | "sha256"; index?: string; stamps: string[]; paths: string[] }

const locations = new Map<string, Located>();

export class SnapshotRepository {
    root?: string;
    algo: "sha1" | "sha256" = "sha1";

    constructor(readonly cwd: string) {}

    get index() {
        return locations.get(this.cwd)?.index;
    }

    /** Ensures `locations.get(this.cwd)` and `this.algo` are populated when reading repository objects in a cold process. */
    async ensureLocated(deadline: number) {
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

    /** `where`, while what decides it is as it was: no folder on the way has gained or lost a .git, and none was replaced. */
    located(): Located | undefined {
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
    locate(root: string, algo: "sha1" | "sha256") {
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
}
