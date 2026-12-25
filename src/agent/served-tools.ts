// Cavvy's own tools as an agent CLI calls them: whose call it is, what it may do, and the commands that get the session's secrets.
import { randomUUID } from "crypto";
import { secretCallError } from "./secret-tools";
import type { BackendPermission, PermissionAnswer } from "../backends/types";
import { redact } from "../util/redact";
import { readOnlyRefusal } from "./turn-notes";
import { BashTool } from "../tools/bash";
import type { Decision } from "../permissions/checker";
import type { ToolCallPart } from "../providers/types";
import { servedThemeName } from "../themes/tools";
import { servedGithubName } from "../tools/github-tools";
import { servedServerName } from "../tools/server-tools";
import { servedNoteName } from "../tools/suggestion-note-tools";
import { servedWorktreeFor } from "../tools/worktree-tools";
import { servedComputerName } from "../tools/computer-tools";
import { servedSimulatorName } from "../tools/simulator-tools";
import { servedBrowserName } from "../tools/browser-tools";
import { isReadOnly, type ToolState, type ToolResult } from "../tools/types";
import { validateInput, coerceInput } from "../tools/index";
import type { Tool, ToolContext } from "../tools/types";
import { servedSuggestTool, SERVED_SUGGEST_NAME, SuggestTaskTool, servedSuggestName } from "../tools/suggest-tools";
import { servedSessionTool, SESSION_TOOL_NAMES, servedSessionName } from "../tools/session-tools";
import { MCP_SERVER_NAME } from "../config/name";
import { backendTool, declinedCall, type Declined } from "./backend-events";
import type { ServerToolResult } from "../mcp/server";
import type { AgentEvent, PermissionRequest, AgentOptions } from "./agent";
import type { ToolCalls } from "./tool-calls";
import type { AgentHooks } from "./agent-hooks";

/** What it needs of the agent. */
export interface ServedToolsHost {
    readonly calls: Pick<ToolCalls, "inBypass" | "prepare" | "runTool" | "toolContext">;
    readonly hooks: Pick<AgentHooks, "hookStop">;
    readonly o: Pick<AgentOptions, "checker" | "host" | "mode" | "readOnly">;
    readonly state: ToolState;
}

interface ServedTurn {
    /** Ends it: a served call's checks said stop. */
    stop(): void;
    /** The user said no to a call of a tool Cavvy serves the backend: noted as its own calls are (noteAsked). */
    declined: Declined;
}

export class ServedTools {
    constructor(private readonly host: ServedToolsHost) {}

    /** The CLI auto-approves our MCP tools, so their explicit rules (mcp__cavvy__*, mcp__cavvy__browser_act) must be enforced here. */
    async authorizeServedTool(name: string, title: string | undefined, input: Record<string, unknown>, signal: AbortSignal, refusal?: () => Promise<string | undefined>, lent = false): Promise<ServerToolResult | undefined> {
        const refuse = (text: string): ServerToolResult => ({ text, isError: true });
        const tool = backendTool(`mcp__${MCP_SERVER_NAME}__${name}`, title);
        // Checked as in the default mode, for its deny rules and the ask rules that name it.
        const decision = this.host.o.checker.check(tool, input, "default", this.host.state.cwd);
        if (decision.behavior === "deny") return refuse(decision.reason ?? "Denied by a permission rule.");
        // A denied call is refused as denied, whatever its input; one that can't run isn't asked about.
        const invalid = await refusal?.();
        if (invalid) return refuse(invalid);
        if (signal.aborted) return refuse("Interrupted by user");
        // Nor is one asked about in Bypass.
        if (lent || decision.behavior !== "ask" || !decision.rule || this.host.calls.inBypass()) return undefined;
        if (!this.host.o.host.askPermission) return refuse(`Permission to use ${tool.name} was not granted (non-interactive session).`);
        const answer = await this.host.o.host.askPermission({ tool, input, title: tool.title(input), decision: { ...decision, suggestions: [] }, signal });
        if (signal.aborted) return refuse("Interrupted by user");
        if (!answer.allow) {
            if (!answer.unanswered) this.servedDeclined?.(declinedCall(name, tool.title(input), input), answer.feedback);
            return refuse("The user declined this tool call. Don't retry it; wait for the user to say how to proceed.");
        }
        return undefined;
    }

    private servedCalls = 0;

    /** The backend's calls of the tools Cavvy serves it, by whose they are: its main thread's, or a sub-agent's. */
    servedMain = new Set<string>();

    private servedSub = new Set<string>();

    /** The main thread's calls of Cavvy's served tools that are under way, as the backend showed them: what a served call with no id of its own is matched to. */
    private servedRunning: { id: string; name: string; input: Record<string, unknown>; claimed: boolean }[] = [];

    /**
     * The backend's own id for a served call that came with none (Claude Code sends none): the call of that tool
     * with those arguments it has under way. What the tool reports while it runs (its steps) then lands on the row
     * the user sees. `wait`: its event may come just after the call.
     */
    private async servedCallId(name: string, input: Record<string, unknown>, wait: boolean): Promise<string | undefined> {
        const same = (a: Record<string, unknown>) => [...new Set([...Object.keys(a), ...Object.keys(input)])].every((k) => JSON.stringify(a[k]) === JSON.stringify(input[k]));
        for (let i = 0; i < (wait ? 40 : 1); i++) {
            const c = this.servedRunning.find((x) => !x.claimed && x.name === name && same(x.input));
            if (c) {
                c.claimed = true;
                return c.id;
            }
            if (wait) await Bun.sleep(50);
        }
        return undefined;
    }

    noteServedCall(e: AgentEvent, into: Set<string>): void {
        if (e.type === "subagent") return this.noteServedCall(e.event, this.servedSub);
        if (e.type !== "tool_start" && e.type !== "tool_end") return;
        if (into === this.servedMain && e.call.name.startsWith(`mcp__${MCP_SERVER_NAME}__`)) {
            if (e.type === "tool_start") this.servedRunning.push({ id: e.call.id, name: e.call.name, input: (e.call.input ?? {}) as Record<string, unknown>, claimed: false });
            else this.servedRunning = this.servedRunning.filter((c) => c.id !== e.call.id);
        }
        // The session tools' calls by their arguments too: Claude Code sends no call id with them (servedSessionCaller).
        if (servedSessionTool(MCP_SERVER_NAME, e.call.name) || servedSuggestTool(MCP_SERVER_NAME, e.call.name)) {
            if (e.type === "tool_start") this.sessionCalls.push({ id: e.call.id, name: e.call.name, input: (e.call.input ?? {}) as Record<string, unknown>, sub: into === this.servedSub, claimed: false });
            else this.sessionCalls = this.sessionCalls.filter((c) => c.id !== e.call.id);
        }
        if (!e.call.name.startsWith(`mcp__${MCP_SERVER_NAME}__monitor`) && !servedSessionTool(MCP_SERVER_NAME, e.call.name) && !servedSuggestTool(MCP_SERVER_NAME, e.call.name)) return;
        if (e.type === "tool_start") into.add(e.call.id);
        else into.delete(e.call.id);
    }

    /** The backend's calls of the served session tools, by name and arguments, and whose they are (a sub-agent's or not). */
    private sessionCalls: { id: string; name: string; input: Record<string, unknown>; sub: boolean; claimed: boolean }[] = [];

    /**
     * Whose a served session tool's call is, by its id, else by its name and arguments (Claude Code sends no id): "main",
     * "sub" (one of the backend's sub-agents), or undefined when no call of the backend's matches it after a moment.
     */
    private async servedSessionCaller(name: string, input: Record<string, unknown>, callId?: string): Promise<"main" | "sub" | undefined> {
        if (callId) return (await this.fromBackendSubagent(callId)) ? "sub" : this.servedMain.has(callId) ? "main" : undefined;
        const same = (a: Record<string, unknown>) => [...new Set([...Object.keys(a), ...Object.keys(input)])].every((k) => JSON.stringify(a[k]) === JSON.stringify(input[k]));
        const served = `mcp__${MCP_SERVER_NAME}__${name}`;
        for (let i = 0; i < 40; i++) {
            const c = this.sessionCalls.find((x) => !x.claimed && x.name === served && same(x.input));
            if (c) {
                c.claimed = true;
                return c.sub ? "sub" : "main";
            }
            await Bun.sleep(50);
        }
        return undefined;
    }

    /**
     * A suggest_task call's id as the backend has it (the card stands in for that call), and whether a sub-agent made
     * it. Claude Code sends no call id with it: found by its arguments, as the session tools' are. Not found: the main
     * agent's, as far as can be told (it starts nothing either way).
     */
    private async servedSuggestCall(input: Record<string, unknown>, callId?: string): Promise<{ sub: boolean; id?: string }> {
        if (callId) return { sub: await this.fromBackendSubagent(callId), id: callId };
        const same = (a: Record<string, unknown>) => [...new Set([...Object.keys(a), ...Object.keys(input)])].every((k) => JSON.stringify(a[k]) === JSON.stringify(input[k]));
        for (let i = 0; i < 40; i++) {
            const c = this.sessionCalls.find((x) => !x.claimed && x.name === SERVED_SUGGEST_NAME && same(x.input));
            if (c) {
                c.claimed = true;
                return { sub: c.sub, id: c.id };
            }
            await Bun.sleep(50);
        }
        return { sub: false };
    }

    /** A served call one of the backend's sub-agents made. Its event may come just after the call, so this waits a moment for it. */
    private async fromBackendSubagent(callId: string): Promise<boolean> {
        for (let i = 0; i < 40; i++) {
            if (this.servedMain.has(callId)) return false;
            if (this.servedSub.has(callId)) return true;
            await Bun.sleep(50);
        }
        return false;
    }

    /** The backend turn its calls come from. */
    private turn?: ServedTurn;

    serves(turn: ServedTurn) {
        this.turn = turn;
    }

    get servedDeclined(): Declined | undefined {
        return this.turn?.declined;
    }

    /** Why a call's input can't run (its schema, then the tool's own check), before anything asks about it. */
    async inputRefusal(tool: Tool<any>, input: any, ctx: ToolContext): Promise<string | undefined> {
        const schemaErr = validateInput(tool, input);
        if (schemaErr) return `Invalid input for ${tool.name}: ${schemaErr}`;
        try {
            return (await tool.validate?.(input, ctx)) || undefined;
        } catch (e) {
            return `Validation failed: ${(e as Error).message}`;
        }
    }

    /**
     * One of Cavvy's own tools, called by a backend through Cavvy MCP server (Monitor for Codex). The CLI
     * approves Cavvy's tools without asking, so it goes through the same checks as the tool's call from a model
     * Cavvy runs: validation, read-only agents, PreToolUse hooks, rules and mode, the reviewer, the user, the
     * sandbox, PostToolUse hooks. The backend's own event for the call is what the transcript shows.
     */
    /**
     * A call of one of this machine's tools that another of the user's machines asked for (Engine.lend). It was
     * checked there, under the mode of the session that made it, and its user answered any question in that
     * session: this machine doesn't ask again. Its deny rules and hooks still hold.
     */
    runLent(tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal): Promise<ServerToolResult> {
        return this.runServed(tool, input, signal, undefined, true);
    }

    async runServed(tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, callId?: string, lent = false): Promise<ServerToolResult> {
        // Only the main agent can be woken, so a sub-agent gets no Monitor (Cavvy's sub-agents don't either). Nor can its stop end the main turn.
        if (tool.name === "Monitor" && callId && (await this.fromBackendSubagent(callId))) return { text: "Monitor isn't available to sub-agents: only the main agent can be woken by one.", isError: true };
        // Nor the user's other sessions: a message is from this session, and an answer to it wakes the main agent. Sending
        // and starting also refuse a call that can't be told to be the main agent's.
        if (SESSION_TOOL_NAMES.includes(tool.name)) {
            const caller = await this.servedSessionCaller(servedSessionName(tool.name)!, input, callId);
            if (caller === "sub") return { text: "Other sessions can't be reached from a sub-agent: only the main agent can reach them.", isError: true };
            if (caller === undefined && !isReadOnly(tool, input)) return { text: "Couldn't tell which agent made this call, so it wasn't sent. Only the main agent can send to or start sessions.", isError: true };
        }
        // A suggestion's card is the main agent's to raise, and stands in for the backend's own call (by its id).
        if (tool.name === SuggestTaskTool.name) {
            const c = await this.servedSuggestCall(input, callId);
            if (c.sub) return { text: "Tasks can't be suggested from a sub-agent. Put the problem in your report, with what you saw, and say it's unrelated: the main agent can suggest it.", isError: true };
            // Not matched to the backend's call: an id of its own, never one an earlier card has.
            callId = c.id ?? `suggest-${randomUUID()}`;
        }
        // The CLI approves Cavvy's tools without asking: a rule naming the tool as served is enforced here, before the checks its own name gets.
        const served = servedBrowserName(tool.name) ?? servedSimulatorName(tool.name) ?? servedComputerName(tool.name) ?? servedWorktreeFor(tool.name) ?? servedSessionName(tool.name) ?? servedSuggestName(tool.name) ?? servedNoteName(tool.name) ?? servedServerName(tool.name) ?? servedGithubName(tool.name) ?? servedThemeName(tool.name);
        if (served) {
            // A rule's deny first; then a call that can't run is refused before a rule asks the user about it (prepare
            // checks it again, cheaply).
            const refused = await this.authorizeServedTool(served, tool.title(input), input, signal, () => this.inputRefusal(tool, coerceInput(tool, input), this.host.calls.toolContext(callId ?? "", signal)), lent);
            if (refused) return refused;
        }
        // Under the backend's own id for the call, so its steps show on that call's row. Waited for only where steps are worth it (a server being set up takes minutes).
        const servedAs = servedServerName(tool.name);
        if (!callId && servedAs) callId = await this.servedCallId(`mcp__${MCP_SERVER_NAME}__${servedAs}`, input, true);
        const call: ToolCallPart = { type: "tool_call", id: callId ?? `served_${++this.servedCalls}`, name: tool.name, input };
        const prep = await this.host.calls.prepare(call, signal, tool, lent);
        if ("result" in prep) {
            if (prep.stop || this.host.hooks.hookStop) this.turn?.stop();
            return { text: prep.result.content, isError: true };
        }
        // Cancelled while its checks ran (a hook, the reviewer): it doesn't start.
        if (signal.aborted) return { text: "Interrupted by user before this tool ran.", isError: true };
        const context: string[] = [];
        const r = await this.host.calls.runTool(call, prep.tool, prep.input, signal, prep.auto, prep.sandbox, context);
        if (this.host.hooks.hookStop) this.turn?.stop();
        // What a PostToolUse hook adds goes with the result: it's the backend that reads it.
        return { text: [r.content, ...context].join("\n\n"), isError: r.isError, ...(r.images?.length ? { images: r.images } : {}) };
    }

    /**
     * What becomes of a run_with_secrets call, before its CLI's mode comes in: refused (why), run (an allow rule, or
     * Bypass), or asked about (an ask rule of the user's). None of them: the mode decides. A rule can name the command
     * (Bash) or the tool as it's served.
     */
    private secretsRule(input: Record<string, unknown>): { decision: Decision; refused?: string; runs?: boolean; asks?: boolean } {
        const mode = this.host.o.mode.get();
        // As in the default mode: it runs outside any sandbox (so auto mode's sandbox rules don't fit it), and modes don't approve it.
        const decision = this.host.o.checker.check(BashTool, { command: String(input.command ?? "") }, "default", this.host.state.cwd);
        const named = this.host.o.checker.check(backendTool(`mcp__${MCP_SERVER_NAME}__run_with_secrets`), input, "default", this.host.state.cwd);
        if (this.host.o.readOnly) return { decision, refused: readOnlyRefusal("run_with_secrets") };
        if (mode === "plan") return { decision, refused: "Plan mode is active: run_with_secrets runs nothing until the user approves a plan." };
        for (const d of [named, decision]) if (d.behavior === "deny") return { decision, refused: d.reason ?? "Denied by a permission rule." };
        if (mode === "bypassPermissions") return { decision, runs: true };
        if ([named, decision].some((d) => d.behavior === "ask" && d.rule)) return { decision, asks: true };
        return { decision, runs: decision.behavior === "allow" && Boolean(decision.rule) };
    }

    /** The user's answer to a run_with_secrets command: undefined for yes, else what the model hears (and whether it's their own words). The card shows the command as written, and the secrets' names. */
    private async askSecrets(input: { command: string; description?: string; timeout?: number }, names: string[], decision: Decision, signal: AbortSignal, declined: Declined | undefined, more: Partial<PermissionRequest>): Promise<{ message: string; fromUser?: boolean } | undefined> {
        if (!this.host.o.host.askPermission) return { message: "Permission to run a command with secrets was not granted (non-interactive session)." };
        const list = names.join(", ");
        const ask = {
            ...decision,
            behavior: "ask" as const,
            reason: `Runs with ${names.length === 1 ? "the secret" : "the secrets"} ${list} in its environment.${decision.behavior === "ask" && decision.reason ? ` ${decision.reason}` : ""}`,
            // Once at a time: an "always" here would also let the agent's own shell run such commands unasked.
            suggestions: [],
            sandbox: undefined,
            needsClassifier: undefined,
        };
        const title = `RunWithSecrets(${list})`;
        const answer = await this.host.o.host.askPermission({ tool: BashTool, input, title, decision: ask, secrets: names, ...more });
        if (signal.aborted) return { message: "Interrupted by user" };
        if (answer.allow) return undefined;
        const fb = answer.feedback?.trim();
        if (!answer.unanswered) declined?.(declinedCall("RunWithSecrets", title, input), fb);
        if (fb) return { message: `The user declined this command and said:\n${redact(fb)}`, fromUser: true };
        return { message: "The user declined this command. Don't retry it; wait for the user to say how to proceed." };
    }

    /**
     * Claude Code or Codex asks about its run_with_secrets call: its mode wants the user for it, who gets the command to
     * answer. What the call is refused, run or asked about for whatever the mode, the tool sees to when it comes (runWithSecrets).
     */
    async secretsPermission(req: BackendPermission, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        const { command, secrets, description, timeout } = req.input as { command: string; secrets: string[]; description?: string; timeout?: number };
        if (!this.host.state.secrets || secretCallError(req.input, this.host.state.secrets)) return { allow: true };
        const r = this.secretsRule(req.input);
        if (r.refused || r.asks) return { allow: true };
        // A hook of the user's that says ask is theirs to answer, in Bypass too, as is a rule there (usersOwnAsk).
        if ((r.runs && !req.ownBypassAsk && req.hookDecision !== "ask") || req.hookDecision === "allow") return { allow: true };
        const no = await this.askSecrets({ command, description, timeout }, [...new Set(secrets)], r.decision, signal, declined, {
            ...(req.agentLabel || req.asker ? { agentLabel: req.agentLabel ?? req.asker } : {}),
            ...(req.callId ? { callId: req.callId } : {}),
            ...(req.background ? { background: true } : {}),
            signal,
        });
        return no ? { allow: false, ...no, stop: false } : { allow: true };
    }

    /**
     * run_with_secrets: one command with Cavvy's Bash and those secrets. The user typed them in for this, so they're no
     * reason to ask: it goes by the permission mode, as a command of the CLI's own does. Claude Code's and Codex's mode
     * decided on the call before it came (cliDecides, secretsPermission), so past the user's rules it runs. For any other
     * CLI Cavvy asks here where the mode asks about commands: not in Auto or Bypass.
     */
    async runWithSecrets(o: { command: string; names: string[]; description?: string; timeoutMs?: number; cli?: string }, signal: AbortSignal): Promise<ServerToolResult> {
        const refuse = (text: string): ServerToolResult => ({ text, isError: true });
        const store = this.host.state.secrets;
        if (!store) return refuse("This session holds no secrets.");
        const input = { command: o.command, description: o.description, timeout: o.timeoutMs };
        const rule = () => this.secretsRule({ ...input, secrets: o.names });
        const r = rule();
        if (r.refused) return refuse(r.refused);
        if (r.asks || (!r.runs && !decidesOnSecrets(o.cli) && this.host.o.mode.get() !== "auto")) {
            // The signal withdraws the prompt if the CLI cancels the call.
            const no = await this.askSecrets(input, o.names, r.decision, signal, this.servedDeclined, { signal });
            if (no) return refuse(no.message);
            // The mode or the rules may have changed while it was asked: to Plan, where nothing runs.
            const now = rule().refused;
            if (now) return refuse(now);
        }
        // Its own copy of the state: these secrets only, and a cd in it doesn't move the session.
        const state: ToolState = { ...this.host.state, secrets: store.only(o.names) };
        let ran: ToolResult;
        try {
            ran = await BashTool.run(input, { ...this.host.calls.toolContext("", signal), state, onProgress: undefined, signInTool: this.host.o.host.ui.requestSignIn ? "request_sign_in" : undefined });
        } catch (e) {
            ran = { content: signal.aborted ? "Interrupted by user" : `Tool error: ${redact((e as Error).message ?? String(e))}`, isError: true };
        }
        return { text: redact(ran.content), isError: ran.isError };
    }
}

/** Whether this CLI's own mode decides on a run_with_secrets call before it comes (OrchestratorServer.cliDecides): seen on Claude Code 2.1.311 to 2.1.358 and Codex 0.177. */
export const decidesOnSecrets = (cli: string | undefined) => cli === "claude-code" || cli === "codex";
