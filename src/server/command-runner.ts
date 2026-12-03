// Who runs a /command for a session: Cavvy's server, the session's agent CLI, or nobody. A session's send
// (Runtime.unknownCommand), session.create's check before it makes anything, and Home's (commands.list) all go by
// this, so none of them lets through what another refuses.

import { realpathSync } from "fs";
import { resolve } from "path";
import { cliRunsSkill } from "../backends/native-skills";
import { baseCli } from "../backends/defs";
import { pluginCommandFor } from "../commands/custom";
import { runsPluginCommand } from "../plugins/native";

/**
 * The built-ins Cavvy's server runs. The others the menus list (/settings, /model, /context, …) each app runs
 * itself before it asks the server: sent to a session, they're nobody's (unless the agent CLI has one of that name).
 */
export const SERVER_COMMANDS: ReadonlySet<string> = new Set(["compact", "init", "review", "loop", "schedules", "goal", "trust", "btw"]);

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
    if (cli?.has(name)) return "cli";
    // Until Claude Code has listed its commands for the folder, it resolves them itself.
    if (baseCli(provider) === "claude-code" && cli === undefined) return "cli";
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
