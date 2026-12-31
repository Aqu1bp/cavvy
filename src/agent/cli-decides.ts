// Which calls of Cavvy's own tools an agent CLI decides on itself. Claude Code and Codex have modes of their own, with
// a reviewer in Auto, and those decide on Cavvy's tools as on any other of theirs: the CLI asks the user (Cavvy shows
// its question), has its reviewer judge the call, or lets it through. Cavvy has no say of its own on top, but for what
// the user set: their rules and hooks, and Plan mode.
import { MCP_SERVER_NAME } from "../config/name";
import type { PermissionChecker } from "../permissions/checker";
import { BROWSER_TOOLS, servedBrowserName } from "../tools/browser-tools";
import { COMPUTER_TOOLS, servedComputerName } from "../tools/computer-tools";
import { GITHUB_TOOLS, servedGithubName } from "../tools/github-tools";
import { ServedMonitorTool } from "../tools/monitor";
import { servedSessionName, SESSION_TOOLS } from "../tools/session-tools";
import { servedSimulatorName, SIMULATOR_TOOLS } from "../tools/simulator-tools";
import { isComputerTool, type Tool } from "../tools/types";
import { EnterWorktreeTool, ExitWorktreeTool, servedWorktreeFor } from "../tools/worktree-tools";

/** The CLIs whose own mode decides on Cavvy's tools (seen on Claude Code 2.1.311 to 2.1.358 and Codex 0.177). */
export const decidesItself = (cli: string | undefined): boolean => cli === "claude-code" || cli === "codex";

const nameOf = (tool: string) => servedGithubName(tool) ?? servedSessionName(tool) ?? servedBrowserName(tool) ?? servedSimulatorName(tool) ?? servedComputerName(tool) ?? servedWorktreeFor(tool) ?? (tool === ServedMonitorTool.name ? "monitor" : undefined);

/**
 * The tools that act on something, by the name they're served under. The others are approved ahead, so that Manual
 * doesn't ask about them: those that only read what's Cavvy's to show, and those with a card or checks of their own (a
 * secret, a sign-in, a server's price, a delegated agent's actions). Reading an app on the Mac isn't one of those: it
 * can be any app.
 */
const TOOLS: ReadonlyMap<string, Tool<any>> = new Map(
    [...GITHUB_TOOLS, ...SESSION_TOOLS, ...BROWSER_TOOLS, ...SIMULATOR_TOOLS, ...COMPUTER_TOOLS, EnterWorktreeTool, ExitWorktreeTool, ServedMonitorTool]
        .filter((t) => t.readOnly !== true || isComputerTool(t.name))
        .map((t) => [nameOf(t.name)!, t]),
);

/** Cavvy's tool behind a served name the CLI decides on. run_with_secrets isn't here: it checks its command itself (Agent.secretsPermission). */
export const cliDecidedTool = (served: string): Tool<any> | undefined => TOOLS.get(served);

/** The served name of a tool the CLI decides on, by its own name. */
export const cliDecidedName = (tool: string): string | undefined => {
    const name = nameOf(tool);
    return name && TOOLS.has(name) ? name : undefined;
};

/**
 * Of the tools served, those left to the CLI's mode. One the user always allows (a rule for the whole tool) is approved
 * ahead, so the rule holds in Auto too, where the CLI's reviewer knows nothing of it. Not the Mac's apps: a rule for
 * all of them leaves some out (ruleMatches).
 */
export function leftToCli(served: string[], checker: PermissionChecker): string[] {
    return served.filter((name) => {
        const tool = TOOLS.get(name);
        if (!tool) return name === "run_with_secrets";
        return isComputerTool(tool.name) || !checker.allowsTool(tool.name, `mcp__${MCP_SERVER_NAME}__${name}`);
    });
}

/** A served call that got a yes when the CLI asked: as the user saw it (`input`), so the call that follows is that one. */
interface Approved {
    name: string;
    key: string;
    input: Record<string, unknown>;
}

/** The yeses whose calls haven't come yet. Each is good for one call with the same arguments. */
export class ApprovedCalls {
    private list: Approved[] = [];

    add(name: string, args: Record<string, unknown>, input: Record<string, unknown>) {
        this.list.push({ name, key: keyOf(args), input });
    }

    take(name: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
        const key = keyOf(args);
        const i = this.list.findIndex((a) => a.name === name && a.key === key);
        return i < 0 ? undefined : this.list.splice(i, 1)[0]!.input;
    }

    clear() {
        this.list = [];
    }
}

const keyOf = (args: Record<string, unknown>) => JSON.stringify(Object.entries(args).filter(([, v]) => v !== undefined && v !== null).sort(([a], [b]) => (a < b ? -1 : 1)));
