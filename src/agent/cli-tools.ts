// The tools of Cavvy's own a CLI's turn gets over MCP, with what each group is told: which it gets depends on the CLI
// (what it has of its own), on the settings, and on what this host has (someone to ask, a window, other sessions).

import type { ServerTool } from "../mcp/server";
import type { Settings } from "../config/settings";
import type { Tool, ToolContext, ToolState } from "../tools/types";
import type { AgentHost } from "./agent";
import type { ServedTools } from "./served-tools";
import { agentCli, baseCli } from "../backends/defs";
import { onServer } from "../config/role";
import { THEME_INSTRUCTIONS, themeServerTools } from "../themes/tools";
import { BROWSER_INSTRUCTIONS, BrowserNavigateTool, browserServerTools } from "../tools/browser-tools";
import { COMPUTER_INSTRUCTIONS, ComputerActTool, computerServerTools } from "../tools/computer-tools";
import { WATCH_INSTRUCTIONS, watchServerTools } from "../tools/git-tools";
import { githubServerTools } from "../tools/github-tools";
import { offered } from "../tools/index";
import { MONITOR_INSTRUCTIONS, monitorServerTools } from "../tools/monitor";
import { SERVER_INSTRUCTIONS, SERVERS_ELSEWHERE_INSTRUCTIONS, serverServerTools } from "../tools/server-tools";
import { sessionInstructions, sessionServerTools } from "../tools/session-tools";
import { SIGN_IN_INSTRUCTIONS, signInServerTools, signInToolTitle } from "../tools/sign-in-tools";
import { SIMULATOR_INSTRUCTIONS, SimulatorControlTool, simulatorServerTools } from "../tools/simulator-tools";
import { SUGGEST_INSTRUCTIONS, suggestServerTools, SuggestTaskTool } from "../tools/suggest-tools";
import { noteServerTools } from "../tools/suggestion-note-tools";
import { WORKTREE_INSTRUCTIONS, worktreeServerTools } from "../tools/worktree-tools";
import { DELEGATION_LIMITS, delegationAvailable, MCP_SERVER_NAME, orchestrationInstructions, orchestratorTools, type OrchestratorHost } from "./delegation";
import { SCHEDULE_INSTRUCTIONS, scheduleServerTools } from "./schedule-tools";
import { SECRET_INSTRUCTIONS, secretTools, secretToolTitle } from "./secret-tools";

type Delegation = Omit<OrchestratorHost, "caller" | "projectRoot">;

export interface CliToolsHost {
    /** The model's provider now: a call may come after a switch. */
    provider(): string;
    /** A run with nobody there afterwards (-p). */
    oneShot: boolean;
    state: ToolState;
    settings: Settings;
    ui: AgentHost["ui"];
    served: Pick<ServedTools, "runServed" | "authorizeServedTool" | "runWithSecrets">;
    toolContext(signal: AbortSignal): ToolContext;
    delegation: Delegation;
}

/** Tools offered together, and what's said of them. `checked`: their calls go through Cavvy's checks as any tool's do; the others run them themselves. */
interface Group { tools: ServerTool[]; say?: string; checked?: true }

export interface CliTools {
    tools: ServerTool[];
    instructions: string[];
    /** Tools whose calls run Cavvy's checks themselves (runServed, authorizeServedTool). */
    checksItself: string[];
}

/** Undefined where it gets none. */
export function cliTools(o: CliToolsHost): CliTools | undefined {
    const { state, settings, ui, served, oneShot } = o;
    const caller = o.provider();
    const cli = baseCli(caller);
    const run = (tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, callId?: string) => served.runServed(tool, input, signal, callId);
    const groups: Group[] = [];

    if (settings.delegation !== false && delegationAvailable(caller, o.delegation.listings()))
        groups.push({
            tools: orchestratorTools({ ...o.delegation, caller: o.provider, projectRoot: () => state.projectRoot }),
            say: orchestrationInstructions(caller, oneShot, o.delegation.reportsBack),
            checked: true,
        });

    const store = state.secrets;
    const ask = ui.requestSecret?.bind(ui);
    if (store && ask)
        groups.push({
            tools: secretTools({ store, ask, authorize: (name, input, signal) => served.authorizeServedTool(name, secretToolTitle(name, input), input, signal), run: (c, signal) => served.runWithSecrets(c, signal) }),
            say: SECRET_INSTRUCTIONS,
        });

    // Where there's someone to sign in (not a -p run).
    const signIn = ui.requestSignIn?.bind(ui);
    if (signIn)
        groups.push({
            // Under the CLI's limit for one of Cavvy's tools (OrchestratorServer.toolTimeoutSec): a call still waiting then answers "still waiting", and the card stays.
            tools: signInServerTools({ ask: signIn, waitMs: DELEGATION_LIMITS.maxWaitMs - 5 * 60_000, authorize: (name, input, signal) => served.authorizeServedTool(name, signInToolTitle(`mcp__${MCP_SERVER_NAME}__${name}`, input), input, signal) }),
            say: SIGN_IN_INSTRUCTIONS,
        });

    if (state.scheduler) groups.push({ tools: scheduleServerTools(() => state.scheduler), say: SCHEDULE_INSTRUCTIONS, checked: true });

    // A watch wakes the session later: only one that stays open (not -p) has somewhere to wake.
    if (state.wakes && state.watchers && !oneShot) {
        groups.push({ tools: watchServerTools(o.toolContext), checked: true }, { tools: githubServerTools(run), say: WATCH_INSTRUCTIONS });
        // Claude Code has a Monitor of its own; Codex gets Cavvy's.
        if (cli === "codex") groups.push({ tools: monitorServerTools(run, () => state), say: MONITOR_INSTRUCTIONS });
    }

    // No CLI has a browser to show Cavvy's pane, nor a simulator (on a Mac with Xcode): these go to all.
    if (offered(BrowserNavigateTool, settings)) groups.push({ tools: browserServerTools(run), say: BROWSER_INSTRUCTIONS });
    if (offered(SimulatorControlTool, settings)) groups.push({ tools: simulatorServerTools(run), say: SIMULATOR_INSTRUCTIONS });
    // The apps on the user's Mac, where they turned that on.
    if (offered(ComputerActTool, settings)) groups.push({ tools: computerServerTools(run), say: COMPUTER_INSTRUCTIONS });

    // Claude Code has EnterWorktree and ExitWorktree of its own; the others get Cavvy's (an ACP agent through session/new's mcpServers).
    if (cli === "codex" || agentCli(caller)?.protocol === "acp") groups.push({ tools: worktreeServerTools(run, () => state), say: WORKTREE_INSTRUCTIONS });

    // The user's servers: from their own machine, where there's someone to say yes to what costs money.
    const servers = !oneShot && Boolean(state.servers && ui.confirm);
    if (servers) groups.push({ tools: serverServerTools(run), say: SERVER_INSTRUCTIONS });

    // Cavvy's own window: where there's one on this machine to show a theme in.
    if (ui.showTheme) groups.push({ tools: themeServerTools(run), say: THEME_INSTRUCTIONS });

    // The user's other sessions: where the host reaches them (not a -p run's).
    const peers = oneShot ? undefined : state.peers;
    if (peers) {
        const drives = Boolean(peers.send && peers.start);
        groups.push({ tools: sessionServerTools(run, drives), say: sessionInstructions(drives) });
    }

    // Suggested tasks: where there's a card to show them on (the app's sessions; not a -p run's). Claude Code lists the
    // tool by name alone, and keeps only the start of a server's instructions, which the groups above fill: it gets
    // these in its system prompt instead (suggestNote, claude-turn.ts).
    if (!oneShot && state.suggest && offered(SuggestTaskTool, settings)) groups.push({ tools: suggestServerTools(run), ...(cli === "claude-code" ? {} : { say: SUGGEST_INSTRUCTIONS }) });

    // What the list says of them: where the user tagged one, or this session sorts them (no other pays for the tools).
    if (state.notes?.scope()) groups.push({ tools: noteServerTools(run) });

    if (!groups.length) return undefined;
    const instructions = groups.flatMap((g) => g.say ?? []);
    // First, where it's sure to be read by an agent that keeps only the start of a server's instructions.
    if (!servers && !oneShot && onServer()) instructions.unshift(SERVERS_ELSEWHERE_INSTRUCTIONS);
    return { tools: groups.flatMap((g) => g.tools), instructions, checksItself: groups.flatMap((g) => (g.checked ? [] : g.tools.map((t) => t.name))) };
}
