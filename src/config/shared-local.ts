import { existsSync, readFileSync, realpathSync } from "fs";
import { dirname, join, resolve } from "path";
import { LEGACY } from "./legacy";

/** The marker Cavvy leaves in Git's folder for a worktree it made for a session (server/worktrees.ts). */
const MARKERS = ["cavvy-worktree.json", LEGACY.worktreeMarker];

function real(p: string): string {
    try {
        return realpathSync(p);
    } catch {
        return resolve(p);
    }
}

/**
 * Where `path` is, for local settings ("Always allow" rules, MCP approvals): in a worktree Cavvy made for a session
 * (`<main>/.claude/worktrees/<name>`, with its marker), the same place in the main checkout, so its worktrees share the
 * main checkout's. Anywhere else, `path` itself. Read from Git's files (its `.git` file, Git's record of it, the
 * marker) each time, without running Git: another worktree made at a removed one's path isn't taken for it.
 */
export function localFolderOf(path: string): string {
    const m = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)(?:[\\/](.+))?$/.exec(resolve(path));
    if (!m) return path;
    const [, main, name, rest] = m as unknown as [string, string, string, string | undefined];
    if (!madeForSession(main, join(main, ".claude", "worktrees", name))) return path;
    return rest ? join(main, rest) : main;
}

/** Git's linked worktree of the repository at `main`, at `worktree`, which Cavvy made for a session. */
function madeForSession(main: string, worktree: string): boolean {
    try {
        const gitdir = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(join(worktree, ".git"), "utf8"))?.[1];
        if (!gitdir) return false;
        const entry = resolve(worktree, gitdir);
        // Git's entry for it in the main checkout's repository, pointing back at it.
        if (real(dirname(entry)) !== real(join(main, ".git", "worktrees"))) return false;
        if (real(readFileSync(join(entry, "gitdir"), "utf8").trim()) !== real(join(worktree, ".git"))) return false;
        return MARKERS.some((n) => existsSync(join(entry, n)));
    } catch {
        return false;
    }
}
