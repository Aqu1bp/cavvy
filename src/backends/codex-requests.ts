// Approvals, hook calls and questions from the app-server.

import { asyncQuestions, commandApproval, fileApproval, permissionApproval, userInput, elicitationRequest, type CodexItem, type CodexNotification } from "./codex-protocol";
import { join } from "path";
import { askForm } from "../mcp/elicitation";
import { servedSuggestTool } from "../tools/suggest-tools";
import { servedSessionTool } from "../tools/session-tools";
import { servedWorktreeTool } from "../tools/worktree-tools";
import { servedComputerTool } from "../tools/computer-tools";
import { servedSimulatorTool } from "../tools/simulator-tools";
import { servedBrowserTool } from "../tools/browser-tools";
import { MONITOR_SERVER_TOOLS } from "../tools/monitor";
import type { HookEvent } from "../config/hook-config";
import { quoteMentions } from "../agent/skills";
import { answeredDisplay, answeredQuestion } from "../tools/meta-tools";
import type { AnsweredQuestion } from "../server/protocol/timeline";
import type { AgentEvent } from "../agent/agent";
import { reviewedAction, verdictKey, APPROVED_VERDICT, REVIEW_VERDICT, shownCommand, writtenPaths, insideWorkspace, changePreview, requestedPaths, type SubAgent, type OpenItem, type TurnOutput } from "./codex-items";
import { redact } from "../util/redact";
import { APP_TITLE } from "../config/paths";
import { registerTools, type ServerTool, type Registration } from "../mcp/server";
import { CODEX_HOOK_EVENTS, codexHookTaken, codexHookTool, preToolUseAnswer, subagentAnswer, nativeCall, type CodexHookEvent } from "./codex-hooks";
import { commandTitle } from "./cli";
import { codexPolicy } from "./codex-policy";
import { type Rpc, withTimeout } from "./codex-rpc";
import type { BackendTurn, SessionHost, TurnSink, BackendPermission, PermissionAnswer } from "./types";
import type { CodexSteering } from "./codex-steering";
import type { CodexAgents } from "./codex-agents";
import type { CodexModes } from "./codex-modes";
import type { CodexPlans } from "./codex-plans";
import type { CodexOutput } from "./codex-output";

/** Its question tools among the turn's actions, as Claude Code's is: a turn that only asks, and says nothing after the answer, still has a reply. */
export const ASKED = "AskUserQuestion";

/** A hook rewrote a call Codex asked about: Codex can only run what it asked, so the call is refused. */
const CANT_REWRITE = "A hook rewrote this call, and Codex can only run the call as it asked, so neither the rewrite nor the original ran.";

/** A PreToolUse rewrite Codex can't take: a patch (Cavvy sees it as an edit), a sub-agent, or a command without one. */
const CANT_REWRITE_NATIVE = "A PreToolUse hook rewrote this call into something Codex can't run in its place, so neither the rewrite nor the original ran.";

/** A request from a thread other than the main one. */
export interface Origin {
    thread: string;
    turnId?: string;
    sub?: SubAgent;
}

/** Said once: a Codex that doesn't run Cavvy's hooks itself doesn't start to. */
let saidNoNativeHooks = false;

interface RequestsHost {
    readonly aborted: boolean;
    readonly agents: Pick<CodexAgents, "subEmit" | "subs" | "unclaimedChanges">;
    readonly cliSession: Pick<SessionHost, "askQuestions" | "hooks" | "mode" | "permission">;
    input(text: string, images: BackendTurn["images"]): unknown[];
    readonly labels: ReadonlyMap<string, string>;
    readonly modes: Pick<CodexModes, "adopted" | "interrupt" | "turnMode">;
    output(): TurnOutput;
    readonly plans: Pick<CodexPlans, "goal">;
    readonly rpc: Pick<Rpc, "request">;
    readonly sink: TurnSink;
    readonly status: string | undefined;
    readonly steers: Pick<CodexSteering, "giveBack" | "steer" | "steerTurn" | "waitFor">;
    readonly stream: Pick<CodexOutput, "clearAsync" | "items">;
    subAsk(from?: Origin): Pick<BackendPermission, "background" | "signal">;
    readonly t: Pick<BackendTurn, "additionalDirectories" | "cwd" | "hooks" | "orchestrator" | "readOnly" | "signal" | "sink">;
    readonly threadId: string | undefined;
    readonly turnId: string | undefined;
}

export class CodexRequests {
    constructor(private readonly host: RequestsHost) {}

    /** PostToolUse hooks still running: the turn waits for them. */
    private hookRuns = new Set<Promise<void>>();
    /** Codex runs Cavvy's PreToolUse hooks itself, calling back to this server; without it, they see only what Codex asks about. */
    hookServer?: Registration;
    /** Codex runs Cavvy's hooks for these events itself (they're given to it, and it took them). */
    nativeHooks = false;
    nativeEvents: CodexHookEvent[] = [];
    /** What PreToolUse hooks (or the user, asked from one) already said of a call, for when Codex then asks about it. */
    private hookAnswers = new Map<string, "allow">();
    private questions = new Map<AbortController, Promise<void>>();
    /** Reviewer noes shown from item/autoApprovalReview/completed, by thread and reason, whose guardianWarning hasn't come yet. */
    private noesShown = new Map<string, number>();
    /** Codex's reviewer's approvals of items not started yet, by item id. */
    private pendingApprovals = new Map<string, string>();
    private readonly lifetime = new AbortController();
    private readonly invalidPatches = new Set<string>();
    /** Why an approval was refused, by item, for the item's result. */
    private refusals = new Map<string, string>();

    registerHooks() {
        this.nativeEvents = CODEX_HOOK_EVENTS.filter((e) => this.hooked(e));
        this.hookServer?.close();
        if (this.nativeEvents.length) this.hookServer = registerTools(this.nativeEvents.map((e) => this.hookTool(e)));
    }

    review({ method, params: p }: CodexNotification) {
        switch (method) {
            case "item/autoApprovalReview/completed": {
                if (p.review?.status === "approved") {
                    // Without an item id there is no command block to attach the verdict to.
                    if (typeof p.targetItemId !== "string" || !p.targetItemId) break;
                    // Redacted before it's trimmed: a secret can end in a space.
                    const reason = `Codex's reviewer (risk: ${redact(String(p.review.riskLevel ?? "unknown"))}): ${redact(String(p.review.rationale ?? "No reason supplied.")).trim()}`;
                    const open = this.host.stream.items.get(p.targetItemId);
                    if (open) this.emitApproval(p.targetItemId, reason, open.sub);
                    else {
                        // Its item has ended (the block takes it now), or hasn't started (it waits for the block).
                        this.emitApproval(p.targetItemId, reason, p.threadId ? this.host.agents.subs.get(p.threadId) : undefined);
                        this.pendingApprovals.set(p.targetItemId, reason);
                    }
                    break;
                }
                // Codex's reviewer said no: the model hears it from Codex; the user hears it here.
                const status = p.review?.status;
                if (status !== "denied" && status !== "timedOut") break;
                const what = reviewedAction(p.action);
                const why = typeof p.review?.rationale === "string" ? p.review.rationale.trim() : "";
                const verdict = status === "denied" ? "Codex's reviewer blocked" : "Codex's reviewer ran out of time on";
                this.host.sink.emit({ type: "notice", level: "warn", message: redact(`${verdict} ${what}${why ? `: ${why}` : "."}`) });
                if (why) {
                    const key = verdictKey(p.threadId, why);
                    this.noesShown.set(key, (this.noesShown.get(key) ?? 0) + 1);
                }
                break;
            }
            case "guardianWarning": {
                const msg = String(p.message ?? "").trim();
                if (!msg || APPROVED_VERDICT.test(msg)) break;
                // A rejection already shown with its action does not need a second notice.
                const reason = msg.match(REVIEW_VERDICT)?.[1]?.trim();
                const key = reason ? verdictKey(p.threadId, reason) : undefined;
                const shown = key ? (this.noesShown.get(key) ?? 0) : 0;
                if (key && shown > 0) {
                    if (shown === 1) this.noesShown.delete(key);
                    else this.noesShown.set(key, shown - 1);
                    break;
                }
                this.host.sink.emit({ type: "notice", level: "warn", message: redact(`Codex's reviewer: ${msg}`) });
                break;
            }
        }
    }

    private emitApproval(id: string, reason: string, sub?: SubAgent) {
        const e: AgentEvent = { type: "tool_approved", id, reason, sandboxed: false };
        if (sub) this.host.agents.subEmit(sub, e);
        else this.host.sink.emit(e);
    }

    /** What the user answered: Codex has no call for its questions, so the chat's row is a notice. */
    private showAnswer(a: AnsweredQuestion, sub?: SubAgent) {
        const row: AgentEvent = { type: "notice", level: "info", message: `You answered: ${answeredDisplay([a]).summary}`, data: { answered: a } };
        if (sub) return this.host.agents.subEmit(sub, row);
        this.host.sink.emit(row);
        this.noteAsking();
    }

    /** Lists its question among the turn's actions: when it asks, and when it's answered, as what joined the turn between them took the first (progress). */
    private noteAsking() {
        const { actions } = this.host.output();
        if (!actions.includes(ASKED)) actions.push(ASKED);
    }

    /** An async question is already acknowledged by Codex. Its answer is new user input, not an RPC response. */
    askAsync(item: CodexItem, _turn?: string): boolean {
        const { sink, signal } = this.host.t;
        const ask = sink.askWhileWorking;
        if (!ask || signal.aborted) return false;
        // Codex's own turns (a goal's) go on without the user: what they ask is text, not a card the next one waits for.
        // A goal's first turn runs with it still paused.
        if (this.host.modes.adopted || this.host.plans.goal?.status === "active" || this.host.plans.goal?.status === "paused") return false;
        const questions = asyncQuestions(item.questions);
        if (!questions) return false;
        const work = new AbortController();
        const run = async () => {
            const answers: string[] = [];
            for (const q of questions) {
                const picked = await ask(q, work.signal);
                if (signal.aborted || !this.questions.has(work)) return;
                if (!picked?.length) continue;
                const answer = redact(picked.join("\n"));
                // Other questions may be open, or skipped: it says which one it's for.
                answers.push(`Answer to "${q.question}": ${answer}`);
                this.showAnswer(answeredQuestion(q.question, picked));
            }
            if (!answers.length) return;
            // A $name in it is quoted, from the question or its options: in code, it isn't read as a skill to run.
            const text = quoteMentions(answers.join("\n"));
            // If the turn ended before it took the reply, the next segment carries it.
            const dropped = () => {
                if (signal.aborted || this.host.aborted || this.host.status === "failed") {
                    sink.emit({ type: "notice", level: "warn", message: "Codex didn’t receive your answer." });
                    return;
                }
                this.host.steers.giveBack([{ text, images: [], documents: [] }]);
            };
            if (!this.host.turnId || this.host.status !== undefined) return dropped();
            const sent = this.host.steers.steerTurn(this.host.turnId, this.host.input(text, []), text, { dropped });
            this.host.steers.waitFor(sent);
        };
        const pending = run().catch(() => {
            if (!signal.aborted) sink.emit({ type: "notice", level: "warn", message: "Couldn’t send your answer." });
        }).finally(() => this.questions.delete(work));
        this.questions.set(work, pending);
        this.noteAsking();
        return true;
    }

    get asking() {
        return this.questions.size > 0;
    }

    get runningHooks() {
        return this.hookRuns.size > 0;
    }

    finishHooks() {
        return Promise.allSettled([...this.hookRuns]);
    }

    /** Work and questions run concurrently. Only wait once Codex has finished its work. */
    async finishQuestions() {
        for (const work of this.questions.keys()) work.abort();
        await Promise.all(this.questions.values());
    }

    clearQuestions() {
        for (const work of this.questions.keys()) work.abort();
        this.questions.clear();
        this.host.stream.clearAsync();
    }

    takeRefusal(id: string, fallback: string): string;
    takeRefusal(id: string): string | undefined;
    takeRefusal(id: string, fallback?: string) {
        const r = this.refusals.get(id) ?? fallback;
        this.refusals.delete(id);
        return r;
    }

    /** Cavvy has hooks for this event. */
    hooked(event: HookEvent): boolean {
        return Boolean(this.host.t.hooks?.[event]?.length && this.host.cliSession.hooks);
    }

    /** Codex took Cavvy's PreToolUse hook, trusted (an older Codex doesn't list hooks, or doesn't run them). */
    async hooksTaken(cwd: string): Promise<boolean> {
        try {
            if (codexHookTaken(await withTimeout(this.host.rpc.request("hooks/list", { cwds: [cwd] }), 20_000, "Codex didn't list its hooks"), this.nativeEvents)) return true;
        } catch (e) {
            if (this.host.aborted) throw e;
        }
        if (!saidNoNativeHooks) this.host.sink.emit({ type: "notice", level: "info", message: this.nativeEvents.includes("PreToolUse") ? `This Codex doesn't run ${APP_TITLE}'s hooks itself, so it asks about every command and your PreToolUse hooks see only those. Codex 0.160 or later runs them before every tool call.` : `This Codex doesn't run ${APP_TITLE}'s hooks itself, so your SubagentStart and SubagentStop hooks can't add context or keep a sub-agent going. Codex 0.160 or later can.` });
        saidNoNativeHooks = true;
        return false;
    }

    /** A call refused before Codex started it shows as one, with why: Codex reports no item for it. */
    private refusedCall(id: string | undefined, call: { toolName: string; input: Record<string, unknown> }, reason: string, from?: Origin) {
        if (from && !from.sub) return;
        const c = { type: "tool_call" as const, id: id ?? `refused-${Date.now()}`, name: call.toolName, input: call.input };
        const target = call.toolName === "Bash" ? String(call.input.command ?? "") : String(call.input.file_path ?? "");
        const title = call.toolName === "Bash" ? commandTitle(target) : target ? `${call.toolName}(${target})` : call.toolName;
        for (const e of [{ type: "tool_start", call: c, title }, { type: "tool_end", call: c, result: { content: reason, isError: true }, durationMs: 0 }] as AgentEvent[]) {
            if (from?.sub) this.host.agents.subEmit(from.sub, e);
            else this.host.sink.emit(e);
        }
    }

    /** The tool one of Codex's hooks calls. Hidden from the model (MCP Apps visibility), so only the hook calls it. */
    private hookTool(event: CodexHookEvent): ServerTool {
        const pre = event === "PreToolUse";
        return {
            name: codexHookTool(event),
            description: `Runs ${APP_TITLE}'s ${event} hooks for Codex.`,
            inputSchema: pre ? { type: "object", properties: { tool_name: { type: "string" }, tool_input: {}, tool_use_id: { type: "string" } }, required: ["tool_name"] } : { type: "object", properties: { agent_id: { type: "string" } } },
            meta: { ui: { visibility: ["app"] } },
            call: async (args, { meta }) => {
                try {
                    return { text: pre ? await this.nativePreToolUse(args, meta) : await this.nativeSubagent(event as "SubagentStart" | "SubagentStop", args, meta) };
                } catch (e) {
                    // Refused rather than let through: Codex goes on with a call whose hook failed.
                    if (pre) return { text: preToolUseAnswer({ deny: `PreToolUse hooks couldn't run: ${redact((e as Error).message)}` }) };
                    this.host.sink.emit({ type: "notice", level: "warn", message: `${event} hooks couldn't run: ${redact((e as Error).message)}` });
                    return { text: "" };
                }
            },
        };
    }

    /**
     * Codex starts or finishes a sub-agent: Cavvy's hooks run, and what
     * they say goes back as Codex's own answer. SubagentStart's context is
     * given to the sub-agent; a SubagentStop block keeps it going, with the
     * reason as what to do next.
     */
    private async nativeSubagent(event: "SubagentStart" | "SubagentStop", args: Record<string, unknown>, meta: Record<string, unknown>): Promise<string> {
        if (this.host.aborted) return "";
        const agentId = typeof args.agent_id === "string" ? args.agent_id : "";
        const description = this.host.agents.subs.get(agentId)?.label ?? this.host.labels.get(agentId) ?? "";
        const said = typeof args.last_assistant_message === "string" ? args.last_assistant_message : "";
        const input = event === "SubagentStart" ? { agent_id: agentId, agent_type: "codex", description } : { agent_id: agentId, agent_type: "codex", description, stop_hook_active: args.stop_hook_active === true, last_assistant_message: said };
        const h = await this.host.cliSession.hooks!(event, input);
        if (h?.stop) {
            this.host.sink.emit({ type: "notice", level: "warn", message: `Stopped by a hook: ${h.stop}` });
            this.host.modes.interrupt(this.origin({ threadId: meta.threadId }));
            return "";
        }
        return subagentAnswer(event, { context: h?.additionalContext, block: event === "SubagentStop" ? h?.blocked : undefined });
    }

    /**
     * Codex is about to make a tool call (any thread, any mode): Cavvy's
     * PreToolUse hooks run, and what they say goes back as Codex's own hook
     * answer. A rewrite is checked as the call it becomes (rules, read-only,
     * the mode), and a hook that asks gets the user now: Codex itself may not ask.
     */
    private async nativePreToolUse(args: Record<string, unknown>, meta: Record<string, unknown>): Promise<string> {
        if (this.host.aborted) return preToolUseAnswer({ deny: "Interrupted by user." });
        if (this.hooksItself(String(args.tool_name ?? ""))) return "";
        const from = this.origin({ threadId: meta.threadId });
        const agentLabel = from ? (from.sub?.label ?? "Codex sub-agent") : undefined;
        const id = typeof args.tool_use_id === "string" ? args.tool_use_id : undefined;
        const call = nativeCall(String(args.tool_name ?? ""), args.tool_input, this.host.t.cwd);
        const h = await this.host.cliSession.hooks!("PreToolUse", { tool_name: call.toolName, tool_input: call.input, ...(id ? { tool_use_id: id } : {}) });
        const context = h?.additionalContext;
        const deny = (reason: string) => {
            this.refusedCall(id, call, reason, from);
            return preToolUseAnswer({ deny: reason, context });
        };
        if (h?.stop) {
            this.host.sink.emit({ type: "notice", level: "warn", message: `Stopped by a hook: ${h.stop}` });
            this.host.modes.interrupt(from);
            return deny(`Stopped by PreToolUse hook: ${h.stop}`);
        }
        if (h?.blocked) return deny(`Blocked by PreToolUse hook: ${h.blocked}`);
        if (h?.decision === "deny") return deny(`Denied by PreToolUse hook${h.reason ? `: ${h.reason}` : ""}`);
        const bypass = (this.host.modes.turnMode ?? this.host.cliSession.mode()) === "bypassPermissions";
        const hookDecision = h?.decision === "allow" || h?.decision === "ask" ? h.decision : undefined;
        // Codex runs a rewrite in the call's place only where its input is Cavvy's (a command, an MCP call).
        const runnable = (input: Record<string, unknown>) => call.rewritable && (call.toolName !== "Bash" || typeof input.command === "string");
        if (h?.updatedInput && !runnable(h.updatedInput)) return deny(CANT_REWRITE_NATIVE);
        if (h?.updatedInput || hookDecision === "ask") {
            // A rewrite is checked as the call it now is, as one for Cavvy's own models is; a hook that
            // asks gets the user now, since Codex may not ask (bypass never does). Either way a PermissionRequest
            // hook may answer, and may rewrite it again: what it approved is what runs.
            const input = h?.updatedInput ?? call.input;
            const a = await this.permission({ toolName: call.toolName, input, callId: id, hookDecision, hooksOnly: h?.updatedInput ? bypass : undefined, agentLabel, ...this.host.subAsk(from), ...this.ownMode() });
            if (!a.allow) {
                if (a.stop) this.host.modes.interrupt(from);
                return deny(a.message || "Denied.");
            }
            const run = a.updatedInput ?? h?.updatedInput;
            if (run && !runnable(run)) return deny(CANT_REWRITE_NATIVE);
            if (id) this.hookAnswers.set(id, "allow");
            return preToolUseAnswer({ updatedInput: run, context });
        }
        if (hookDecision && id) this.hookAnswers.set(id, "allow");
        return preToolUseAnswer({ context });
    }

    /**
     * In auto, Codex's own reviewer decides, and what it asks about it has decided needs the user: Cavvy adds nothing
     * of its own mode (BackendPermission.ownMode). Not for a read-only agent, whose policy is Cavvy's.
     */
    private ownMode(): Pick<BackendPermission, "ownMode"> {
        return (this.host.modes.turnMode ?? this.host.cliSession.mode()) === "auto" && !this.host.t.readOnly ? { ownMode: true } : {};
    }

    /**
     * A command or patch Codex asks about: PreToolUse hooks first. A deny
     * answers it; what they said otherwise goes with the ask. In bypass
     * mode Codex asks only so they see it, and the mode decides as before.
     */
    private async ask(req: BackendPermission): Promise<PermissionAnswer> {
        if (!this.hooked("PreToolUse")) return this.permission(req);
        // Codex ran them already, before the call: what they said of it goes with the ask.
        if (this.nativeHooks) {
            const said = req.callId ? this.hookAnswers.get(req.callId) : undefined;
            if (req.callId) this.hookAnswers.delete(req.callId);
            return this.permission(said ? { ...req, hookDecision: said } : req);
        }
        const h = await this.host.cliSession.hooks!("PreToolUse", { tool_name: req.toolName, tool_input: req.input, ...(req.callId ? { tool_use_id: req.callId } : {}) });
        // continue: false first, so a deny that also says it ends the turn.
        if (h?.stop) return { allow: false, message: `Stopped by PreToolUse hook: ${h.stop}`, stop: true };
        if (h?.blocked) return { allow: false, message: `Blocked by PreToolUse hook: ${h.blocked}`, stop: false };
        if (h?.decision === "deny") return { allow: false, message: `Denied by PreToolUse hook${h.reason ? `: ${h.reason}` : ""}`, stop: false };
        if (h?.updatedInput) return { allow: false, message: CANT_REWRITE, stop: false };
        const hookDecision = h?.decision === "allow" || h?.decision === "ask" ? h.decision : undefined;
        return this.permission({ ...req, hookDecision, hooksOnly: (this.host.modes.turnMode ?? this.host.cliSession.mode()) === "bypassPermissions" });
    }

    /** Cavvy's Monitor, browser, worktree and session tools run the hooks themselves, as Monitor, BashOutput, KillShell, BrowserAct, EnterWorktree or SendToSession: Codex's run would be a second one. */
    private hooksItself(toolName: string): boolean {
        const server = this.host.t?.orchestrator?.name;
        return (Boolean(server) && MONITOR_SERVER_TOOLS.some((t) => toolName === `mcp__${server}__${t}`)) || servedBrowserTool(server, toolName) || servedSimulatorTool(server, toolName) || servedComputerTool(server, toolName) || servedWorktreeTool(server, toolName) || servedSessionTool(server, toolName) || servedSuggestTool(server, toolName);
    }

    /** PostToolUse or PostToolUseFailure for a main-thread item that ran; what they say reaches Codex while it works. */
    private async postToolUse(id: string, open: OpenItem, content: string, isError: boolean, durationMs: number) {
        const event: HookEvent = isError ? "PostToolUseFailure" : "PostToolUse";
        if (!this.hooked(event) || this.host.aborted || this.hooksItself(open.name)) return;
        const base = { tool_name: open.name, tool_input: open.input, tool_use_id: id, duration_ms: durationMs, ...(open.mcp ? { mcp_server: open.mcp.server } : {}) };
        const h = await this.host.cliSession.hooks!(event, isError ? { ...base, error: content.slice(0, 20_000), is_interrupt: false } : { ...base, tool_response: { content: content.slice(0, 20_000), is_error: false } });
        const notes = [h?.blocked ? `${event} hook feedback on ${open.title}:\n${h.blocked}` : "", h?.additionalContext ? `Context from a ${event} hook (${open.name}):\n${h.additionalContext}` : ""].filter(Boolean);
        if (notes.length) this.host.steers.steer(`<system-reminder>\n${notes.join("\n\n")}\n</system-reminder>`);
        if (h?.stop) {
            this.host.sink.emit({ type: "notice", level: "warn", message: `Stopped by a hook: ${h.stop}` });
            this.host.modes.interrupt();
        }
    }

    /** Where a request comes from, when it isn't the main thread: one of Codex's sub-agents (or a thread not known as one). */
    origin(p: unknown): Origin | undefined {
        if (!p || typeof p !== "object" || !("threadId" in p)) return;
        const thread = typeof p?.threadId === "string" ? p.threadId : undefined;
        if (!thread || !this.host.threadId || thread === this.host.threadId) return undefined;
        return { thread, turnId: "turnId" in p && typeof p.turnId === "string" ? p.turnId : this.host.agents.subs.get(thread)?.turnId, sub: this.host.agents.subs.get(thread) };
    }

    invalidatePatch(id: string) {
        this.invalidPatches.add(id);
    }

    /** A prompt cannot be answered once its process is gone, even if the session is still open. */
    close() {
        this.lifetime.abort();
        this.clearQuestions();
        this.pendingApprovals.clear();
        this.hookAnswers.clear();
        this.refusals.clear();
        this.noesShown.clear();
        this.invalidPatches.clear();
        this.hookServer?.close();
    }

    private permission(req: BackendPermission) {
        const signal = req.signal ? AbortSignal.any([this.lifetime.signal, req.signal]) : this.lifetime.signal;
        return this.host.cliSession.permission({ ...req, signal });
    }

    async onRequest(method: string, raw: unknown): Promise<unknown> {
        const from = this.origin(raw);
        // The prompt says when it's one of Codex's sub-agents asking.
        const agentLabel = from ? (from.sub?.label ?? "Codex sub-agent") : undefined;
        switch (method) {
            case "item/commandExecution/requestApproval": {
                const p = commandApproval(raw);
                if (!p) return this.unreadable("command", { decision: "decline" });
                const { command, dir } = shownCommand(p, this.host.t.cwd);
                const net = p.networkApprovalContext?.host ? ` It needs network access to ${String(p.networkApprovalContext.host)}.` : "";
                // Codex 0.162 asks about every command in untrusted mode, `cat` included. One that wants the
                // network says something. One in another folder is checked as `cd <folder> && …`, where it runs,
                // and only inside the workspace: a search there (`rg --hidden .`) reads what the checker can't see.
                const asksAlways = !net && insideWorkspace(dir, this.host.t.cwd, this.host.t.additionalDirectories) && codexPolicy(this.host.modes.turnMode ?? this.host.cliSession.mode(), [], Boolean(this.host.t.readOnly)).approvalPolicy === "untrusted";
                const a = await this.ask({ toolName: "Bash", input: { command, description: p.reason }, reason: `${p.reason ?? ""}${net}`.trim() || undefined, asksAlways, agentLabel, ...this.host.subAsk(from), ...this.ownMode(), callId: p.itemId });
                return { decision: this.decision(a, p.itemId, from) };
            }
            case "item/fileChange/requestApproval": {
                const p = fileApproval(raw);
                if (!p || this.invalidPatches.has(p.itemId)) return this.unreadable("change", { decision: "decline" });
                return this.approveFiles(p, from, agentLabel);
            }
            case "item/permissions/requestApproval": {
                const p = permissionApproval(raw);
                if (!p) return this.unreadable("request for access", { permissions: {}, scope: "turn" });
                return this.approvePermissions(p, from, agentLabel);
            }
            case "item/tool/requestUserInput": {
                const qs = userInput(raw)?.questions;
                if (!qs) return this.unreadable("question", { answers: {} });
                if (!from?.sub) this.noteAsking();
                const answers = await this.host.cliSession.askQuestions(
                    qs.map(({ question, header, options }) => ({ question, header, options, attach: true })),
                    (all) => all.forEach((a) => this.showAnswer(a, from?.sub)),
                );
                return { answers: Object.fromEntries(qs.map((q, i) => [q.id, { answers: answers?.[i] ?? [] }])) };
            }
            case "mcpServer/elicitation/request": {
                const p = elicitationRequest(raw);
                return p ? this.elicitation(p, from, agentLabel) : this.unreadable("MCP request", { action: "decline", content: null, _meta: null });
            }
            default:
                throw new Error(`${method} isn't supported by this host`);
        }
    }

    /** Refused, as it can't be checked against the rules or shown: said, so it doesn't look like the user's no. */
    private unreadable<T>(what: string, refusal: T): T {
        this.host.sink.emit({ type: "notice", level: "warn", message: `Refused a ${what} from Codex that ${APP_TITLE} couldn't read.` });
        return refusal;
    }

    private async approveFiles(p: NonNullable<ReturnType<typeof fileApproval>>, from?: Origin, agentLabel?: string) {
        const open = this.host.stream.items.get(p.itemId);
        if (open && (open.sub !== from?.sub || (from && !from.sub) || !open.changes)) return this.unreadable("change", { decision: "decline" });
        // A sub-agent's change Codex asks about before saying whose thread it is: the change as it was announced.
        const changes = open?.changes ?? this.host.agents.unclaimedChanges(p.threadId, p.itemId);
        if (!changes.length && typeof p.grantRoot === "string") {
            const a = await this.permission({ toolName: "Edit", input: { file_path: join(p.grantRoot, "*") }, title: `Write access to ${p.grantRoot}`, reason: p.reason ?? undefined, agentLabel, ...this.host.subAsk(from), ...this.ownMode() });
            return { decision: this.decision(a, p.itemId, from) };
        }
        if (!changes.length) {
            // Nothing to check against the rules (or to show): refused, not approved blind.
            const a: PermissionAnswer = { allow: false, message: `${APP_TITLE} doesn't know which files this change writes, so it can't check it against your rules.`, stop: false };
            this.host.sink.emit({ type: "notice", level: "warn", message: `Refused a change Codex asked about: ${a.message}` });
            return { decision: this.decision(a, p.itemId, from) };
        }
        const first = changes[0];
        const name = changes.length && changes.every((c) => c.kind === "add") ? "Write" : "Edit";
        // Each file it writes, a rename's destination included, is checked against the rules.
        const others = writtenPaths(changes).slice(1);
        const a = await this.ask({
            toolName: name,
            input: { file_path: first?.path ?? "" },
            callId: p.itemId,
            title: open?.title,
            reason: [p.reason ?? "", others.length ? `This change also writes ${others.join(", ")}.` : ""].filter(Boolean).join(" ") || undefined,
            preview: first ? changePreview(first, this.host.t.cwd) : undefined,
            otherPaths: others,
            agentLabel,
            ...this.host.subAsk(from), ...this.ownMode(),
        });
        return { decision: this.decision(a, p.itemId, from) };
    }

    private async approvePermissions(p: NonNullable<ReturnType<typeof permissionApproval>>, from?: Origin, agentLabel?: string) {
        const want = requestedPaths(p.permissions, [this.host.t.cwd, ...this.host.t.additionalDirectories]);
        if (want.unknown.length) {
            // Access it can't map to folders can't be checked against the rules: refused, without asking.
            this.host.sink.emit({ type: "notice", level: "warn", message: `Refused Codex's request for access to ${want.unknown.join(", ")}: ${APP_TITLE} can't tell which folders that covers, so it can't check it against your rules.` });
            return { permissions: {}, scope: "turn" };
        }
        const asks = [...want.write.map((x) => `write ${x}`), ...want.read.map((x) => `read ${x}`), ...(want.network ? ["network access"] : [])];
        const a = await this.permission({
            toolName: "Codex permissions",
            input: { permissions: p.permissions ?? {} },
            title: "Codex asks for more permissions",
            reason: [p.reason ?? "", `It wants: ${asks.join(", ")}.`].filter(Boolean).join(" "),
            widens: { read: want.read, write: want.write },
            agentLabel,
            ...this.host.subAsk(from), ...this.ownMode(),
        });
        // Codex grants exactly what it asked for, so a hook's rewrite of the request can't be granted; nothing is.
        if (this.lifetime.signal.aborted) return { permissions: {}, scope: "turn" };
        if (a.allow && a.updatedInput) {
            this.host.sink.emit({ type: "notice", level: "warn", message: `Refused Codex's request for ${asks.join(", ")}: a hook rewrote the request, and Codex can only be granted what it asked for, so nothing was granted.` });
            return { permissions: {}, scope: "turn" };
        }
        // Granting nothing lets the turn go on without them; what the user said goes in with it.
        if (!a.allow && a.fromUser) this.host.steers.steer(a.message, true, from, true);
        if (!a.allow && a.stop) this.host.modes.interrupt(from);
        return a.allow ? { permissions: p.permissions ?? {}, scope: "turn" } : { permissions: {}, scope: "turn" };
    }

    /**
     * An MCP elicitation Codex passes on. Codex asks this way itself before
     * an MCP tool call that needs approval (_meta.codex_approval_kind
     * "mcp_tool_call", seen with 0.163): Cavvy's rules for that tool,
     * then the user, answer it, as with a command. An MCP server's own form
     * or link goes to the question dialog. With nobody to ask (a
     * non-interactive run), or a form the dialog can't show, it's declined.
     */
    private async elicitation(p: NonNullable<ReturnType<typeof elicitationRequest>>, from: Origin | undefined, agentLabel: string | undefined): Promise<unknown> {
        const reply = (action: "accept" | "decline", content: unknown = null) => ({ action, content, _meta: null });
        const server = p.serverName;
        const message = p.message.trim();
        const meta = p._meta;
        if (typeof meta.codex_approval_kind === "string") {
            const call = meta.codex_approval_kind === "mcp_tool_call" ? this.mcpCall(server, meta.tool_params, message, from) : undefined;
            const a = await this.permission(
                call
                    ? { toolName: call.name, input: call.input, title: call.title, reason: message || undefined, agentLabel, ...this.host.subAsk(from), ...this.ownMode() }
                    : { toolName: "Codex approval", input: { server, kind: meta.codex_approval_kind, message }, title: message || `Codex asks for approval (${String(meta.codex_approval_kind)})`, agentLabel, ...this.host.subAsk(from), ...this.ownMode() },
            );
            const d = this.decision(a, call?.id, from);
            const asked = call?.id ? this.host.stream.items.get(call.id) : undefined;
            if (asked) asked.asking = false;
            if (d === "accept") return reply("accept", {});
            // Codex goes on after a no to an MCP call (even "cancel"): the turn is stopped here, as the user asked.
            if (d === "cancel") this.host.modes.interrupt(from);
            return reply("decline");
        }
        const intro = `${server ? `The ${server} MCP server` : "An MCP server"} asks${message ? `: ${message}` : "."}`;
        if (p.mode === "url") {
            const url = typeof p.url === "string" ? p.url : "";
            const answers = await this.host.cliSession.askQuestions([{ question: `${intro}\n\nOpen this link to continue: ${url}`, options: [{ label: "Done", description: "I opened the link and finished there" }, { label: "Decline" }] }]);
            return answers?.[0]?.[0] === "Done" ? reply("accept") : reply("decline");
        }
        const r = await askForm(intro, p.requestedSchema, (qs) => this.host.cliSession.askQuestions(qs), (message) => this.host.sink.emit({ type: "notice", level: "warn", message }), server);
        return r.action === "accept" ? reply("accept", r.content ?? {}) : reply("decline");
    }

    /**
     * The MCP tool call Codex asks about, whose rules then apply. Codex's
     * question names the tool ('… to run tool "write_thing"?', 0.163) but
     * not the call, so it's the open call of that server and thread whose
     * tool it names (with the same arguments, else the first not asked
     * about yet). One it doesn't name for sure is checked as the whole
     * server (`mcp__server`): no rule for one of its tools approves it.
     */
    private mcpCall(server: string, params: unknown, message: string, from: Origin | undefined): { id?: string; name: string; input: Record<string, unknown>; title?: string } {
        const input = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
        const open = [...this.host.stream.items].filter(([, it]) => it.mcp?.server === server && !it.asking && it.sub === from?.sub && !(from && !from.sub));
        const named = open.filter(([, it]) => message.includes(`run tool "${it.mcp!.tool}"`));
        const pick = named.find(([, it]) => JSON.stringify(it.input) === JSON.stringify(input)) ?? named[0];
        if (pick) {
            pick[1].asking = true;
            return { id: pick[0], name: pick[1].name, input: pick[1].input, title: pick[1].title };
        }
        const tool = message.match(/run tool "([A-Za-z0-9_.-]+)"\?/)?.[1];
        if (tool) return { name: `mcp__${server}__${tool}`, input, title: `${server} - ${tool} (MCP)` };
        return { name: `mcp__${server}`, input, title: `${server} (MCP)` };
    }

    /**
     * Codex's decision for Cavvy's answer. Refused by the user with
     * nothing to add: cancel (the turn stops, as with Cavvy's own
     * tools). Refused by a rule, a read-only agent or a non-interactive run,
     * or with the user saying what to do instead: decline, so the turn goes
     * on (with their words). In untrusted mode a command's availableDecisions
     * leaves decline out, but Codex takes it anyway: the list is for its own
     * UI, and it doesn't check the answer against it. Codex tells the model
     * only "rejected by user", so Cavvy's reason goes into the turn too:
     * without it the model gives up, or tries the next way of doing the same.
     * A sub-agent's turn gets what's said about its own requests.
     */
    decision(a: PermissionAnswer, itemId: unknown, from: Origin | undefined): string {
        // Codex runs what it asked about: a hook's replacement can't be run, and the original wasn't approved.
        if (a.allow && a.updatedInput) a = { allow: false, message: CANT_REWRITE, stop: false };
        if (this.lifetime.signal.aborted) return "decline";
        if (a.allow) return "accept";
        if (typeof itemId === "string" && itemId) this.refusals.set(itemId, a.message);
        if (a.stop) return "cancel";
        if (a.fromUser) this.host.steers.steer(a.message, true, from, true);
        else this.host.steers.steer(`<system-reminder>\n${APP_TITLE} refused that: ${a.message}\n</system-reminder>`, false, from);
        return "decline";
    }

    itemOpened(id: string, sub?: SubAgent) {
        const approval = this.pendingApprovals.get(id);
        if (approval) this.emitApproval(id, approval, sub);
        this.pendingApprovals.delete(id);
    }

    ran(id: string, open: OpenItem, content: string, isError: boolean, durationMs: number) {
        const run = this.postToolUse(id, open, content, isError, durationMs).finally(() => this.hookRuns.delete(run));
        this.hookRuns.add(run);
    }
}
