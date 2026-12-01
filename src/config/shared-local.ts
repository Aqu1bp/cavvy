import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve, sep } from "path";
import { cavvyHome } from "./paths";
import { canonical, isInside } from "../util/files";

/**
 * The worktrees Cavvy made for sessions (a new chat's own, `cavvy --worktree`'s), by path: their main checkout, and when
 * Git's entry for each was made. In Cavvy's home, which commands run in the sandbox can't write, unlike a marker in
 * Git's folder: a worktree can't make itself one.
 */
type Records = Record<string, { main: string; entry: string; made: number }>;
const recordsFile = () => join(cavvyHome(), "session-worktrees.json");
let read: { file: string; stamp: string; records: Records } | undefined;

function records(): Records {
    const file = recordsFile();
    let stamp: string;
    try {
        const st = statSync(file);
        stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
        return {};
    }
    if (read?.file === file && read.stamp === stamp) return read.records;
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
        parsed = undefined;
    }
    const records: Records = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [path, r] of Object.entries(parsed as Record<string, unknown>)) {
            const { main, entry, made } = (r ?? {}) as { main?: unknown; entry?: unknown; made?: unknown };
            if (typeof main === "string" && typeof entry === "string" && typeof made === "number") records[path] = { main, entry, made };
        }
    }
    read = { file, stamp, records };
    return records;
}

function real(p: string): string {
    try {
        return realpathSync(p);
    } catch {
        return resolve(p);
    }
}

/** Git's entry for the linked worktree at `worktree` (its `.git` file, and the entry pointing back), and when it was made. */
function gitEntry(worktree: string): { entry: string; made: number } | undefined {
    try {
        const gitdir = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(join(worktree, ".git"), "utf8"))?.[1];
        if (!gitdir) return undefined;
        const entry = resolve(worktree, gitdir);
        const back = readFileSync(join(entry, "gitdir"), "utf8").trim();
        if (real(resolve(entry, back)) !== real(join(worktree, ".git"))) return undefined;
        // Written once, by `git worktree add` (as worktree-owners.ts has it): another worktree at this path has another.
        return { entry, made: Math.floor(lstatSync(join(entry, "commondir")).mtimeMs) };
    } catch {
        return undefined;
    }
}

/** Notes a worktree Cavvy just made for a session, so it shares its main checkout's local settings. Best effort. */
export function recordSessionWorktree(worktree: string, main: string) {
    const at = gitEntry(worktree);
    if (!at) return;
    try {
        // Ones whose folders are gone go: one made again at a path is another (its entry's time).
        const next: Records = {};
        for (const [path, r] of Object.entries(records())) if (existsSync(path)) next[path] = r;
        next[worktree] = { main, entry: at.entry, made: at.made };
        const file = recordsFile();
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
        renameSync(tmp, file);
    } catch {
        // Not shared, then: it keeps its own local settings, as any other worktree does.
    }
}

const SEP = sep === "\\" ? "[\\\\/]" : "/";
const UNDER = new RegExp(`^(.*?)${SEP}\\.claude${SEP}worktrees${SEP}([^\\\\/]+)(?:${SEP}(.+))?$`);

/**
 * Where `path` is, for local settings ("Always allow" rules, MCP approvals): in a worktree Cavvy made for a session
 * (`<main>/.claude/worktrees/<name>`, recorded as it was made), the same place in the main checkout, so its worktrees
 * share the main checkout's; `worktree` and `main` then. Anywhere else, `path` itself. Read from Git's files each time
 * (no Git run): another worktree made at a removed one's path isn't taken for it.
 */
export function sharedLocal(path: string): { at: string; worktree: string; main: string } | undefined {
    const m = UNDER.exec(resolve(path));
    if (!m) return undefined;
    const [, main, name, rest] = m as unknown as [string, string, string, string | undefined];
    const worktree = join(main, ".claude", "worktrees", name);
    const r = records()[worktree];
    if (!r || r.main !== main) return undefined;
    // The entry Git made for it then, in the main checkout's repository: not another made at its path since.
    const now = gitEntry(worktree);
    if (!now || now.entry !== r.entry || now.made !== r.made || canonical(dirname(now.entry)) !== canonical(join(main, ".git", "worktrees"))) return undefined;
    const at = rest ? join(main, rest) : main;
    // Where they lead, too (the parts there are): a link in either mustn't take settings out of the checkout they're for.
    if (!isInside(canonical(path), canonical(worktree)) || !isInside(canonical(at), canonical(main))) return undefined;
    return { at, worktree, main };
}

/** `path`'s place for local settings: in a worktree Cavvy made for a session, its main checkout's (sharedLocal). */
export function localFolderOf(path: string): string {
    return sharedLocal(path)?.at ?? path;
}

/**
 * A folder a server runs in (`p`), for its approval, declared in the worktree `s` maps: inside it, the same place in
 * the main checkout; in the main checkout itself, said to be (from a worktree it isn't where the worktree's own copy
 * would run: an entry pinned there and one relative to the worktree aren't the same); anywhere else, as it is.
 */
export function runPlace(p: string, s: { worktree: string; main: string } | undefined): string {
    if (!s) return p;
    const wt = real(s.worktree);
    const main = real(s.main);
    if (isInside(p, wt)) return join(main, relative(wt, p));
    return isInside(p, main) ? `main checkout: ${p}` : p;
}
