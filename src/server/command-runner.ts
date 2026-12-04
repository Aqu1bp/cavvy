// Who runs a /command for a session: Cavvy's server, the session's agent CLI, or nobody. A session's send
// (Runtime.unknownCommand), session.create's check before it makes anything, and Home's (commands.list) all go by
// this, so none of them lets through what another refuses.

import { readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { join, relative, resolve } from "path";
import { cliRunsSkill } from "../backends/native-skills";
import { baseCli } from "../backends/defs";
import { pluginCommandFor } from "../commands/custom";
import { runsPluginCommand } from "../plugins/native";

/**
 * The built-ins Cavvy's server runs. The others the menus list (/settings, /model, /context, …) each app runs
 * itself before it asks the server: sent to a session, they're nobody's (unless the agent CLI has one of that name).
 */
export const SERVER_COMMANDS: ReadonlySet<string> = new Set(["compact", "init", "review", "loop", "schedules", "goal", "trust", "btw"]);

/** The commands the apps run themselves (the menus' others, beside SERVER_COMMANDS). */
const APP_COMMANDS: ReadonlySet<string> = new Set(["model", "mode", "rewind", "fork", "mcp", "tasks", "rename", "new", "export", "settings", "theme", "plugin", "cost", "context"]);
/** Those Claude Code has of its own too (as 2.1 lists them): it runs them before it has said so for the folder. */
const CLAUDE_CODE_HAS: ReadonlySet<string> = new Set(["context", "mcp", "model", "rename"]);

/** A command only the apps run: an agent CLI runs one of that name only where it says so (a command of the folder's). */
export const appOnly = (name: string) => APP_COMMANDS.has(name) && !CLAUDE_CODE_HAS.has(name);

export type CommandRunner = "server" | "cli";

/** What there is to run in a session's folder, on its provider. */
export interface CommandsThere {
    provider: string | undefined;
    /** Custom commands, plugins' among them. */
    commands: { name: string; source: string }[];
    skills: readonly { name: string; userInvocable: boolean }[];
    /** Connected MCP servers' prompts (mcp__server__prompt). */
    prompts: readonly string[];
    /** The commands the agent CLI last listed for the folder; undefined until it has. */
    cli: ReadonlySet<string> | undefined;
    /** Claude Code's commands of the folder's own (claudeProjectCommands), while it hasn't listed them for the folder. */
    local?: readonly string[];
}

/** Who runs /`name` (lower case, as slashCommand reads it); undefined: nobody, an unknown command. */
export function commandRunner(name: string, there: CommandsThere): CommandRunner | undefined {
    const { provider, cli } = there;
    if (SERVER_COMMANDS.has(name)) return "server";
    // As Runtime.dispatch picks among them: a command, then a skill; a bare name finds a plugin's command only when
    // nothing else has it.
    const skill = there.skills.some((s) => s.userInvocable && s.name === name);
    const custom = there.commands.find((c) => c.name === name) ?? (skill || cli?.has(name) ? undefined : pluginCommandFor(there.commands, name));
    if (custom) return custom.source === "plugin" && runsPluginCommand(provider, custom.name, cli) ? "cli" : "server";
    if (skill) return cliRunsSkill(provider, name, cli) ? "cli" : "server";
    if (name.startsWith("mcp__") && there.prompts.includes(name)) return "server";
    if (cli?.has(name) || there.local?.includes(name)) return "cli";
    // Until Claude Code has listed its commands for the folder, it resolves them itself: all but an app's own it
    // hasn't.
    if (baseCli(provider) === "claude-code" && cli === undefined) return appOnly(name) ? undefined : "cli";
    return undefined;
}

/**
 * The folder as it really is, links followed (/tmp/x is /private/tmp/x on macOS): what the agent CLI's own commands
 * are kept by, since a folder can be opened by either path. As given when it can't be read.
 */
export function realFolder(cwd: string): string {
    const p = resolve(cwd);
    try {
        return realpathSync(p);
    } catch {
        return p;
    }
}

/**
 * The Git repository `folder` (a real path) is the top of, its main checkout or one of its worktrees: the real path
 * of the Git directory they share. Read from the files (.git, commondir), no git process. Undefined for a folder
 * inside a repository but not at its top, and for one that isn't in one.
 */
export function repositoryOf(folder: string): string | undefined {
    const dotGit = join(folder, ".git");
    try {
        if (statSync(dotGit).isDirectory()) return realFolder(dotGit);
        // A worktree's (or a submodule's): "gitdir: <its own Git directory>", which names the shared one in commondir.
        const gitdir = readFileSync(dotGit, "utf-8").match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
        if (!gitdir) return undefined;
        const own = resolve(folder, gitdir);
        let common = own;
        try {
            common = resolve(own, readFileSync(join(own, "commondir"), "utf-8").trim());
        } catch {
            // A submodule's: its own.
        }
        return realFolder(common);
    } catch {
        return undefined;
    }
}

/**
 * Claude Code's commands of the folder's own (.claude/commands/**.md), by the names it may give them (file name, and
 * folder:name for one in a subfolder): what another worktree's list can't say for it. At most 1000 names.
 */
export function claudeProjectCommands(folder: string): string[] {
    const root = join(folder, ".claude", "commands");
    const names: string[] = [];
    const walk = (dir: string, depth: number) => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (names.length >= 1000) return;
            if (e.isDirectory() && depth < 4) walk(join(dir, e.name), depth + 1);
            else if (e.isFile() && e.name.endsWith(".md")) {
                const rel = relative(root, join(dir, e.name)).replace(/\.md$/, "");
                const parts = rel.split(/[\\/]/).map((x) => x.toLowerCase());
                names.push(parts.at(-1)!);
                if (parts.length > 1) names.push(parts.join(":"));
            }
        }
    };
    walk(root, 0);
    return names;
}
