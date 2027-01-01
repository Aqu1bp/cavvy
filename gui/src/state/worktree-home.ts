import type { CreateWorktreeResult } from "@shared/protocol";
import { setupTabLabel } from "../lib/setup";
import { terminalActions } from "./ui";
import type { Rpc } from "../lib/rpc";
import { app, homeKey, homeOn, rpcFor, setHomeDirect, toast } from "./app";
import { openProject } from "./actions";

/** Paths are local to a machine. A dialog can outlive the Home it came from,
 * and the user can move again during either inspection. */
export function worktreeHome(rpc: Rpc, on: string | undefined, cwd: string) {
    const at = (path: string) => !app.activeId && app.homeCwd === path && homeOn() === on && rpcFor(undefined) === rpc;
    const current = () => at(cwd);
    async function open(path: string) {
        if (!current()) return false;
        await openProject(path, true, current);
        if (!at(path)) return false;
        // The user just made this worktree for the next chat.
        setHomeDirect(homeKey(path, on));
        return true;
    }
    /** A setup ticket belongs to this checkout and this connection. The
     * phone can still be waiting for its tabs when Home moves again. */
    async function created(made: CreateWorktreeResult, desktop?: { focus(): void; obscured(): boolean }) {
        const { path, setup } = made;
        const opened = await open(path);
        if (opened) desktop?.focus();
        const here = () => at(path);
        const run = terminalActions.runScript;
        if (setup && (!opened || !here() || desktop?.obscured() || !run)) {
            if (!desktop) return toast("Worktree created. Setup didn't run.", "warn");
            // Manual Run asks for the script again, without reusing the ticket.
            const retry = () => {
                if ((!here() && !current()) || !terminalActions.runScript) return toast("Open the worktree to run its setup script.", "warn");
                terminalActions.runScript(path, setup.script);
            };
            const canRetry = run && (here() || current());
            return toast("Setup script didn't run", "warn", canRetry ? { label: "Run", run: retry } : undefined);
        }
        if (made.setupError) return toast("Worktree created. Setup didn't run.", "warn");
        toast("Created worktree " + made.branch, "success");
        if (setup && run) run(path, setup.script, {
            ticket: setup.ticket, label: setupTabLabel(path), command: setup.script.command, current: here,
        });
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
