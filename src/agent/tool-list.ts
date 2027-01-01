// What the host can do determines the tools in a session. Read it on
// each request, in a stable order for providers that cache the prompt.
import { ORCHESTRATE_TOOLS, orchestrateTools } from "../tools/orchestrate-tools";
import type { Settings } from "../config/settings";
import type { McpManager } from "../mcp/manager";
import type { ProviderClient } from "../providers/types";
import { THEME_TOOLS } from "../themes/tools";
import { BUILTIN_TOOLS, builtinsFor, offered } from "../tools/index";
import { SERVER_TOOLS } from "../tools/server-tools";
import { SESSION_READ_TOOLS, SESSION_TOOLS } from "../tools/session-tools";
import { skillTool } from "../tools/skill-tool";
import { SUGGEST_TOOLS, SuggestTaskTool } from "../tools/suggest-tools";
import { NOTE_TOOLS } from "../tools/suggestion-note-tools";
import type { Tool, ToolState } from "../tools/types";
import type { SessionPeers } from "./peers";
import { CRON_TOOLS } from "./schedule-tools";
import type { Skill } from "./skills";

/** The terminal reads sessions from disk. It can't send them messages. */
export function canDriveSessions(peers: SessionPeers): boolean {
    return Boolean(peers.send && peers.start);
}

/** A session lending tools to another machine has no card of its own. */
export function canSuggest(state: ToolState, settings: Settings): boolean {
    return Boolean(state.suggest && !state.forAnother && offered(SuggestTaskTool, settings));
}

interface Project {
    skills: readonly Skill[];
    mcp: Pick<McpManager, "tools">;
}

interface SessionTools extends Project {
    settings: Settings;
    client?: ProviderClient;
    /** Missing for print and the SDK, which have no interactive prompt. */
    interactive?: ToolState;
    themes?: boolean;
}

export function sessionTools({ settings, client, skills, interactive, themes, mcp }: SessionTools): Tool<any>[] {
    const tools = builtinsFor(settings, client, Boolean(interactive));
    const skill = skillTool(skills);
    if (skill) tools.push(skill);
    if (interactive) {
        const { scheduler, peers, notes, servers, orchestrate } = interactive;
        if (scheduler) tools.push(...CRON_TOOLS);
        if (peers) tools.push(...(canDriveSessions(peers) ? SESSION_TOOLS : SESSION_READ_TOOLS));
        if (canSuggest(interactive, settings)) tools.push(...SUGGEST_TOOLS);
        if (notes?.scope()) tools.push(...NOTE_TOOLS);
        tools.push(...orchestrateTools(orchestrate?.role));
        if (servers) tools.push(...SERVER_TOOLS);
        if (themes) tools.push(...THEME_TOOLS);
    }
    return tools.concat(mcp.tools());
}

/** A past call still has a title and category after its tool is turned off.
 * Looking it up must not load the current MCP list for a built-in call. */
export function pastTool(name: string, project: Project, themes: boolean): Tool<any> | undefined {
    for (const group of [BUILTIN_TOOLS, CRON_TOOLS, SESSION_TOOLS, SUGGEST_TOOLS, NOTE_TOOLS, SERVER_TOOLS, ORCHESTRATE_TOOLS]) {
        const found = group.find((tool) => tool.name === name);
        if (found) return found;
    }
    if (themes) {
        const theme = THEME_TOOLS.find((tool) => tool.name === name);
        if (theme) return theme;
    }
    if (name === "Skill") return skillTool(project.skills);
    return project.mcp.tools().find((tool) => tool.name === name);
}
