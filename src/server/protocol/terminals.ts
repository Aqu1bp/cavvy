// Terminals and project scripts.
import type { SetupInfo } from "./projects";

export const SCRIPT_ICONS = ["play", "test", "lint", "build", "setup", "debug"] as const;

export type ScriptIcon = (typeof SCRIPT_ICONS)[number];

export const SCRIPT_LIMITS = { name: 40, command: 2000, perProject: 50 } as const;

export interface ProjectScript {
    id: string;
    name: string;
    /** One line, typed into the shell as if by hand. */
    command: string;
    icon?: ScriptIcon;
    /** Typed into a new terminal tab of each worktree created from the GUI (one script per project at most); only ever `true`. */
    runOnWorktreeCreate?: boolean;
}

export interface ProjectScripts {
    /** What the list is keyed by: a repository's main checkout (shared by its worktrees), or the folder. */
    project: string;
    scripts: ProjectScript[];
    /** The script run last here (the header button runs it). */
    lastUsed?: string;
    /** Entries in the file that can't be used as they are (edited by hand, say), kept there but neither shown nor run. */
    setAside?: { count: number; file: string };
}

/** The project script a terminal was opened to run, which names its tab. */
export interface TerminalScript {
    id: string;
    name: string;
}

/** Safe display/selector metadata only: commands, environments and login output stay off persistence. */
export interface TerminalLogin {
    provider: string;
    accountId: string;
    name: string;
    /** One of the user's servers: the sign-in is the CLI's there, reached from this machine (not asked of a server). */
    server?: string;
    /** Installs the CLI there instead (its installCommand), in this terminal. */
    install?: boolean;
}

/** One of the window's terminals. `exitCode`: its shell has exited (it's kept, with its output, until closed). */
export interface TerminalInfo {
    id: string;
    cwd: string;
    script?: TerminalScript;
    login?: TerminalLogin;
    exitCode?: number;
}

export interface TerminalsMethods {
    "terminal.open": { params: { id: string; cwd: string; cols: number; rows: number; login?: { provider: string; accountId: string; /** One of the user's servers: that CLI's sign-in there, in this terminal. */ server?: string; name?: string; /** Its CLI installed there instead, by its own installer. */ install?: boolean }; /** A sign-in card's command, typed into the new shell for the user to run. */ signIn?: { session: string; interaction: string } }; result: { id: string; cwd: string } };
    "terminal.write": { params: { id: string; data: string }; result: null };
    /** The window has drawn this many characters of the terminal's output (flow control). */
    "terminal.ack": { params: { id: string; chars: number }; result: null };
    "terminal.resize": { params: { id: string; cols: number; rows: number }; result: null };
    "terminal.close": { params: { id: string }; result: null };
    /** After scripts.run, once the window has sent what was typed while it opened: the script's command may be typed now. */
    "terminal.arm": { params: { id: string }; result: null };
    /**
     * Terminals belong to a window: its connection presents the window's key (a
     * WebSocket subprotocol, "window.<32 hex digits>"), and only a connection
     * with that key reaches them. They keep running for a while when it goes.
     */
    "terminal.list": { params: Record<string, never>; result: TerminalInfo[] };
    /**
     * Takes the window's terminal on this connection (after a reload or a
     * reconnect). What it printed since `have` (the last terminal.data's `pos`)
     * comes first, as terminal.data, ahead of this reply; without `have`, or if
     * that much is no longer kept, all of what is, with `reset`.
     */
    /** Login terminals clear the screen and never replay output, regardless of `have`. */
    "terminal.attach": { params: { id: string; have?: number }; result: TerminalInfo };
    "scripts.list": { params: { cwd: string }; result: ProjectScripts };
    /** Creates a script, or updates the one with `id`. */
    "scripts.save": { params: { cwd: string; id?: string; name: string; command: string; icon?: ScriptIcon | null; runOnWorktreeCreate?: boolean }; result: ProjectScript };
    "scripts.delete": { params: { cwd: string; id: string }; result: null };
    /** Every script's id, in the new order. */
    "scripts.reorder": { params: { cwd: string; ids: string[] }; result: ProjectScripts };
    /**
     * Opens terminal `id` in `cwd`; the stored script's command is typed into it once the window arms it (terminal.arm) and the shell is reading.
     * `setup`: the ticket projects.createWorktree gave this window, to run the setup script in the new worktree (once).
     */
    "scripts.run": { params: { id: string; cwd: string; script: string; cols: number; rows: number; setup?: string }; result: { id: string; cwd: string; script: ProjectScript } };
    /** The setup script of the repository `cwd` is in, and whether it may run there. */
    "scripts.setupInfo": { params: { cwd: string }; result: SetupInfo };
}
