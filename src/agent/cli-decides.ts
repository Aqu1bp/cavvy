// Which calls of Cavvy's own tools an agent CLI decides on itself. Claude Code, Codex, Antigravity and Grok have modes of their
// own, with a reviewer in Auto, and those decide on Cavvy's tools as on any other of theirs: the CLI asks the user (Cavvy shows
// its question), has its reviewer judge the call, or lets it through. Cavvy has no say of its own on top, but for what
// the user set: their rules and hooks, and Plan mode.
import { randomUUID } from "node:crypto";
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

/** The CLIs whose own mode decides on Cavvy's tools (seen on Claude Code 2.1.311 to 2.1.358, Codex 0.177, Antigravity 1.6.7 and Grok 2.0.31). */
const OWN_MODES = new Set(["claude-code", "codex", "antigravity", "grok"]);
export const decidesItself = (cli: string | undefined): boolean => cli !== undefined && OWN_MODES.has(cli);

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
    return served.filter((name) => name === "run_with_secrets" || (TOOLS.has(name) && !allowedAhead(name, checker)));
}

/** Whether a rule of the user's allows every call of this tool. */
export function allowedAhead(name: string, checker: PermissionChecker): boolean {
    const tool = TOOLS.get(name);
    return Boolean(tool && !isComputerTool(tool.name) && checker.allowsTool(tool.name, `mcp__${MCP_SERVER_NAME}__${name}`));
}

/** An agent CLI Cavvy's server was given to, and which of the tools its mode decides on were approved ahead for it by a rule. */
export interface Caller {
    cli: string;
    ahead: ReadonlySet<string>;
}

/**
 * The CLIs a session's server was given to, each by an id of its own in the server's address. Who calls, and under
 * which rules it was let through, is known from that: a CLI can't say it's another one.
 */
export class Callers {
    private ids = new Map<string, string>();
    private callers = new Map<string, Caller>();

    /** The same for the same CLI and rules: a new address has the CLI connect again. */
    id(cli: string, ahead: string[]): string {
        const key = JSON.stringify([cli, ...ahead]);
        let id = this.ids.get(key);
        if (!id) {
            this.ids.set(key, (id = randomUUID()));
            this.callers.set(id, { cli, ahead: new Set(ahead) });
        }
        return id;
    }

    get(id: string | undefined): Caller | undefined {
        return id === undefined ? undefined : this.callers.get(id);
    }
}

/** The id Cavvy gives a served call whose CLI sends none. */
export const UNNAMED_CALL = "served_";

/** A served call that got a yes when the CLI asked: the input the user saw, and the id its card and hooks had, so the call that follows is that one. */
export interface ApprovedCall {
    input: Record<string, unknown>;
    callId: string;
    /** A background agent's: its call can come after the turn it was asked in. */
    background?: boolean;
}

/** The yeses whose calls haven't come yet. Each is good for one call with the same arguments (and id, where the CLI sends it). */
export class ApprovedCalls {
    private list: { name: string; key: string; call: ApprovedCall; at: number }[] = [];

    add(name: string, args: Record<string, unknown>, call: ApprovedCall) {
        this.list.push({ name, key: keyOf(name, args), call, at: Date.now() });
    }

    /** The newest: an older one was for a call that never came. */
    private find(name: string, args: Record<string, unknown>, callId?: string): number {
        const key = keyOf(name, args);
        return this.list.findLastIndex((a) => a.name === name && a.key === key && (callId === undefined || a.call.callId === callId || a.call.callId.startsWith(UNNAMED_CALL)));
    }

    has(name: string, args: Record<string, unknown>, callId: string): boolean {
        return this.find(name, args, callId) >= 0;
    }

    /**
     * "late": a background agent's yes from a while ago. A CLI makes the call as soon as it has the yes, so this may be
     * another call, or things may have moved on: it's to be decided afresh.
     */
    take(name: string, args: Record<string, unknown>, callId?: string, now = Date.now()): ApprovedCall | "late" | undefined {
        const i = this.find(name, args, callId);
        if (i < 0) return undefined;
        const [a] = this.list.splice(i, 1);
        return a!.call.background && now - a!.at > 30_000 ? "late" : a!.call;
    }

    /** A new turn: a yes to a call that never came (its turn was stopped) isn't one to a later call. A background agent's may be on its way. */
    newTurn() {
        this.list = this.list.filter((a) => a.call.background);
    }
}

/** By the tool's own arguments: one it doesn't have changes nothing, and can be in the call and not in the question. */
function keyOf(name: string, args: Record<string, unknown>): string {
    const own = TOOLS.get(name)?.parameters.properties as Record<string, unknown> | undefined;
    return JSON.stringify(Object.entries(args).filter(([k, v]) => v !== undefined && v !== null && (!own || Object.hasOwn(own, k))).sort(([a], [b]) => (a < b ? -1 : 1)));
}
