// A tool call the model made, from its input to its result: checked, asked about, run, and what its hooks said of it.
import { readFile } from "fs/promises";
import { join, relative } from "path";
import { STEERING } from "./history-digest";
import { pastedTexts } from "../providers/files";
import { formatForModel, redactedReport, summaryLine } from "../lsp/diagnostics";
import { expandPath, canonical, isInside } from "../util/files";
import { DIAGNOSED_TOOLS, MAX_FILE_CHARS } from "../lsp/manager";
import { fitToolImages } from "../providers/images";
import { redact } from "../util/redact";
import { cavvyHome } from "../config/paths";
import { sandboxKind, sandboxPolicy, type Sandbox } from "../permissions/sandbox";
import { servedSimulatorName } from "../tools/simulator-tools";
import { servedBrowserName } from "../tools/browser-tools";
import { narrowerMode } from "./peers";
import { lentMode, lentAs } from "../tools/lent";
import { declinedCall, redactResult } from "./backend-events";
import { needsSummary, summaryFits, type ReviewContext } from "../permissions/classifier";
import { mcpServerOf } from "./reach";
import { isAbort } from "./request-errors";
import type { Decision } from "../permissions/checker";
import { readOnlyRefusal, oneLineSummary, reminder } from "./turn-notes";
import { coerceInput, validateInput } from "../tools/index";
import { isReadOnlyCommand } from "../permissions/read-only";
import { isReadOnly, isShellTool, isComputerTool, type ToolDisplay, type ToolResult, type ToolContext, type Tool, type ToolState } from "../tools/types";
import { modelRef, textOf, type ToolResultPart, type ImagePart, type UserContent, type ToolCallPart, type ModelInfo } from "../providers/types";
import { catalog } from "./delegation";
import type { PermissionMode } from "../permissions/modes";
import type { AgentEvent, AgentOptions } from "./agent";
import type { SignInWatch } from "./sign-in-watch";
import type { AgentHooks } from "./agent-hooks";
import type { ServedTools } from "./served-tools";
import type { Session } from "./session";
import type { SubAgents } from "./sub-agents";

/** A call ready to run, or the answer it gets instead. */
type PreparedTool = { tool: Tool<any>; input: any; auto?: string; sandbox?: boolean } | { result: ToolResultPart; stop?: boolean };

/** What the agent hears when the auto-mode reviewer blocks an action. */
function blockedByReviewer(reason: string): string {
    return `Auto mode's safety reviewer blocked this: ${reason || "it isn't routine"}\nDon't try to get the same result another way (another command, a script, a split or encoded form): that will be blocked too. If a clearly safer approach does the job, take it; if not, stop and tell the user what you need and why.`;
}

/** What it needs of the agent. */
export interface ToolCallsHost {
    readonly signIns: Pick<SignInWatch, "askedToSignIn" | "sawSignedOut">;
    emit(e: AgentEvent): void;
    findTool(name: string): Tool<any> | undefined;
    readonly hooks: Pick<AgentHooks, "cwdChanged" | "hookStop" | "run" | "tellWithResults">;
    readonly model: ModelInfo;
    noteModeChange(from: PermissionMode, to: PermissionMode): void;
    readonly o: Pick<AgentOptions, "checker" | "classifier" | "delegatedTask" | "helpers" | "host" | "isSubagent" | "listings" | "memoryDir" | "mode" | "parentRequests" | "readOnly" | "sessionMode" | "settings">;
    dropStateNote(kind: "mode"): void;
    projectTrusted(): boolean | undefined;
    readonly served: Pick<ServedTools, "inputRefusal" | "servedDeclined">;
    readonly session: Pick<Session, "messageCount" | "messages">;
    readonly state: ToolState;
    readonly subagents: Pick<SubAgents, "runSubagent" | "taskStatus">;
    readonly tools: Tool<any>[];
}

export class ToolCalls {
    constructor(private readonly host: ToolCallsHost) {}

    /** The last few tool calls, for the auto-mode reviewer ("Bash: npm test"). */
    private recentActions: string[] = [];

    /** The session is in Bypass (a read-only agent's own mode is another: `sessionMode`): nothing is asked about. */
    inBypass(): boolean {
        return (this.host.o.sessionMode?.() ?? this.host.o.mode.get()) === "bypassPermissions";
    }

    /** The lender's mode each call of a lent tool was decided under (prepare), for as long as the call is. */
    private lentDecided = new WeakMap<ToolCallPart, PermissionMode>();

    toolContext(callId: string, signal: AbortSignal, sandbox?: Sandbox): ToolContext {
        return {
            callId: callId || undefined,
            sandbox,
            state: this.host.state,
            settings: this.host.o.settings(),
            signal,
            mode: () => this.host.o.mode.get(),
            setMode: (m) => {
                const from = this.host.o.mode.get();
                this.host.o.mode.set(m);
                // ExitPlanMode reports the change in its own result: the model knows the mode now.
                if (from !== "plan") this.host.noteModeChange(from, m);
                else this.host.dropStateNote("mode");
            },
            onProgress: (text) => this.host.emit({ type: "tool_progress", id: callId, text }),
            ui: this.host.o.host.ui,
            // A sub-agent has no way to ask the user: its parent hears what's signed out from its report.
            signInTool: this.host.o.isSubagent || !this.host.o.host.ui.requestSignIn ? undefined : "RequestSignIn",
            // Only the session's own agent can be woken: a sub-agent's turn ends with its task.
            wakes: this.host.o.isSubagent ? undefined : this.host.state.wakes,
            hidden: (toolName, abs) => this.host.o.checker.hiddenFromSearch(toolName, abs),
            runSubagent: this.host.o.isSubagent ? undefined : (opts, sig) => this.host.subagents.runSubagent(callId, opts, sig),
            taskStatus: this.host.o.isSubagent ? undefined : (id, ms, sig) => this.host.subagents.taskStatus(id, ms, sig),
            listModels: this.host.o.isSubagent ? undefined : (opts, sig) => catalog(this.host.state.projectRoot, { ...opts, projectAgents: this.host.projectTrusted(), listings: this.host.o.listings?.(), current: modelRef(this.host.model), signal: sig }),
            webSearch: this.host.o.helpers?.webSearch,
            sample: this.host.o.helpers?.sample,
            summarize: this.host.o.helpers?.complete
                ? (content, prompt, sig) =>
                      this.host.o.helpers!.complete!(
                          "You extract information from web pages. Answer the request using only the page content provided. Be concise; quote exact values, code and URLs where relevant.",
                          `Request: ${prompt}\n\nPage content:\n${content}`,
                          sig,
                      )
                : undefined,
        };
    }

    private concurrent(tool: Tool<any> | undefined, input: unknown): boolean {
        if (!tool) return true;
        if (tool.name === "Task") return true;
        try {
            return isReadOnly(tool, input);
        } catch {
            return false;
        }
    }

    async executeTools(calls: ToolCallPart[], signal: AbortSignal): Promise<{ results: ToolResultPart[]; denied: boolean }> {
        const results = new Map<string, ToolResultPart>();
        let denied = false;
        let i = 0;
        while (i < calls.length) {
            // A batch: consecutive concurrency-safe calls, or a single other call.
            const batch: ToolCallPart[] = [];
            const first = calls[i]!;
            if (this.concurrent(this.host.findTool(first.name), first.input)) {
                while (i < calls.length && this.concurrent(this.host.findTool(calls[i]!.name), calls[i]!.input)) batch.push(calls[i++]!);
            } else batch.push(calls[i++]!);

            const approved: { call: ToolCallPart; tool: Tool<any>; input: any; auto?: string; sandbox?: boolean }[] = [];
            for (const call of batch) {
                // A hook's continue:false ends the turn here, so later calls in the reply don't run.
                if (denied || signal.aborted || this.host.hooks.hookStop) break;
                const prep = await this.prepare(call, signal);
                if ("result" in prep) {
                    results.set(call.id, prep.result);
                    if (prep.stop) denied = true;
                } else approved.push({ call, ...prep });
            }
            if (signal.aborted) break;
            await Promise.all(approved.map(async (a) => results.set(a.call.id, await this.runTool(a.call, a.tool, a.input, signal, a.auto, a.sandbox))));
            if (denied || signal.aborted || this.host.hooks.hookStop) break;
        }
        const out: ToolResultPart[] = calls.map(
            (c) =>
                results.get(c.id) ?? {
                    type: "tool_result",
                    toolCallId: c.id,
                    toolName: c.name,
                    content: signal.aborted
                        ? "Interrupted by user before this tool ran."
                        : this.host.hooks.hookStop
                          ? `Not run: a hook stopped the turn (${this.host.hooks.hookStop}).`
                          : "Not run: the user rejected an earlier tool call in this batch.",
                    isError: true,
                },
        );
        return { results: out, denied };
    }

    private errorResult(call: ToolCallPart, content: string, display?: ToolDisplay, quiet = false): ToolResultPart {
        const r: ToolResult = { content, isError: true, display };
        if (!quiet) this.host.emit({ type: "tool_end", call, result: r, durationMs: 0 });
        return { type: "tool_result", toolCallId: call.id, toolName: call.name, content, isError: true };
    }

    private toolTitle(tool: Tool<any>, input: any, fallback: string): string {
        try {
            return tool.title(input);
        } catch {
            return fallback;
        }
    }

    // Read-only agents (explore) never change anything, whatever a hook later rewrites the call into.
    private writesInReadOnly(tool: Tool<any>, input: any): boolean {
        return Boolean(this.host.o.readOnly && (tool.category === "edit" || (isShellTool(tool.name) && !isReadOnlyCommand(String(input.command ?? ""))) || (tool.category === "mcp" && !isReadOnly(tool, input))));
    }

    private async applyPreToolUseHook(
        call: ToolCallPart,
        tool: Tool<any>,
        input: any,
        title: string,
        ctx: ToolContext,
        signal: AbortSignal,
        quiet: boolean,
    ): Promise<{ input: any; title: string; hookDecision?: "allow" | "deny" | "ask" } | { result: ToolResultPart }> {
        const h = await this.host.hooks.run("PreToolUse", { tool_name: tool.name, tool_input: input, tool_use_id: call.id }, signal);
        if (this.host.hooks.hookStop) return { result: this.errorResult(call, `Stopped by PreToolUse hook: ${this.host.hooks.hookStop}`, undefined, quiet) };
        if (h?.blocked) return { result: this.errorResult(call, `Blocked by PreToolUse hook: ${h.blocked}`, undefined, quiet) };
        const hookDecision = h?.decision;
        if (hookDecision === "deny") return { result: this.errorResult(call, `Denied by PreToolUse hook${h?.reason ? `: ${h.reason}` : ""}`, undefined, quiet) };
        if (h?.updatedInput) {
            // The hook's input replaces the model's, and is checked like it.
            input = coerceInput(tool, h.updatedInput);
            title = this.toolTitle(tool, input, call.name);
            // An app's rules go by what its name is found to be (the tool's own check), so it's looked up again.
            const err = isComputerTool(tool.name) ? await this.host.served.inputRefusal(tool, input, ctx) : validateInput(tool, input);
            if (err) return { result: this.errorResult(call, `A PreToolUse hook changed the input to something invalid: ${err}`, undefined, quiet) };
            if (this.writesInReadOnly(tool, input)) return { result: this.errorResult(call, readOnlyRefusal(tool.name, String(input.command ?? "")), undefined, quiet) };
        }
        return { input, title, hookDecision };
    }

    private async reviewWithClassifier(
        call: ToolCallPart,
        tool: Tool<any>,
        input: any,
        sandbox: boolean | undefined,
        decision: Decision,
        signal: AbortSignal,
        quiet: boolean,
    ): Promise<{ done: PreparedTool } | { classifierReason?: string; summary?: string }> {
        try {
            const v = await this.host.o.classifier!.classify({ toolName: tool.name, input, cwd: this.host.state.cwd, context: this.reviewContext(), sandboxed: sandbox, sensitive: decision.sensitive }, signal);
            if (v.decision === "allow") return { done: { tool, input, sandbox, auto: v.ms === undefined ? v.reason : `${v.reason} (reviewed in ${(v.ms / 1000).toFixed(1)}s)` } };
            // Told why, the agent can take a safer way (the user decides once blocks pile up).
            if (v.decision === "block") {
                void this.host.hooks.run("PermissionDenied", { tool_name: tool.name, tool_input: input, tool_use_id: call.id, reason: v.reason });
                return { done: { result: this.errorResult(call, blockedByReviewer(v.reason), undefined, quiet) } };
            }
            return { classifierReason: v.reason, summary: v.summary };
        } catch (e) {
            if (isAbort(e, signal)) return { done: { result: this.errorResult(call, "Interrupted", undefined, quiet) } };
            return {};
        }
    }

    private async applyPermissionRequestHook(
        call: ToolCallPart,
        tool: Tool<any>,
        input: any,
        mode: PermissionMode,
        sandbox: boolean | undefined,
        ctx: ToolContext,
        signal: AbortSignal,
        quiet: boolean,
    ): Promise<PreparedTool | undefined> {
        const h = await this.host.hooks.run("PermissionRequest", { tool_name: tool.name, tool_input: input, ...(tool.category === "mcp" ? { mcp_server: mcpServerOf(tool.name) } : {}) }, signal);
        // continue: false ends the turn whatever the hook decided, as on every event.
        if (this.host.hooks.hookStop) return { result: this.errorResult(call, `Stopped by PermissionRequest hook: ${this.host.hooks.hookStop}`, undefined, quiet) };
        if (h?.permission?.behavior === "allow") {
            const approvedInput = h.updatedInput ? coerceInput(tool, h.updatedInput) : input;
            const err = h.updatedInput ? (isComputerTool(tool.name) ? await this.host.served.inputRefusal(tool, approvedInput, ctx) : validateInput(tool, approvedInput)) : undefined;
            if (err) return { result: this.errorResult(call, `A PermissionRequest hook changed the input to something invalid: ${err}`, undefined, quiet) };
            if (!h.updatedInput) return { tool, input, sandbox, auto: "hook" };
            if (this.writesInReadOnly(tool, approvedInput)) return { result: this.errorResult(call, readOnlyRefusal(tool.name, String(approvedInput.command ?? "")), undefined, quiet) };
            // The hook answers for you, but not past a deny rule, and the new command gets its own sandbox.
            const again = this.host.o.checker.check(tool, approvedInput, mode, this.host.state.cwd);
            if (again.behavior === "deny") return { result: this.errorResult(call, again.reason ?? "Permission denied", undefined, quiet) };
            const hosts = isShellTool(tool.name) && again.sandbox && again.hosts?.length ? { allowedHosts: again.hosts } : {};
            return { tool, input: "allowedHosts" in hosts ? { ...approvedInput, ...hosts } : approvedInput, sandbox: again.sandbox, auto: "hook" };
        }
        if (h?.permission?.behavior === "deny") return { result: this.errorResult(call, h.permission.message || "Denied by a PermissionRequest hook", undefined, quiet), stop: h.permission.interrupt };
        return undefined;
    }

    private async askToolPermission(o: {
        call: ToolCallPart;
        tool: Tool<any>;
        input: any;
        asked: any;
        title: string;
        decision: Decision;
        sandbox?: boolean;
        classifierReason?: string;
        summary?: string;
        served?: Tool<any>;
        ctx: ToolContext;
        signal: AbortSignal;
        quiet: boolean;
    }): Promise<PreparedTool> {
        const { call, tool, input, asked, title, sandbox, classifierReason, served, ctx, signal, quiet } = o;
        let { decision, summary } = o;
        if (!this.host.o.host.askPermission) {
            return {
                result: this.errorResult(
                    call,
                    `Permission to use ${tool.name} was not granted (non-interactive session). ${decision.reason ?? ""} Allow it with --allowedTools, a permission rule, or --permission-mode.`.trim(),
                    undefined,
                    quiet,
                ),
            };
        }
        let preview: ToolDisplay | undefined;
        try {
            preview = oneLineSummary(await tool.preview?.(input, ctx));
        } catch {
            // preview is optional
        }
        // No reviewer ran (or it gave none): a long command gets a line from the model, but the popup never waits long for it.
        const command = isShellTool(tool.name) ? String(input.command ?? "") : "";
        if (!summary && command && needsSummary(command)) summary = await this.host.o.classifier?.summarize({ toolName: tool.name, input, cwd: this.host.state.cwd }, signal);
        if (signal.aborted) return { result: this.errorResult(call, "Interrupted by user", undefined, quiet) };
        // Whichever step wrote it (the summary model, the full review, a repeated block), none for an action it couldn't see whole.
        if (summary && !summaryFits(input)) summary = undefined;
        decision = this.host.o.checker.withGrant(tool, asked, decision, this.host.state.cwd);
        const answer = await this.host.o.host.askPermission({ tool, input, title, decision, preview, classifierReason, summary, agentLabel: this.host.o.isSubagent ? "sub-agent" : undefined, callId: call.id, ...(quiet ? { signal } : {}) });
        if (signal.aborted) return { result: this.errorResult(call, "Interrupted by user", undefined, quiet) };
        // The reviewer sent it to the user, who has now decided: its blocks count afresh.
        if (classifierReason !== undefined) this.host.o.classifier?.userDecided();
        if (answer.setMode) {
            const from = this.host.o.mode.get();
            this.host.o.mode.set(answer.setMode);
            this.host.noteModeChange(from, answer.setMode);
        }
        if (answer.rules?.length) {
            if (answer.scope === "session" || !answer.scope) this.host.o.checker.allowForSession(answer.rules);
            else {
                this.host.o.checker.allowForSession(answer.rules);
                this.host.o.host.saveRules?.(answer.rules, answer.scope);
            }
        }
        if (answer.allow) {
            // "Allow once" covers this call only. With a grant, this exact action and what the grant covers run unasked for the session.
            const grant = answer.grant ? decision.grant : undefined;
            this.host.o.checker.approve(tool, asked, this.host.state.cwd, { sandbox, grant });
            if (grant) this.host.o.checker.applyGrant(grant);
            return { tool, input, sandbox };
        }
        const fb = answer.feedback?.trim();
        // One of the session's own model is in the history with its result.
        if (served && !answer.unanswered) this.host.served.servedDeclined?.(declinedCall(tool.name, title, input), fb);
        if (fb) {
            return { result: this.errorResult(call, `The user declined this tool call and said:\n${fb}`, undefined, quiet) };
        }
        return {
            result: this.errorResult(call, "The user declined this tool call. Stop and wait for the user to tell you how to proceed; don't retry it.", undefined, quiet),
            stop: true,
        };
    }

    /**
     * Validate and get permission. Either an approved job or a ready result.
     * `served`: the tool, for a call a backend made through Cavvy MCP server (it shows as the backend's own tool call).
     */
    async prepare(
        call: ToolCallPart,
        signal: AbortSignal,
        served?: Tool<any>,
        lent = false,
    ): Promise<PreparedTool> {
        const quiet = Boolean(served);
        const tool = served ?? this.host.findTool(call.name);
        if (!tool) {
            if (!quiet) this.host.emit({ type: "tool_start", call, title: call.name });
            return { result: this.errorResult(call, `No such tool: ${call.name}. Available tools: ${this.host.tools.map((t) => t.name).join(", ")}`, undefined, quiet) };
        }
        let input: any = coerceInput(tool, call.input ?? {});
        let title = this.toolTitle(tool, input, call.name);
        if (!quiet) this.host.emit({ type: "tool_start", call, title, tool });

        const ctx = this.toolContext(call.id, signal);
        const invalid = await this.host.served.inputRefusal(tool, input, ctx);
        if (invalid) return { result: this.errorResult(call, invalid, undefined, quiet) };
        if (this.writesInReadOnly(tool, input)) return { result: this.errorResult(call, readOnlyRefusal(tool.name, String(input.command ?? "")), undefined, quiet) };

        const settings = this.host.o.settings();
        let hookDecision: "allow" | "deny" | "ask" | undefined;
        if (settings.hooks?.PreToolUse?.length) {
            const pre = await this.applyPreToolUseHook(call, tool, input, title, ctx, signal, quiet);
            if ("result" in pre) return pre;
            ({ input, title, hookDecision } = pre);
        }

        // A tool another machine lends: no freer than that machine's own default (tools/lent.ts).
        const lender = lentMode(tool.name, this.host.state);
        // Read with it: what the reviewer or the user allows from here on was decided under this one.
        if (lender) this.lentDecided.set(call, lentAs(tool.name));
        const mode = lender ? narrowerMode(this.host.o.mode.get(), lender) : this.host.o.mode.get();
        const decision = this.host.o.checker.check(tool, input, mode, this.host.state.cwd, { memoryDir: this.host.o.memoryDir });
        if (decision.behavior === "deny") return { result: this.errorResult(call, decision.reason ?? "Permission denied", undefined, quiet) };
        // What an approval is recorded as: the call as the model made it, before hosts are added.
        const asked = input;
        // The hosts the checker opens by itself (settings, registries) join the ones the command listed.
        if (isShellTool(tool.name) && decision.sandbox && decision.hosts?.length) input = { ...input, allowedHosts: decision.hosts };
        // Whatever approves it, a command the checker sandboxed stays sandboxed.
        const sandbox = decision.sandbox;
        // Lent to another machine: asked about there, under its session's mode (runLent). Past a deny, it runs.
        if (lent) return { tool, input, sandbox };
        if (decision.behavior === "allow" && hookDecision !== "ask") return { tool, input, sandbox, auto: sandbox ? "sandboxed" : undefined };
        if (hookDecision === "allow" && !decision.dangerous) return { tool, input, sandbox, auto: "hook" };

        // A browser tool Claude Code or Codex calls, in auto mode: runs without Cavvy's reviewer, as T3 Code's do (that
        // reviewer would be a one-off run of the CLI itself). Rules, plan mode, read-only agents and hooks still hold.
        if (served && (servedBrowserName(tool.name) || servedSimulatorName(tool.name)) && decision.needsClassifier && !decision.dangerous && hookDecision !== "ask") return { tool, input, sandbox, auto: "auto mode" };

        let classifierReason: string | undefined;
        let summary: string | undefined;
        // A hook that asked wants the user, not the auto-mode reviewer.
        if (decision.needsClassifier && !decision.dangerous && hookDecision !== "ask" && this.host.o.classifier) {
            const reviewed = await this.reviewWithClassifier(call, tool, input, sandbox, decision, signal, quiet);
            if ("done" in reviewed) return reviewed.done;
            ({ classifierReason, summary } = reviewed);
        }

        if (settings.hooks?.PermissionRequest?.length) {
            const decided = await this.applyPermissionRequestHook(call, tool, input, mode, sandbox, ctx, signal, quiet);
            if (decided) return decided;
        }

        return this.askToolPermission({ call, tool, input, asked, title, decision, sandbox, classifierReason, summary, served, ctx, signal, quiet });
    }

    /** `served`: a call a backend made through Cavvy MCP server (no events; hook context is collected here). */
    async runTool(call: ToolCallPart, tool: Tool<any>, input: any, signal: AbortSignal, auto?: string, sandboxed?: boolean, served?: string[]): Promise<ToolResultPart> {
        const quiet = Boolean(served);
        const started = Date.now();
        this.noteAction(tool, input);
        if (auto && !quiet) this.host.emit({ type: "tool_approved", id: call.id, reason: auto, sandboxed });
        let sandbox: Sandbox | undefined;
        if (sandboxed) {
            const kind = sandboxKind();
            // Approved on the condition that it's contained: never fall back to running it bare.
            if (!kind) return this.errorResult(call, "The sandbox this command was approved for isn't available. Run it with dangerouslyDisableSandbox: true to have it reviewed instead.", undefined, quiet);
            sandbox = { kind, policy: sandboxPolicy(this.host.o.checker.workspaceRoots(), { cavvyHome: cavvyHome() }) };
        }
        let result: ToolResult;
        const cwdBefore = this.host.state.cwd;
        try {
            result = await tool.run(input, { ...this.toolContext(call.id, signal, sandbox), lentAs: this.lentDecided.get(call) });
        } catch (e) {
            result = signal.aborted ? { content: "Interrupted by user", isError: true } : { content: `Tool error: ${redact((e as Error).message ?? String(e))}`, isError: true };
        }
        const durationMs = Date.now() - started;
        // Tools redact their own output; this catches any that print a secret (RequestSecret's) without doing so, before hooks, windows or the model.
        result = redactResult(result);
        // Its images fitted to what providers take, before anything shows or stores them.
        result = await fitToolImages(result);
        if (!this.host.o.isSubagent && this.host.state.cwd !== cwdBefore) void this.host.hooks.cwdChanged(cwdBefore);
        if (!result.isError && DIAGNOSED_TOOLS.has(tool.name) && this.host.state.lsp && !signal.aborted) result = await this.withDiagnostics(result, input, signal);
        // Succeeded: PostToolUse. Failed: PostToolUseFailure (a stopped tool runs neither, as in Claude Code).
        const event = result.isError ? "PostToolUseFailure" : "PostToolUse";
        if (this.host.o.settings().hooks?.[event]?.length && !signal.aborted) {
            const payload = result.isError
                ? { tool_name: tool.name, tool_input: input, tool_use_id: call.id, error: result.content.slice(0, 20_000), is_interrupt: false, duration_ms: durationMs }
                : { tool_name: tool.name, tool_input: input, tool_use_id: call.id, tool_response: { content: result.content.slice(0, 20_000), is_error: false }, duration_ms: durationMs };
            const h = await this.host.hooks.run(event, { ...payload, ...(tool.category === "mcp" ? { mcp_server: mcpServerOf(tool.name) } : {}) }, signal);
            if (h?.updatedToolOutput !== undefined) result = { ...result, content: redact(h.updatedToolOutput) };
            if (h?.blocked) result = { ...result, content: `${result.content}\n\n${event} hook feedback:\n${h.blocked}` };
            const context = h?.additionalContext && `Context from a ${event} hook (${tool.name}):\n${h.additionalContext}`;
            if (context && served) served.push(context);
            else if (context) this.host.hooks.tellWithResults(context);
        }
        if (tool.name === "RequestSignIn") this.host.signIns.askedToSignIn((input as { target?: unknown }).target);
        else if (tool.name === "Bash") this.host.signIns.sawSignedOut((input as { command?: unknown }).command, result.content, Boolean(result.isError));
        if (!quiet) this.host.emit({ type: "tool_end", call, result, durationMs: Date.now() - started });
        return {
            type: "tool_result",
            toolCallId: call.id,
            toolName: call.name,
            content: result.content,
            images: result.images as ImagePart[] | undefined,
            isError: result.isError,
        };
    }

    /** The language server's news on an edited file, after the tool's result (and under it, for the user). */
    private async withDiagnostics(result: ToolResult, input: { file_path?: unknown }, signal: AbortSignal): Promise<ToolResult> {
        if (typeof input.file_path !== "string") return result;
        const abs = expandPath(input.file_path, this.host.state.cwd);
        if (!this.host.state.lsp!.handles(abs) || Bun.file(abs).size > MAX_FILE_CHARS) return result;
        try {
            // From disk: what the result shows is redacted.
            const text = await readFile(abs, "utf-8");
            const report = await this.host.state.lsp!.afterEdit(abs, text, signal);
            if (!report) return result;
            return { ...result, content: `${result.content}\n\n${redact(formatForModel(report))}`, display: { ...result.display, diagnostics: redactedReport(report) } };
        } catch {
            return result;
        }
    }

    /**
     * The language server's news on files a backend changed itself (Codex has
     * no diagnostics of its own): a note for the model, and a line for the user.
     */
    async diagnoseBackendEdits(paths: string[], signal: AbortSignal): Promise<string | undefined> {
        const lsp = this.host.state.lsp;
        if (!lsp || signal.aborted) return undefined;
        const root = this.host.state.projectRoot;
        const real = canonical(root);
        const files: { path: string; text: string }[] = [];
        for (const p of paths) {
            let abs = expandPath(p, this.host.state.cwd);
            // The backend names files by their real path; the servers know the project by the path it was opened at.
            if (!isInside(abs, root) && isInside(abs, real)) abs = join(root, relative(real, abs));
            if (!lsp.handles(abs)) continue;
            try {
                if (Bun.file(abs).size <= MAX_FILE_CHARS) files.push({ path: abs, text: await readFile(abs, "utf-8") });
            } catch {
                // gone (deleted, or moved again)
            }
        }
        if (!files.length) return undefined;
        const report = await lsp.afterEdits(files, signal).catch(() => undefined);
        if (!report || signal.aborted) return undefined;
        this.host.emit({ type: "notice", level: "info", message: `Diagnostics: ${summaryLine(report)} in ${report.files.map((f) => f.path).join(", ")}` });
        return redact(formatForModel(report));
    }

    /** Diagnostics that came after their edit stopped waiting, as a note for the model (and a line for the user). */
    lateDiagnostics(): UserContent | undefined {
        const late = this.host.state.lsp?.takeLate();
        if (!late) return undefined;
        this.host.emit({ type: "notice", level: "info", message: `Diagnostics: ${summaryLine(late)} in ${late.files.map((f) => f.path).join(", ")}` });
        return reminder(redact(formatForModel(late)));
    }

    /**
     * What the developer asked for: their last few messages (prompts and the
     * slash commands they ran), plus the compaction summary when their
     * earlier messages were folded into one. The summary is the model's
     * writing, so the reviewer is told not to treat it as the developer's.
     */
    requestContext(): Pick<ReviewContext, "requests" | "summary"> {
        const requests: string[] = [];
        let summary: string | undefined;
        for (let i = this.host.session.messageCount - 1; i >= 0; i--) {
            const m = this.host.session.messages[i]!;
            if (m.role !== "user") continue;
            const kind = m.meta?.kind;
            // A long paste rides as an attachment, but it's what the developer asked for too.
            const text = () => [textOf(m), ...pastedTexts(m.content)].join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
            if (kind === "summary") {
                summary = text() || undefined;
                break;
            }
            if (requests.length < 3 && (kind === "prompt" || kind === "command" || !m.meta)) {
                const t = text();
                if (t) requests.unshift(kind === "command" && m.meta?.display ? `(ran ${m.meta.display})\n${t}` : t);
            }
            // Messages the developer sent while tools ran ride along with the results, with what they pasted
            // (in tool results, a pasted text only ever comes with one of them).
            if (requests.length < 3 && kind === "tool_results") {
                const sent = m.content.flatMap((p) => (p.type === "text" && p.text.startsWith(STEERING) ? [p.text.slice(STEERING.length).trim()] : [])).filter(Boolean);
                const pasted = pastedTexts(m.content);
                if (sent.length || pasted.length) requests.unshift([sent.join("\n\n"), ...pasted].filter(Boolean).join("\n"));
            }
        }
        return { requests, summary };
    }

    private reviewContext(): ReviewContext {
        // The checker is the session's, shared with its sub-agents: so are the approvals.
        const approvals = this.host.o.checker.recentApprovals();
        if (this.host.o.parentRequests) return { ...this.host.o.parentRequests(), delegatedTask: this.host.o.delegatedTask, recentActions: [...this.recentActions], approvals };
        return { ...this.requestContext(), recentActions: [...this.recentActions], approvals };
    }

    private noteAction(tool: Tool<any>, input: any) {
        const i = (input ?? {}) as Record<string, unknown>;
        const what = i.command ?? i.file_path ?? i.notebook_path ?? i.url ?? i.pattern ?? i.path ?? i.query ?? JSON.stringify(input ?? {});
        this.recentActions.push(`${tool.name}: ${String(what).replace(/\s+/g, " ").slice(0, 300)}`);
        if (this.recentActions.length > 8) this.recentActions.shift();
    }
}
