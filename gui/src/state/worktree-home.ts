import type { Rpc } from "../lib/rpc";
import { app, homeKey, homeOn, rpcFor, setHomeDirect } from "./app";
import { openProject } from "./actions";

/** Paths are local to a machine. A dialog can outlive the Home it came from,
 * and the user can move again during either inspection. */
export function worktreeHome(rpc: Rpc, on: string | undefined, cwd: string) {
    const at = (path: string) => !app.activeId && app.homeCwd === path && homeOn() === on && rpcFor(undefined) === rpc;
    const current = () => at(cwd);
    async function created(path: string) {
        if (!current()) return false;
        await openProject(path, true, current);
        if (!at(path)) return false;
        // The user just made this worktree for the next chat.
        setHomeDirect(homeKey(path, on));
        return true;
    }
    async function removed(path: string, main: string) {
        if (!current() || cwd === main) return;
        // Another spelling of the path, including a symlink or a subfolder.
        // A lost connection is not evidence that a folder disappeared.
        if (cwd !== path) {
            const result = await rpc.call("projects.inspect", { path: cwd }).catch(() => undefined);
            if (result?.exists !== false || !current()) return;
        }
        await openProject(main, true, current);
    }
    return { current, created, removed };
}
