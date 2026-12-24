// Codex as an agent backend: the user's own installed `codex`, signed in by
// the user with `codex login` (a ChatGPT plan, or an API key they set up there).
//
// Each turn starts `codex app-server`, the JSON-RPC interface OpenAI ships for
// driving Codex from editors and other programs, starts or resumes a thread
// and runs one turn. Codex runs it with its own tools and sandbox; Cavvy
// maps its permission mode to Codex's approval policy and sandbox, shows the
// items as they stream, and answers Codex's approval requests through the
// Cavvy's own permission rules and prompt (in auto mode, Codex's own
// reviewer answers them instead). Cavvy never reads Codex's
// credentials (~/.codex/auth.json) and never signs in on its behalf.

import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";
import type { AssistantMessage, ChatRequest, ImagePart, ModelInfo, Usage } from "../providers/types";
import { ONE_OFF_TIMEOUT_MS, oneOffAnswer, oneOffPrompt, oneOffRefusal } from "./one-off";
import { ProviderError } from "../providers/types";
import type { ProviderDef } from "../providers/registry";
import type { AnsweredQuestion, PlanLimits } from "../server/protocol";
import { effortFor } from "../config/settings";
import { turnDuration } from "../server/duration";
import { cliNotice } from "./notice-data";
import { codexReachedType, creditsNote, limitAccountLabel, limitNotice, limitStopOf, limitStopReport, mergeLimits, parseCodexRateLimits, resetSentence } from "./limits";
import { MODE_INFO, STRICTNESS, type PermissionMode } from "../permissions/modes";
import { analyzeCommand } from "../permissions/bash-safety";
import { APP_NAME, APP_TITLE, APP_VERSION } from "../config/paths";
import { redact } from "../util/redact";
import { gitRoot } from "../util/git";
import { canonical, expandPath, isInside } from "../util/files";
import { CODEX_CLI, JsonLinesProcess, cliMessage, cliStatusString, commandTitle, extraArgs, requireCli, stopTiming } from "./cli";
import { codexMcpOverrides } from "./codex-mcp";
import { CODEX_HOOK_EVENTS, CODEX_HOOK_SERVER, type CodexHookEvent, codexHookArgs, codexHookFailed, codexHookTaken, codexHookTool, nativeCall, preToolUseAnswer, subagentAnswer } from "./codex-hooks";
import { registerTools, type Registration, type ServerTool } from "../mcp/server";
import { MONITOR_SERVER_TOOLS } from "../tools/monitor";
import { servedBrowserTool } from "../tools/browser-tools";
import { servedSimulatorTool } from "../tools/simulator-tools";
import { servedComputerTool } from "../tools/computer-tools";
import { servedSessionTool } from "../tools/session-tools";
import { servedSuggestTool } from "../tools/suggest-tools";
import { servedWorktreeTool } from "../tools/worktree-tools";
import { answeredDisplay, answeredQuestion } from "../tools/meta-tools";
import { quoteMentions } from "../agent/skills";
import { codexInput, codexSkills, pastedPrompt, skillFolder, type CodexSkill } from "./native-skills";
import { accountEnv, defaultAccount } from "../providers/accounts";
import { cliEnv } from "../providers/agent-env";
import { signInAdvice } from "./account-login";
import { askForm } from "../mcp/elicitation";
import { backendModel, type AgentBackendClient, type BackgroundStop, type SessionHost, type TurnSink, type BackendPermission, type BackendQuestion, type BackendResult, type BackendTurn, type OrchestratorServer, type PermissionAnswer, type SteerMessage } from "./types";
import type { HookEvent } from "../agent/hooks";
import type { AgentEvent, TurnEndReason } from "../agent/agent";
import { parseGoalCommand, type GoalCommand, type NativeGoal } from "../agent/goal";
import type { CodexLive } from "./codex-live";
import { liveDebug } from "./live/debug";
import { ControlTimeout, PendingRequests } from "./live/requests";
import { EXIT_DRAIN_MS } from "./live/session";

/**
 * Codex answered a request with an error: it got the request and declined it (a turn/start it refused started no
 * turn). Not a request that failed because Codex went away before answering: what it did with that isn't known.
 */
export class CodexAnswerError extends ProviderError {
    readonly unreadableThread?: string;

    constructor(message: string, readonly code?: number) {
        // Codex 0.177.4 repeats the rollout path before the cause, often past cliMessage's
        // cutoff. A lock or permission error can have the same prefix. Keep only the id.
        const corrupt = code === -32603 && message.startsWith("failed to read thread: thread-store internal error: failed to read session metadata ")
            && / (?:is empty|does not start with session metadata|stream did not contain valid UTF-8)$/.test(message);
        const id = corrupt ? /[\\/]rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([\w-]+)\.jsonl: /.exec(message)?.[1] : undefined;
        super(id ? "Codex couldn't read the saved conversation." : `Codex: ${cliMessage(message)}`);
        this.unreadableThread = id;
    }
}

/** Its input closed before the request could be written. No turn started from that request. */
export class CodexNotSent extends ProviderError {}

/** A JSON-RPC peer over a JsonLinesProcess: our requests, its notifications and requests. */
export class Rpc {
    private seq = 0;
    private pending = new PendingRequests();
    private starts = new Map<string, { id: number; threadId: string }>();
    private closedWith?: Error;
    readonly done: Promise<void>;

    constructor(
        readonly proc: JsonLinesProcess,
        private onNotification: (method: string, params: any) => void,
        private onRequest: (method: string, params: any) => Promise<unknown>,
        /** Sees every message both ways (CAVVY_DEBUG). */
        private tap?: (dir: "in" | "out", m: any) => void,
    ) {
        this.done = this.pump();
    }

    private async pump() {
        try {
            for await (const m of this.proc.messages({ quietAfterExitMs: EXIT_DRAIN_MS })) {
                this.tap?.("in", m);
                if (typeof m.method === "string" && m.id !== undefined) {
                    const id = m.id;
                    this.onRequest(m.method, m.params ?? {}).then(
                        (result) => this.send({ id, result }),
                        (e) => this.send({ id, error: { code: -32603, message: redact((e as Error).message ?? String(e)) } }),
                    );
                } else if (typeof m.method === "string") {
                    const p = m.params ?? {};
                    // A turn/started could be the goal's. Only our exact client id on this thread's user
                    // item identifies our turn if its acknowledgement is late or never arrives.
                    if (this.starts.size && (m.method === "item/started" || m.method === "item/completed") && p.item?.type === "userMessage") {
                        const start = this.starts.get(p.item.clientId);
                        if (start && start.threadId === p.threadId && typeof p.turnId === "string" && p.turnId) this.pending.take(start.id)?.resolve({ turn: { id: p.turnId } });
                    }
                    this.onNotification(m.method, p);
                } else if (m.id !== undefined) {
                    const p = this.pending.take(m.id);
                    if (!p) continue;
                    if (m.error) p.reject(new CodexAnswerError(String(m.error.message ?? "request failed"), m.error.code));
                    else p.resolve(m.result);
                }
            }
        } finally {
            const code = await Promise.race([this.proc.exited, Bun.sleep(500).then(() => undefined)]);
            const why = cliMessage(this.proc.stderr());
            this.closedWith = new ProviderError(`Codex stopped${why ? `: ${why}` : code !== undefined ? ` (exit ${code})` : ""}`);
            this.pending.close(this.closedWith);
        }
    }

    request<T = any>(method: string, params: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
        if (signal?.aborted) return Promise.reject(new CodexNotSent(`Stopped before ${method} could be sent.`));
        if (this.closedWith || this.proc.hasExited) return Promise.reject(new CodexNotSent(this.closedWith?.message ?? `Codex stopped before ${method} could be sent.`));
        const id = ++this.seq;
        // No deadline where the answer (or the turn's own events) says which turn started: Esc needs it to stop that
        // turn, however late it comes.
        const starts = method === "turn/start" || method === "thread/compact/start";
        const result = this.pending.wait(id, `Codex ${method}`, starts ? 0 : timeoutMs, signal);
        if (method === "turn/start") {
            const { clientUserMessageId: client, threadId } = params as { clientUserMessageId?: string; threadId?: string };
            if (client && threadId) {
                this.starts.set(client, { id, threadId });
                const forget = () => this.starts.delete(client);
                void result.then(forget, forget);
            }
        }
        this.send({ id, method, params }, { id, method });
        return result;
    }

    notify(method: string, params?: unknown) {
        this.send(params === undefined ? { method } : { method, params });
    }

    /** Gone (its output ended): requests fail at once. */
    get closed(): boolean {
        return this.closedWith !== undefined;
    }

    private send(m: unknown, request?: { id: number; method: string }) {
        this.tap?.("out", m);
        void this.proc.send(m).then((ok) => {
            if (ok || this.proc.hasExited || this.closedWith) return;
            // A closed input with stdout still open can't answer this request or receive an approval response.
            // Earlier requests may have reached it. Only the failed write is known not to have gone.
            if (request) this.pending.take(request.id)?.reject(new CodexNotSent(`Codex closed its input before ${request.method} could be sent.`));
            if (this.proc.inputEnded) return; // Cavvy requested a graceful shutdown. Let it finish.
            this.closedWith = new ProviderError("Codex closed its input.");
            this.pending.close(this.closedWith);
            void this.proc.kill();
        });
    }
}

/**
 * In a folder the user hasn't trusted, Codex must not load the project's own
 * config (.codex/), even if Codex itself was told to trust the project. Codex
 * looks trust up by the git root (and, to be safe, any folder above), so all
 * of them are marked untrusted for this run.
 */
export function untrustedArgs(cwd: string): string[] {
    const dirs = new Set<string>();
    for (let d = resolve(cwd); ; d = dirname(d)) {
        dirs.add(d);
        if (dirname(d) === d) break;
    }
    const root = gitRoot(cwd);
    if (root) dirs.add(resolve(root));
    return ["-c", `projects={${[...dirs].map((d) => `${JSON.stringify(d)}={trust_level="untrusted"}`).join(",")}}`];
}

/** Start app-server (no handshake yet). */
function spawnRpc(providerId: string, cwd: string, onNotification: (method: string, params: any) => void, onRequest: (method: string, params: any) => Promise<unknown>, opts: { trusted?: boolean; accountId?: string; hooks?: CodexHookEvent[] } = {}): Rpc {
    const bin = requireCli(providerId, CODEX_CLI);
    const args = ["app-server", ...extraArgs(providerId), ...(opts.trusted === false ? untrustedArgs(cwd) : []), ...(opts.hooks?.length ? codexHookArgs(opts.hooks) : [])];
    return new Rpc(new JsonLinesProcess(bin, args, { cwd, env: cliEnv(providerId, opts.accountId, cwd) }), onNotification, onRequest);
}

/** `experimental`: turn/start's collaborationMode (Codex's plan mode) needs it. */
async function handshake(rpc: Rpc, experimental = false) {
    await rpc.request("initialize", { clientInfo: { name: CODEX_CLIENT_NAME, title: APP_TITLE, version: APP_VERSION }, capabilities: experimental ? { experimentalApi: true } : null });
    rpc.notify("initialized");
}

/** Start app-server and do the handshake; the signal (or the timeout) stops it at any point. */
async function connect(providerId: string, cwd: string, signal?: AbortSignal, accountId?: string): Promise<Rpc> {
    const rpc = spawnRpc(providerId, cwd, () => {}, async () => {
        throw new Error("not supported");
    }, { accountId });
    const kill = () => void rpc.proc.kill();
    signal?.addEventListener("abort", kill, { once: true });
    try {
        await withTimeout(handshake(rpc), 30_000, "Codex didn't start (no answer to initialize)");
    } catch (e) {
        void rpc.proc.kill();
        throw e;
    } finally {
        signal?.removeEventListener("abort", kill);
    }
    return rpc;
}

export interface CodexAccount {
    /** chatgpt (a ChatGPT plan), apiKey, amazonBedrock; undefined when signed out. */
    type?: string;
    email?: string;
    planType?: string;
    /** Codex needs a sign-in for its configured model provider. */
    requiresAuth: boolean;
}

export function parseAccount(r: any): CodexAccount {
    const a = r?.account;
    return { type: cliStatusString(a?.type), email: cliStatusString(a?.email), planType: cliStatusString(a?.planType), requiresAuth: r?.requiresOpenaiAuth === true };
}

/**
 * The turn needs just the billing method and whether a sign-in is required. On 0.177.4, in four fresh app-servers
 * getAuthStatus took 2–3 ms and account/read 1.2–1.5 s. Check every turn, including after a change of sign-in.
 * Older or unfamiliar replies go through account/read, as do the settings and plan displays that need the details.
 */
export async function turnAccount(rpc: Rpc, signal?: AbortSignal): Promise<CodexAccount> {
    try {
        const status = await withTimeout(rpc.request("getAuthStatus", { includeToken: false, refreshToken: false }, signal), 20_000, "Codex didn't answer getAuthStatus");
        const type = status?.authMethod;
        if (typeof status?.requiresOpenaiAuth === "boolean" && (type === "chatgpt" || type === "apiKey" || type === null)) {
            return { type: type ?? undefined, requiresAuth: status.requiresOpenaiAuth };
        }
    } catch (e) {
        if (!(e instanceof CodexAnswerError) || (e.code !== -32601 && !/unknown method|method not found/i.test(e.message))) throw e;
    }
    return parseAccount(await withTimeout(rpc.request("account/read", {}, signal), 20_000, "Codex didn't answer account/read"));
}

export function describeCodexAuth(a: CodexAccount): string {
    if (a.type === "chatgpt") return `signed in with ChatGPT${a.planType ? ` (${a.planType} plan)` : ""}`;
    if (a.type === "apiKey") return "signed in with an API key (usage is billed to that key, not a plan)";
    if (a.type) return `signed in (${a.type})`;
    return a.requiresAuth ? "not signed in" : "using a model provider that needs no sign-in";
}

/** How Codex is signed in (account/read), from Codex itself. */
export async function codexAccount(providerId = "codex", signal?: AbortSignal, accountId?: string): Promise<CodexAccount> {
    const rpc = await connect(providerId, homedir(), signal, accountId);
    const kill = () => void rpc.proc.kill();
    signal?.addEventListener("abort", kill, { once: true });
    try {
        return parseAccount(await withTimeout(rpc.request("account/read", {}), 20_000, "Codex didn't answer account/read"));
    } finally {
        signal?.removeEventListener("abort", kill);
        void rpc.proc.kill();
    }
}

/** The live app-servers (codex-live.ts), by connection: status reads go to one of the account's when there is one. */
export const liveCodexRpcs = new Map<object, { accountId: string; rpc: Rpc }>();

/**
 * How Codex is signed in and, on a ChatGPT plan, where its limits stand
 * (account/read, then account/rateLimits/read), without a turn: asked of the
 * account's live app-server when a session has one (limits come with turns only,
 * so between them they're read), else of one started for it and stopped once
 * it has answered. An API key has no plan limits.
 */
export async function codexPlan(providerId = "codex", signal?: AbortSignal, accountId = "default"): Promise<{ account: CodexAccount; limits?: PlanLimits }> {
    const live = [...liveCodexRpcs.values()].find((l) => l.accountId === accountId && !l.rpc.closed)?.rpc;
    if (live) {
        try {
            return await planOf(live, accountId);
        } catch {
            // Gone meanwhile: ask one of its own.
        }
    }
    const rpc = await connect(providerId, homedir(), signal, accountId);
    const kill = () => void rpc.proc.kill();
    signal?.addEventListener("abort", kill, { once: true });
    try {
        return await planOf(rpc, accountId);
    } finally {
        signal?.removeEventListener("abort", kill);
        void rpc.proc.kill();
    }
}

async function planOf(rpc: Rpc, accountId: string): Promise<{ account: CodexAccount; limits?: PlanLimits }> {
    const account = parseAccount(await withTimeout(rpc.request("account/read", {}), 20_000, "Codex didn't answer account/read"));
    if (account.type !== "chatgpt") return { account };
    const at = Date.now();
    // An older CLI may have no read; its limits then come with its turns.
    const report = await withTimeout(rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }), 10_000, "Codex did not report plan limits").catch(() => undefined);
    return { account, limits: parseCodexRateLimits(report, { at, accountId })?.limits };
}

export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new ProviderError(message)), ms)))]).finally(() => clearTimeout(timer));
}

interface Policy {
    approvalPolicy: "untrusted" | "on-request" | "never";
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    sandboxPolicy: Record<string, unknown>;
    /** Who answers its approval requests: Cavvy (its rules, then the user), or Codex's own reviewer. It stays with the thread, so every mode says. */
    approvalsReviewer: "user" | "auto_review";
}

/** Cavvy's permission mode as Codex's approval policy and sandbox. */
export function codexPolicy(mode: PermissionMode, additionalDirectories: string[], readOnly = false, preToolUse = false): Policy {
    // A read-only agent in auto: the read-only sandbox with network access, and it never asks. Nothing it runs can
    // change files, as the sandbox holds every program it starts (a pager's shell, a Git config's helper), and nothing
    // runs outside it, so there's nothing to approve; gh and the like reach the network from inside. With PreToolUse
    // hooks Codex can't run itself (an older Codex), they'd see nothing then: no network, and what's more asks Cavvy.
    if (mode === "auto" && readOnly)
        return preToolUse
            ? { approvalPolicy: "on-request", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalsReviewer: "user" }
            : { approvalPolicy: "never", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: true }, approvalsReviewer: "user" };
    const workspaceWrite = { type: "workspaceWrite", writableRoots: additionalDirectories, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    switch (mode) {
        case "acceptEdits":
            // Edits inside the workspace; commands other than known read-only ones still ask (Cavvy approves the edits).
            return { approvalPolicy: "untrusted", sandbox: "workspace-write", sandboxPolicy: workspaceWrite, approvalsReviewer: "user" };
        case "auto":
            // Edits and commands inside the workspace run in Codex's sandbox; going beyond it, Codex's own reviewer decides.
            return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: workspaceWrite, approvalsReviewer: "auto_review" };
        case "bypassPermissions":
            // With PreToolUse hooks Codex can't run itself (an older Codex), it asks about every command so they can see it (and the mode approves what it allows).
            if (preToolUse) return { approvalPolicy: "untrusted", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" };
            return { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" };
        default:
            // Manual and plan: commands other than known read-only ones, and every edit, ask.
            return { approvalPolicy: "untrusted", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalsReviewer: "user" };
    }
}

/** Modes with the same Codex policy (plan adds instructions on top). */
function codexPolicyKey(m: PermissionMode, readOnly: boolean): string {
    const p = codexPolicy(m, [], readOnly);
    return `${p.approvalPolicy}|${p.sandbox}|${p.approvalsReviewer}`;
}

/** A one-off's thread: only the question, so no shell, web search, sub-agents, goals, apps or memories (and no MCP servers, turned off by name). */
const ONE_OFF_CONFIG = { web_search: "disabled", "features.multi_agent": false, "features.goals": false, "features.apps": false, "features.memories": false, "features.shell_tool": false, "features.unified_exec": false };

/** Our name to Codex: it records it as the originator of the threads we start. */
export const CODEX_CLIENT_NAME = `${APP_NAME}_cli`;

/** Plan mode where Codex's own isn't used (CodexTurn.planning). */
export const PLAN_NOTE =
    "<system-reminder>\nPlan mode is active: the user wants a plan before anything changes. Research with read-only commands, don't modify files, and reply with your plan. Changes will be refused until the user approves it.\n</system-reminder>";

// Codex tells its model the sandbox "only permits reading files", and it can take that as
// the end of it. An approved change or command runs outside the sandbox (seen with 0.162).
const MANUAL_NOTE =
    "<system-reminder>\nThe sandbox is read-only, but you can still change files and run other commands: each one goes to the user for approval first and runs once they approve. Make the changes the task needs; don't stop because the sandbox is read-only.\n</system-reminder>";

// Said once for the thread, whatever the mode: the mode (and with it the sandbox) can change while the thread lives.
export const LISTENER_NOTE =
    "In every permission mode but bypass, the sandbox has no network access, and that blocks local listeners too, including loopback servers that tests start. If a command needs one, ask to run that command outside the sandbox through the approval flow.";
// The same for a read-only agent, whose sandbox in auto mode has the network and nothing outside it.
export const READ_ONLY_LISTENER_NOTE =
    "Nothing you run can change files. In auto mode the sandbox has network access, and nothing runs outside it, so don't ask to. In the other modes it has no network access, which blocks local listeners too; if a read-only command needs one, ask to run it outside the sandbox through the approval flow.";

/** What a turn starts with for the mode: plan mode's rules, or (manual mode, an agent that may change things) that changes are asked about. */
export function modeNote(mode: PermissionMode, readOnly: boolean): string | undefined {
    if (mode === "plan") return PLAN_NOTE;
    if (mode === "default" && !readOnly) return MANUAL_NOTE;
    return undefined;
}

/** What Codex's own app sends once the user approves a plan. */
const IMPLEMENT_PLAN = "Implement the plan.";
/** Its question tools among the turn's actions, as Claude Code's is: a turn that only asks, and says nothing after the answer, still has a reply. */
const ASKED = "AskUserQuestion";

/** A hook rewrote a call Codex asked about: Codex can only run what it asked, so the call is refused. */
const CANT_REWRITE = "A hook rewrote this call, and Codex can only run the call as it asked, so neither the rewrite nor the original ran.";
/** A PreToolUse rewrite Codex can't take: a patch (Cavvy sees it as an edit), a sub-agent, or a command without one. */
const CANT_REWRITE_NATIVE = "A PreToolUse hook rewrote this call into something Codex can't run in its place, so neither the rewrite nor the original ran.";

/** Codex's fast service tiers: "priority" in its catalog (0.163), "fast" in older ones. */
export const FAST_TIERS = new Set(["fast", "priority"]);

/** Prefer the current catalog; the legacy field is only used by older CLIs. */
export function codexFastTier(m: { serviceTiers?: { id: string }[]; additionalSpeedTiers?: string[] }): string | undefined {
    const tiers = Array.isArray(m.serviceTiers) ? m.serviceTiers.map((t) => t.id) : m.additionalSpeedTiers ?? [];
    return tiers.find((t) => FAST_TIERS.has(t));
}

export type LimitOrdering = { revision: number; reads: number; acceptedRead: number };

export class CodexBackend implements AgentBackendClient {
    readonly agentBackend = true as const;
    /** Order snapshots across sessions of each account, including reads answered in reverse order. */
    private limitUpdates = new Map<string, LimitOrdering>();

    limitOrdering(accountId = "default"): LimitOrdering {
        let state = this.limitUpdates.get(accountId);
        if (!state) this.limitUpdates.set(accountId, state = { revision: 0, reads: 0, acceptedRead: 0 });
        return state;
    }

    constructor(readonly def: ProviderDef) {}

    /**
     * A one-off request (a prompt hook, MCP sampling, a title): Codex answers
     * it with its own model and sign-in, in an ephemeral thread whose
     * instructions are the request's system prompt, read-only and never
     * asking. Anything it asks for is refused. Codex takes no token limit
     * for a turn, so maxTokens is left to the model.
     */
    async stream(req: ChatRequest): Promise<AssistantMessage> {
        const refused = oneOffRefusal(this.def.name, req);
        if (refused) throw refused;
        let threadId: string | undefined;
        let turnId: string | undefined;
        const said: string[] = [];
        let finish: (e?: Error) => void = () => {};
        const done = new Promise<void>((resolve, reject) => (finish = (e) => (e ? reject(e) : resolve())));
        done.catch(() => {}); // awaited below; a failure before then isn't unhandled
        const rpc = spawnRpc(
            this.def.id,
            homedir(),
            (method, p) => {
                if (!threadId || p?.threadId !== threadId) return;
                if (method === "item/completed" && p.item?.type === "agentMessage" && typeof p.item.text === "string") {
                    // The final answer if it says which it is; otherwise the last message.
                    if (p.item.phase === "final_answer") said.splice(0, said.length, p.item.text);
                    else if (!said.length || p.item.phase !== "commentary") said.push(p.item.text);
                }
                if (method === "turn/completed" && (!turnId || p.turn?.id === turnId)) {
                    const status = p.turn?.status;
                    finish(status === "completed" ? undefined : new ProviderError(`${this.def.name}: ${cliMessage(String(p.turn?.error?.message ?? `the request ended ${status ?? "early"}`))}`));
                }
            },
            async (method) => (method.endsWith("requestApproval") ? { decision: "decline" } : Promise.reject(new Error("not supported"))),
            { accountId: req.account },
        );
        const kill = () => {
            finish(new ProviderError("Interrupted"));
            void rpc.proc.kill();
        };
        req.signal?.addEventListener("abort", kill, { once: true });
        const timer = setTimeout(() => (finish(new ProviderError(`${this.def.name} didn't answer in time`)), void rpc.proc.kill()), ONE_OFF_TIMEOUT_MS);
        void rpc.done.then(() => finish(new ProviderError(`${this.def.name} exited without answering${cliMessage(rpc.proc.stderr()) ? `: ${cliMessage(rpc.proc.stderr())}` : ""}`)));
        try {
            await withTimeout(handshake(rpc), 30_000, "Codex didn't start (no answer to initialize)");
            const model = req.model.id === "default" ? undefined : req.model.id;
            // No MCP servers either: every one Codex is configured with is turned off for this thread (as a read-only turn's are).
            // Without a list it can be trusted for, it doesn't run: a server could run tools in what offers none.
            const mcp = await rpc
                .request("config/read", { cwd: homedir(), includeLayers: true })
                .then((c) => codexMcpOverrides(c, true).config)
                .catch(() => {
                    throw new ProviderError(`${this.def.name} didn't list its MCP servers, so they couldn't be turned off for this request`);
                });
            const r: any = await rpc.request("thread/start", { cwd: homedir(), model, ephemeral: true, approvalPolicy: "never", sandbox: "read-only", baseInstructions: req.system, config: { ...ONE_OFF_CONFIG, ...mcp } });
            threadId = r?.thread?.id;
            if (!threadId) throw new ProviderError("Codex didn't start a thread");
            const t: any = await rpc.request("turn/start", { threadId, input: [{ type: "text", text: oneOffPrompt(req), text_elements: [] }], clientUserMessageId: clientMessageId("turn") });
            turnId = typeof t?.turn?.id === "string" ? t.turn.id : undefined;
            await done;
            return oneOffAnswer(this.def.id, typeof r?.model === "string" ? r.model : req.model.id, said.join("\n\n"));
        } finally {
            clearTimeout(timer);
            req.signal?.removeEventListener("abort", kill);
            void rpc.proc.kill();
        }
    }

    /** Codex's model catalog (model/list), the default model first. */
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
        const rpc = await connect(this.def.id, homedir(), signal, defaultAccount(this.def.id));
        const kill = () => void rpc.proc.kill();
        signal?.addEventListener("abort", kill, { once: true });
        try {
            const all: any[] = [];
            let cursor: string | null = null;
            for (let page = 0; page < 20; page++) {
                const r: any = await withTimeout(rpc.request("model/list", cursor ? { cursor } : {}), 30_000, "Codex didn't answer model/list");
                all.push(...(Array.isArray(r?.data) ? r.data : []));
                cursor = typeof r?.nextCursor === "string" ? r.nextCursor : null;
                if (!cursor) break;
            }
            const shown = all.filter((m) => typeof m?.model === "string" && !m.hidden);
            shown.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
            return shown.map((m) =>
                backendModel(this.def.id, m.model, typeof m.displayName === "string" ? m.displayName : undefined, {
                    defaultEffort: typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : undefined,
                    effortLevels: Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map((e: any) => e?.reasoningEffort).filter((e: unknown) => typeof e === "string") : undefined,
                    supportsFastMode: codexFastTier(m) !== undefined,
                    fastModeTier: codexFastTier(m),
                    supportsImages: Array.isArray(m.inputModalities) ? m.inputModalities.includes("image") : true,
                }),
            );
        } finally {
            signal?.removeEventListener("abort", kill);
            void rpc.proc.kill();
        }
    }

    /** Turns running now: the main agent's, and sub-agents' on Codex. */
    private turns = new Set<CodexTurn>();
    /** Codex's own sub-agents' labels, by thread: one resumed in a later turn is shown by the name it had. */
    readonly labels = new Map<string, string>();

    /** It takes over turns Codex starts by itself (goal turns, and turns Cavvy starts to tell it of finished background commands). */
    readonly adoptsTurns = true;
    /** The live sessions (codex-live.ts), once a turn has used them. */
    private live?: CodexLive;

    private async liveSessions(): Promise<CodexLive> {
        return (this.live ??= (await import("./codex-live")).codexLive(this));
    }

    async runTurn(t: BackendTurn): Promise<BackendResult> {
        // One app-server per session, kept across turns (#219); agentCli.liveSessions false: one per turn, as before.
        // A turn Codex started by itself (a wake) is on the live app-server, whatever the setting says now.
        if (t.liveSessions !== false || t.adopt) return (await this.liveSessions()).runTurn(t);
        // Turned off with an app-server still kept for the session: it goes first.
        await (await this.liveSessions()).leave(t);
        const turn = new CodexTurn(this.def, t, this.labels, this.limitOrdering(t.accountId));
        this.turns.add(turn);
        try {
            return await turn.run();
        } finally {
            this.turns.delete(turn);
        }
    }

    /** Codex's own compaction of the thread. */
    async compact(t: Omit<BackendTurn, "prompt" | "images"> & { instructions?: string }): Promise<BackendResult> {
        if (!t.resumeId) return { reason: "done", text: "", actions: [] };
        if (t.liveSessions !== false) return (await this.liveSessions()).compact({ ...t, prompt: "", images: [] });
        await (await this.liveSessions()).leave(t);
        return new CodexTurn(this.def, { ...t, prompt: "", images: [] }, this.labels, this.limitOrdering(t.accountId)).run({ compact: true });
    }

    /**
     * Codex takes its approval policy and sandbox per turn: a stricter mode
     * restarts a running turn under it. Each turn goes by its own agent's
     * mode (a read-only sub-agent's stays read-only).
     */
    setMode(_m: PermissionMode) {
        for (const turn of this.turns) turn.modeChanged(turn.agentMode());
        this.live?.setMode();
    }

    /** No turn of the session's runs here: a sub-agent still working, or a goal Codex goes on with, takes the mode all the same. */
    setIdleMode() {
        this.live?.setMode();
    }

    /** Stop background terminals or sub-agents of a session's live app-server: these, or all. */
    async stopBackground(sessionKey: string, ids?: string[]): Promise<Record<string, BackgroundStop>> {
        return (await this.liveSessions()).stopBackground(sessionKey, ids);
    }

    /**
     * The session switched to another model: the thread goal pauses in its live app-server, if one is kept (a run of
     * its own, with live sessions off, stops its app-server as it ends, so nothing goes on between runs).
     */
    async pauseGoal(sessionKey: string): Promise<NativeGoal | undefined> {
        return this.live?.pauseGoal(sessionKey);
    }

    /** The session is done: its app-server goes, with what runs in it. */
    async release(sessionKey: string): Promise<void> {
        await this.live?.release(sessionKey);
    }
}

/** Said to Codex in the turn that goes on under a mode the user switched to. */
export function modeSwitched(m: PermissionMode): string {
    return `<system-reminder>\nThe user switched the permission mode to ${m === "plan" ? "plan mode" : `"${m}"`} while you were working, so your turn was stopped and resumes under it. Continue from where you were, within the new mode.\n</system-reminder>`;
}

/** What Codex is told of its sub-agents stopped for the mode. What to do about them is its call: it knows what they were for. */
export function subsStoppedNote(labels: readonly string[]): string {
    const one = labels.length === 1;
    return `The user switched to a stricter permission mode, so your sub-agent${one ? "" : "s"} ${labels.map((l) => `"${l}"`).join(", ")} ${one ? "was" : "were"} stopped. If the work is still needed, message ${one ? "it" : "them"} to go on from there: what was done so far is kept, and the new mode applies. If ${one ? "it's" : "one is"} stopped again, start a new sub-agent instead.`;
}

/** Drained messages as one text: one with only an image (no words) adds none. */
export function joined(messages: readonly SteerMessage[]): string {
    return messages.map((m) => m.text).filter(Boolean).join("\n\n");
}

/** The images attached to drained messages, each message's own; Codex takes no PDFs (they're a note in the text). */
export function imagesOf(messages: readonly SteerMessage[] | undefined): ImagePart[] {
    return (messages ?? []).flatMap((m) => m.images);
}

/** How much a mode lets Codex do on its own; switching to a higher one mid-turn can't wait for the next turn. */
export { STRICTNESS };

export interface OpenItem {
    name: string;
    input: Record<string, unknown>;
    title: string;
    started: number;
    changes?: FileChange[];
    /** The sub-agent of Codex's whose item it is (none: the main thread's). */
    sub?: SubAgent;
    /** An MCP tool call's server and tool. */
    mcp?: { server: string; tool: string };
    /** Codex is asking about it (an MCP call's approval): another of its questions isn't about this one. */
    asking?: boolean;
    /** A command's process (unified exec): one still running when its turn ends goes on in the background. */
    processId?: string;
}

interface FileChange {
    path: string;
    kind: string;
    diff: string;
    /** A rename's destination. */
    movePath?: string;
}

/**
 * What a thread said last: the answer of its latest turn that said anything
 * (the messages Codex marks as the answer), or, when its model doesn't mark
 * them, that turn's last message. The working narration around it isn't part of it.
 */
export interface Answer {
    turn?: string;
    parts: string[];
    last: string;
}

function noteMessage(a: Answer, turn: string | undefined, phase: unknown, text: string) {
    if (a.turn !== turn) {
        a.turn = turn;
        a.parts = [];
    }
    a.last = text;
    if (phase === "final_answer" || phase === "partial_answer") a.parts.push(text);
}

/** What a turn said and did: its messages, its answer, its actions. */
export interface TurnOutput {
    texts: string[];
    actions: string[];
    answer: Answer;
}

export const answerOf = (a: Answer): string => (a.parts.length ? a.parts.join("\n\n") : a.last);

/** A sub-agent Codex started itself (spawn_agent): its thread's events show under the call that started it. */
export interface SubAgent {
    /** The spawn call it shows under. */
    call: string;
    label: string;
    /** A sub-agent's own sub-agent: its tool calls show under the same call, but it isn't the one that reports. */
    nested: boolean;
    /** Its turn now. */
    turnId?: string;
    /** That turn, once it's being stopped for the mode (stopStaleSubs). */
    stopping?: string;
    answer: Answer;
}

/** Notifications from a thread not known yet to be a sub-agent's: what it would show. */
const SHOWN_FROM_SUBAGENTS = new Set(["turn/started", "turn/completed", "item/started", "item/completed", "item/commandExecution/outputDelta", "item/fileChange/patchUpdated", "error", "warning", "configWarning"]);

/** A plan Codex presented in a turn, waiting for the user's answer: its row in the conversation, and its text. */
export interface PresentedPlan {
    id: string;
    text: string;
    started: number;
}

interface PendingSteer {
    turnId: string;
    text: string;
    /** Not the user's words: a hook's, Cavvy's, a watch's events. */
    aside?: boolean;
    accepted?: () => void;
    read?: () => void;
    taken?: () => Promise<void>;
    dropped: () => Promise<void> | void;
    waiting?: AbortController;
    timer?: ReturnType<typeof setTimeout>;
}

export class CodexTurn {
    protected rpc!: Rpc;
    /** Running the compaction Cavvy asked for. */
    protected compacting = false;
    protected threadId?: string;
    protected turnId?: string;
    protected items = new Map<string, OpenItem>();
    /** PostToolUse hooks still running: the turn waits for them. */
    protected hookRuns = new Set<Promise<void>>();
    /** Codex runs Cavvy's PreToolUse hooks itself, calling back to this server; without it, they see only what Codex asks about. */
    protected hookServer?: Registration;
    /** Codex runs Cavvy's hooks for these events itself (they're given to it, and it took them). */
    protected nativeHooks = false;
    protected nativeEvents: CodexHookEvent[] = [];
    /** What PreToolUse hooks (or the user, asked from one) already said of a call, for when Codex then asks about it. */
    protected hookAnswers = new Map<string, "allow">();
    protected streamed = new Set<string>();
    private asyncMessages = new Set<string>();
    protected questions = new Map<AbortController, Promise<void>>();
    protected texts: string[] = [];
    /** The main thread's answer: what a sub-agent on Codex reports. */
    protected answer: Answer = { parts: [], last: "" };
    /** Where what the main thread says and does goes: this turn's (a live connection's: the Codex turn's it's in). */
    protected output(): TurnOutput {
        return { texts: this.texts, actions: this.actions, answer: this.answer };
    }
    protected actions: string[] = [];
    /** Codex's own sub-agents, by thread. */
    protected subs = new Map<string, SubAgent>();
    /**
     * The mode each sub-agent's thread runs under. Codex keeps it as it was when the thread was loaded, in later turns
     * too, whatever the main thread's turns ask for since, and takes no change to it from here (0.177). Undefined: it
     * isn't loaded (reloadSubs), and takes the mode of the turn that messages it.
     */
    protected subModes = new Map<string, PermissionMode | undefined>();
    /** The labels of sub-agents stopped for the mode while they worked, by thread, until Codex is told (subsNote). */
    protected subsStopped = new Map<string, string>();
    /** Turns of sub-agents of earlier turns that Codex hasn't named in this one yet, by thread. */
    private unnamedTurns = new Map<string, string>();
    private reloadingSubs: Promise<void> = Promise.resolve();
    /** Events of threads not (yet) known as sub-agents (one just spawned, or Codex's reviewer's): kept in case a spawn names them. */
    protected unclaimed = new Map<string, [string, any][]>();
    /** Turns (of any thread) that started while connected: their usage is new spend. */
    protected turnsSeen = new Set<string>();
    /**
     * Where the run's prompt is: not sent yet; turn/start sent and not answered; refused (Codex answered turn/start with
     * an error, and no turn of its own took it); taken (turn/start answered, or a turn of Codex's own took it). A failure
     * while still "sending" (Codex gone before it answered) can't tell whether Codex has it: counted as delivered.
     */
    private promptDelivery: "unsent" | "sending" | "refused" | "taken" = "unsent";
    /** Each thread's token totals as Codex last reported them. */
    protected totals = new Map<string, Tokens>();
    protected threadModels = new Map<string, string>();
    /** Each thread's reasoning effort as Codex last reported it or was told it. */
    protected threadEfforts = new Map<string, string>();

    /**
     * The effort to ask for. A turn that names none keeps the thread's last one (0.177 to 0.180), so a thread left at
     * persistent is told the model's own: persistent turned off, or a model without it, doesn't run on at it.
     */
    protected effortOf(t: BackendTurn): string | undefined {
        const effort = effortFor(t.model, t.effort);
        if (effort && (!t.model.effortLevels || t.model.effortLevels.includes(effort))) return effort;
        return this.threadEfforts.get(this.threadId ?? "") === "persistent" ? (t.model.defaultEffort ?? "medium") : undefined;
    }
    /** Threads in Codex's own plan mode. It stays with the thread, after a resume too, until a turn/start says otherwise. */
    protected planThreads = new Set<string>();
    /** Plans presented, by the turn they came in (the last few). */
    private plans = new Map<string, PresentedPlan>();
    /** The plan being written: Codex's item, and its row. */
    private planWriting?: { item: string; id: string };
    /** The last plan's item id. */
    private lastPlan?: string;
    private planSeq = 0;
    /** What was drained last had a message that can't go into this run: it stays queued until the run ends (holdOver). */
    protected heldOver = false;
    /** A reroute applies to the reported turn, not the next request for the thread. */
    protected turnModels = new Map<string, string>();
    protected aborted = false;
    protected failure?: string;
    protected status?: string;
    /** Which attempt it last said it was at (codexAttempt): waiting for the network, it says none. */
    private retries = 1;
    protected billedToPlan = false;
    protected limitNoted = false;
    /** The turn failed on the plan's usage limit (usageLimitExceeded). */
    protected limitHit = false;
    /** The plan's limits as this turn has heard them. */
    protected limits?: PlanLimits;
    /** Reviewer noes shown from item/autoApprovalReview/completed, by thread and reason, whose guardianWarning hasn't come yet. */
    protected noesShown = new Map<string, number>();
    /** Codex's reviewer's approvals of items not started yet, by item id. */
    protected pendingApprovals = new Map<string, string>();
    /** What the user said when declining something, when it can't go into the running turn: it starts the next one. */
    protected followUp?: string;
    protected followUps = 0;
    /** Messages the user steered with, one after another (each waits for the one before). */
    protected steering: Promise<void> = Promise.resolve();
    /** Steered messages the turn ended before taking, each with what's attached to it: they start the next. */
    protected unsteered: SteerMessage[] = [];
    /** One came while no turn was running (it was starting): steered once it is. */
    protected steerWaiting = false;
    /** Why an approval was refused, by item, for the item's result. */
    protected refusals = new Map<string, string>();
    protected turnDone?: () => void;
    /** The mode the running turn's policy came from. */
    protected turnMode?: PermissionMode;
    /** The mode of the thread's policy (its start or resume, or the last turn/start): the turns Codex starts itself for the goal run under it. */
    protected threadMode?: PermissionMode;
    /** The goal was going on when a mode change restarted the turn (Codex may pause it for the interrupt). */
    protected goalOnRestart = false;
    /** The user switched to a stricter mode mid-turn: the turn was interrupted to go on under it. */
    protected restartFor?: PermissionMode;
    /** The thread's goal (thread/goal/*) as Codex last reported it; undefined until it has. */
    protected goal?: NativeGoal | null;
    /** Turns Codex said it started that weren't the one waited on then: the goal's own, or one of ours said before its answer. */
    protected startedTurns: string[] = [];
    /** Turns started here (turn/start): never one Codex started on its own, even if it said so before answering. */
    protected ownTurns = new Set<string>();
    /** Turns that have ended, with how (an adopted one may have ended before it was waited on). */
    protected completedTurns = new Map<string, { status: string; error?: unknown }>();
    /** Wakes the wait for the goal's next turn (one started, the goal changed, Codex gone). */
    protected goalWake?: () => void;
    /** The turn being waited on was started by Codex itself (adopted), under the thread's policy. */
    protected adopted = false;
    /** A turn/start is on its way: a turn that starts meanwhile may be that one (told apart by its answer). */
    protected starting = false;
    /** The thread's mode when the turn/start on its way was sent: what a turn Codex started meanwhile runs under. */
    protected startingThreadMode?: PermissionMode;
    /** The main thread's turns running now (turn/started to turn/completed), with the mode of the policy each runs under (undefined: not known yet). */
    protected running = new Map<string, PermissionMode | undefined>();
    /** Turns Codex started itself that were stopped for the mode: restarted under it when adopted. */
    protected stoppedForMode = new Set<string>();
    /** The mode of the policy the turn/start on its way asks for. */
    protected startingMode?: PermissionMode;
    /** Kill timers for turns stopped for the mode: Codex that doesn't stop one is stopped itself, as on a user's stop. */
    protected modeKills = new Set<ReturnType<typeof setTimeout>>();
    /** Why Codex was stopped, when it didn't stop a turn for the mode. */
    protected modeKilled?: string;
    /** The goal was paused in Codex for a mode change, so Codex starts no turns of its own under the old policy: made active again under the new one. */
    protected goalPausedForMode = false;
    /** Turns (of any thread) Codex said started or ended, by thread/turn: the last 128. */
    private turnStates = new Map<string, "active" | "ended">();
    /** Interrupts Codex refused because their turn wasn't active yet, with how many more tries each has (sendInterrupt). */
    private interruptRetries = new Map<string, number>();
    /** Steers sent that Codex hasn't taken into their turn yet, by the clientUserMessageId each went with (steerTurn). */
    private pendingSteers = new Map<string, PendingSteer>();
    /** userMessage items that took a steer of ours (the last 64): its other event doesn't take another. */
    private takenItems = new Set<string>();

    constructor(
        protected def: ProviderDef,
        protected t: BackendTurn,
        /** Sub-agents' labels by thread, kept across turns (the client's). */
        protected labels = new Map<string, string>(),
        protected limitUpdates: LimitOrdering = { revision: 0, reads: 0, acceptedRead: 0 },
    ) {}

    /**
     * Whether the turn running under `turnMode` (the mode its policy was made from) can't go on under mode `m`.
     * A turn started here restarts for a stricter policy or plan mode (a looser one waits for the next turn); one
     * Codex started itself (adopted) runs under the thread's last policy, so any other restarts it, as nothing
     * else would apply it.
     */
    protected stale(m: PermissionMode): boolean {
        if (this.turnMode === undefined || !this.differs(m, this.turnMode)) return false;
        return this.adopted || STRICTNESS[m] > STRICTNESS[this.turnMode] || m === "plan";
    }

    /** Of two modes, the one that lets Codex do more by itself (a turn not known to run under either is taken to run under that one). */
    protected leastStrict(a: PermissionMode | undefined, b: PermissionMode | undefined): PermissionMode | undefined {
        if (a === undefined || b === undefined) return a ?? b;
        return STRICTNESS[a] <= STRICTNESS[b] ? a : b;
    }

    /** Whether modes `a` and `b` make different policies (or one of them is plan mode). */
    protected differs(a: PermissionMode, b: PermissionMode): boolean {
        const ro = Boolean(this.t.readOnly);
        return codexPolicyKey(a, ro) !== codexPolicyKey(b, ro) || (a === "plan") !== (b === "plan");
    }

    /**
     * The check before anything goes into the running turn (it's started, adopted, steered, its goal made
     * active): stale for the mode as it is now, it's restarted under it instead (true). Already restarting: true.
     */
    protected restartIfStale(): boolean {
        if (this.restartFor) return true;
        if (!this.turnId || this.aborted || this.completedTurns.has(this.turnId)) return false;
        const m = this.cliSession.mode();
        if (!this.stale(m)) return false;
        this.restartFor = m;
        this.goalOnRestart = this.goal?.status === "active";
        this.interruptForMode(this.turnId);
        return true;
    }

    /**
     * The mode changed. Codex's own goal turns run under the thread's last policy, so with the goal active and
     * that policy no longer the mode's, the goal is paused in Codex first (it starts no more turns of its own),
     * Codex's turns running under the old policy are stopped, and the goal goes on in a turn started under the
     * mode, made active once that has started. The turn waited on restarts if it's stale.
     */
    modeChanged(_m: PermissionMode) {
        if (this.aborted) return;
        const m = this.cliSession.mode();
        if (this.goal?.status === "active" && !this.goalPausedForMode && this.threadId && this.threadMode !== undefined && this.differs(m, this.threadMode)) {
            this.goalPausedForMode = true;
            void this.rpc.request("thread/goal/set", { threadId: this.threadId, status: "paused" }).then((r) => this.setGoal(r?.goal), () => {});
        }
        this.restartIfStale();
        this.stopStale();
        this.stopStaleSubs();
    }

    /** Whether a sub-agent's thread runs under a policy looser than the mode's (a stricter one is left as it is, as a turn's is). */
    private subStale(thread: string): boolean {
        const was = this.subModes.get(thread);
        const m = this.cliSession.mode();
        const ro = Boolean(this.t.readOnly);
        return was !== undefined && STRICTNESS[m] > STRICTNESS[was] && codexPolicyKey(m, ro) !== codexPolicyKey(was, ro);
    }

    /** A sub-agent's thread was started or set going from the main thread: it took that one's policy, unless it was loaded already. */
    private noteSubMode(thread: string) {
        const mode = this.starting ? this.leastStrict(this.threadMode, this.startingMode) : this.threadMode;
        if (mode !== undefined && this.subModes.get(thread) === undefined) this.subModes.set(thread, mode);
    }

    /** Stop the sub-agents working under a looser policy than the mode's, and tell Codex (subsNote). */
    protected stopStaleSubs() {
        let stopped = false;
        for (const [thread, sub] of this.subs) {
            if (!sub.turnId || sub.stopping === sub.turnId || !this.subStale(thread)) continue;
            sub.stopping = sub.turnId;
            this.subsStopped.set(thread, sub.label);
            this.interruptForMode(sub.turnId, thread);
            stopped = true;
        }
        for (const [thread, turn] of this.unnamedTurns) if (this.subStale(thread)) void this.sendInterrupt(thread, turn);
        // The main thread's turn restarting for the mode says it as it starts.
        if (stopped && !this.restartFor) this.sayStoppedSubs();
    }

    /** Tell Codex of them outside a turn's restart: in the steering chain, so a turn ending meanwhile waits for it. */
    protected sayStoppedSubs() {
        const said = this.subsNote().then((note) => note && this.steer(`<system-reminder>\n${note}\n</system-reminder>`));
        this.steering = this.steering.then(() => said).then(() => {});
    }

    /** What Codex should hear of the sub-agents stopped for the mode, once they can go on under it; undefined with none. */
    protected async subsNote(): Promise<string | undefined> {
        // Those stopped while these are loaded again are the next note's.
        const waiting = [...this.subsStopped.keys()];
        if (!waiting.length) return undefined;
        await this.reloadSubs();
        const labels = new Set(waiting.flatMap((thread) => this.subsStopped.get(thread) ?? []));
        for (const thread of waiting) {
            this.subsStopped.delete(thread);
            if (!this.subs.get(thread)?.turnId) this.forgetSub(thread);
        }
        return labels.size ? subsStoppedNote([...labels]) : undefined;
    }

    /** Messaged again, it shows as one set going again, under a call of its own. */
    protected forgetSub(thread: string) {
        this.subs.delete(thread);
    }

    /**
     * Have Codex load the sub-agents not working now that run under a looser policy than the mode's again, before a
     * turn that may message them: a thread put in the archive is let go, and one loaded afresh takes the policy of the
     * turn that messages it, with its conversation kept (0.177). One Codex keeps loaded is stopped if it's messaged
     * (stopStaleSubs).
     */
    protected reloadSubs(): Promise<void> {
        const stale = () => [...this.subModes.keys()].filter((thread) => this.subStale(thread));
        if (!stale().length && !this.subsStopped.size) return Promise.resolve();
        const ask = (method: string, params: unknown): Promise<any> => withTimeout(this.rpc.request(method, params), 5000, "Codex didn't answer in time");
        return (this.reloadingSubs = this.reloadingSubs.then(async () => {
            // Each ends, or Codex is stopped for it (interruptForMode).
            const deadline = Date.now() + stopTiming.interruptMs + 500;
            while ([...this.subs.values()].some((sub) => sub.turnId && sub.turnId === sub.stopping) && !this.rpc.closed && Date.now() < deadline) await Bun.sleep(10);
            const idle = stale().filter((thread) => !this.subs.get(thread)?.turnId);
            if (!idle.length || this.rpc.closed) return;
            for (const method of ["thread/archive", "thread/unarchive"]) await Promise.all(idle.map((threadId) => ask(method, { threadId }).catch(() => {})));
            // Codex says which it still has loaded, rather than the answers above: archiving one takes its own sub-agents too.
            try {
                const loaded = new Set<string>();
                for (let cursor: string | undefined; ; ) {
                    const r = await ask("thread/loaded/list", cursor ? { cursor } : {});
                    if (!Array.isArray(r?.data)) return;
                    for (const id of r.data) loaded.add(String(id));
                    if (typeof r.nextCursor !== "string" || !r.nextCursor || r.nextCursor === cursor) break;
                    cursor = r.nextCursor;
                }
                for (const thread of idle) if (!loaded.has(thread) && !this.subs.get(thread)?.turnId) this.subModes.set(thread, undefined);
            } catch {
                // Not known: they're stopped if they're messaged.
            }
        }));
    }

    /**
     * Stop Codex's own turns running under a policy other than the mode's. One that started while a turn/start was
     * on its way is taken for Codex's (under the thread's policy then) until the answer says; if it was that one,
     * it's restarted under the mode (settleStarted).
     */
    protected stopStale() {
        if (this.aborted) return;
        const m = this.cliSession.mode();
        for (const [id, known] of this.running) {
            const mode = known ?? (this.starting ? this.leastStrict(this.startingThreadMode, this.startingMode) : undefined);
            if (this.ownTurns.has(id) || mode === undefined || this.stoppedForMode.has(id) || this.completedTurns.has(id) || !this.differs(m, mode)) continue;
            this.stoppedForMode.add(id);
            this.interruptForMode(id);
        }
    }

    /** The turn/start's answer: of the turns that started meanwhile, `own` was it (under `mode`); the rest were Codex's, under the thread's policy then. */
    protected settleStarted(own: string | undefined, mode?: PermissionMode) {
        this.starting = false;
        for (const [id, m] of this.running) if (m === undefined) this.running.set(id, id === own ? mode : this.startingThreadMode);
        // Stopped while it was taken for one of Codex's: it was this one, so it's restarted under the mode.
        if (own && this.stoppedForMode.delete(own)) {
            this.restartFor ??= this.cliSession.mode();
            this.goalOnRestart ||= this.goal?.status === "active";
        }
        this.stopStale();
    }

    /**
     * Stop a turn for the mode. It answers with turn/completed; one that's still running after the grace a user's
     * stop gets means Codex didn't stop it (the request failed, or it ignored it), so Codex is stopped instead:
     * nothing goes on under the old policy.
     */
    protected interruptForMode(turnId: string, sub?: string) {
        const thread = sub ?? this.threadId;
        if (thread) void this.sendInterrupt(thread, turnId);
        const timer = setTimeout(() => {
            this.modeKills.delete(timer);
            // The user's stop has its own deadline for the main thread's turn, not for a sub-agent's.
            if (sub ? this.subs.get(sub)?.turnId !== turnId : this.aborted || this.completedTurns.has(turnId)) return;
            this.modeKilled = "Codex didn't stop a turn running under the permission mode from before, so Codex was stopped. Send your message again to go on under the new mode.";
            this.failure = this.modeKilled;
            void this.rpc.proc.kill();
        }, stopTiming.interruptMs);
        this.modeKills.add(timer);
    }

    /** Codex's turns stopped for the mode, still running: waited for (briefly) before a turn is started beside them. */
    protected async stoppedEnded() {
        const deadline = Date.now() + 5000;
        while (!this.aborted && [...this.stoppedForMode].some((id) => this.running.has(id)) && Date.now() < deadline) await Bun.sleep(10);
    }

    /** The session's side of the host: permissions, usage, background tasks. */
    protected get cliSession(): SessionHost {
        return this.t.session;
    }

    /** This turn's events and steering. */
    protected get sink(): TurnSink {
        return this.t.sink;
    }

    /** The mode of the agent running this turn, as it is now. */
    agentMode(): PermissionMode {
        return this.cliSession.mode();
    }

    async run(opts: { compact?: boolean } = {}): Promise<BackendResult> {
        const t = this.t;
        if (t.signal.aborted) return { reason: "aborted", text: "", actions: [], refused: true };
        // PreToolUse and sub-agent hooks go to Codex as its own, calling back to Cavvy, which runs them.
        this.nativeEvents = CODEX_HOOK_EVENTS.filter((e) => this.hooked(e));
        if (this.nativeEvents.length) this.hookServer = registerTools(this.nativeEvents.map((e) => this.hookTool(e)));
        this.rpc = spawnRpc(this.def.id, t.cwd, (m, p) => this.onNotification(m, p), (m, p) => this.onRequest(m, p), { trusted: t.trusted, accountId: t.accountId, hooks: this.nativeEvents });
        let abortTimer: ReturnType<typeof setTimeout> | undefined;
        /** Stopped by the user with the goal active: its pause, which goes in before Codex is stopped. */
        let pausing: Promise<void> | undefined;
        const onAbort = () => {
            this.aborted = true;
            // Stopped by the user: Codex mustn't go on with the goal by itself (as T3 Code stops it).
            if (this.threadId && this.goal?.status === "active")
                pausing = withTimeout(this.rpc.request("thread/goal/set", { threadId: this.threadId, status: "paused" }), 2000, "").then(
                    (r) => r?.goal && this.setGoal(r.goal),
                    () => {},
                );
            this.goalWake?.();
            if (this.threadId && this.turnId) {
                this.interrupt();
                // It answers an interrupt with turn/completed; if it doesn't, stop it.
                abortTimer = setTimeout(() => void this.rpc.proc.kill(), stopTiming.interruptMs);
            } else void (pausing ?? Promise.resolve()).then(() => this.rpc.proc.kill()); // still starting, or between the goal's turns: nothing to interrupt
        };
        t.signal.addEventListener("abort", onAbort, { once: true });
        // A message to steer with goes into the running turn as it's sent (turn/steer), not at its end.
        const stopSteering = opts.compact ? undefined : this.sink.onQueued?.(() => this.steerQueued());
        try {
            await withTimeout(handshake(this.rpc, true), 30_000, "Codex didn't start (no answer to initialize)");
            const account = await turnAccount(this.rpc, t.signal);
            if (!account.type && account.requiresAuth) {
                return { reason: "error", text: "", actions: [], error: `Codex isn't signed in. ${signInAdvice(this.def.id, this.t.accountId)}`, refused: true };
            }
            this.billedToPlan = account.type === "chatgpt";
            // Where the plan stands before the first update comes (they come only as it changes).
            if (this.billedToPlan) void this.readLimits();
            if (this.hookServer) this.nativeHooks = await this.hooksTaken(t.cwd);
            // The thread's policy, from one reading of the mode: what Codex's own goal turns run under (threadMode).
            const startMode = this.cliSession.mode();
            const model = t.model.id === "default" ? undefined : t.model.id;
            let o = t.orchestrator;
            const overrides = await this.mcpOverrides(t.cwd, Boolean(t.readOnly), [o?.name, this.nativeHooks ? CODEX_HOOK_SERVER : undefined].filter((n): n is string => Boolean(n)));
            if (typeof overrides === "string") return { reason: "error", text: "", actions: [], error: overrides, refused: true };
            const off = overrides.config;
            if (overrides.collisions.includes(CODEX_HOOK_SERVER)) {
                this.sink.emit({ type: "notice", level: "warn", message: `Codex already has a server named ${CODEX_HOOK_SERVER}; it is disabled, and ${APP_TITLE} runs your hooks the older way this turn${this.nativeEvents.includes("PreToolUse") ? ", asking about every command so your PreToolUse hooks see them" : ""}.` });
                this.nativeHooks = false;
            }
            const policy = codexPolicy(startMode, t.additionalDirectories, Boolean(t.readOnly), this.hooked("PreToolUse") && !this.nativeHooks);
            if (o && overrides.collisions.includes(o.name)) {
                this.sink.emit({ type: "notice", level: "warn", message: "Codex already has a server named cavvy; it is disabled and this turn runs without Cavvy delegation to avoid merging server configurations." });
                o = undefined;
            }
            const baseInstructions = [t.appendSystemPrompt, t.readOnly ? READ_ONLY_LISTENER_NOTE : LISTENER_NOTE].filter(Boolean).join("\n\n") || undefined;
            const developerInstructions = [baseInstructions, o?.instructions].filter(Boolean).join("\n\n") || undefined;
            let config: Record<string, unknown> | undefined = o && !t.readOnly ? { ...off, mcp_servers: { ...off?.mcp_servers, ...(orchestratorConfig(o).mcp_servers as Record<string, unknown>) } } : off;
            if (this.nativeHooks && this.hookServer) config = { ...config, mcp_servers: { ...(config?.mcp_servers as Record<string, unknown> | undefined), ...hookServerConfig(this.hookServer) } };
            // Fast is the catalog's tier for it. Standard sends nothing (a Codex from before "default" was a
            // tier name refuses it), except null to take a thread on a fast tier (an earlier fast turn, or
            // Codex's own config) back off it: 0.163 puts it on "default". Other tiers set in Codex (flex) are left alone.
            const tierFor = (fast: boolean | undefined) => (fast && t.model.supportsFastMode ? t.model.fastModeTier : undefined);
            const fastTier = tierFor(t.fastMode);
            /** The thread's tier as last reported or set. */
            let tierNow: string | null | undefined;
            this.threadMode = startMode;
            const threadParams = { cwd: t.cwd, model, ...(fastTier ? { serviceTier: fastTier } : {}), approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, approvalsReviewer: policy.approvalsReviewer, developerInstructions, ...(config ? { config } : {}) };
            // A Codex that won't take the config of Cavvy's server still gets its thread, without it.
            const thread = async (method: string, params: Record<string, unknown>) => {
                try {
                    return await this.rpc.request(method, params);
                } catch (e) {
                    if (this.aborted || !o || t.readOnly || !toolsRejected(e, o.name)) throw e;
                    const kept = this.nativeHooks && this.hookServer ? { ...off, mcp_servers: { ...off?.mcp_servers, ...hookServerConfig(this.hookServer) } } : off;
                    const r = await this.rpc.request(method, { ...params, config: kept, developerInstructions: baseInstructions });
                    this.sink.emit({ type: "notice", level: "warn", message: `Codex didn't accept ${APP_TITLE}'s tools (${redact((e as Error).message).replace(/^Codex:\s*/, "")}); this turn runs without them, preserving MCP restrictions.` });
                    return r;
                }
            };
            // Cavvy's skills go to Codex as a skills root of its own, so it lists them to its model and runs them itself.
            const skills = opts.compact ? [] : await this.nativeSkills(t);
            if (t.resumeId) {
                try {
                    // Shared with a forked session: a copy of it goes on (a new thread), never the thread itself.
                    const r = await thread(t.forkSession ? "thread/fork" : "thread/resume", { ...threadParams, threadId: t.resumeId, excludeTurns: true });
                    this.threadId = r?.thread?.id ?? (t.forkSession ? undefined : t.resumeId);
                    if (!this.threadId || (t.forkSession && this.threadId === t.resumeId)) throw new ProviderError("Codex didn't fork the thread");
                    this.noteThread(r);
                    tierNow = r?.serviceTier;
                } catch (e) {
                    // Stopped by esc: the thread is fine and is resumed next time.
                    if (this.aborted) throw e;
                    return { reason: "error", text: "", actions: [], error: `Couldn't ${t.forkSession ? "fork" : "resume"} the Codex thread: ${(e as Error).message}`, refused: true, resumeFailed: threadGone(e, t.resumeId) };
                }
            } else {
                const r = await thread("thread/start", threadParams);
                this.threadId = r?.thread?.id;
                if (this.threadId) this.noteThread(r, true);
                tierNow = r?.serviceTier;
                if (!this.threadId) throw new ProviderError("Codex didn't start a thread");
            }
            this.cliSession.sessionId(this.threadId!);
            // /goal goes to Codex's own thread goal. A set or a resume runs a turn here (a resume's has no input, as
            // T3 Code's), under the mode, model and speed as they are now; the goal is made active once it has started.
            const goalCommand = opts.compact ? undefined : codexGoalCommand(t.prompt);
            const goalTurn = goalCommand ? await this.goalCommand(goalCommand) : undefined;
            if (!goalCommand) await this.goalKnown();
            if (goalCommand && !goalTurn) {
                // Answered: no turn.
            } else if (opts.compact) {
                this.compacting = true;
                await this.waitFor(() => this.rpc.request("thread/compact/start", { threadId: this.threadId }));
            } else {
                let text = goalTurn ? [t.goalContext, goalTurn.text].filter(Boolean).join("\n\n") : t.prompt;
                /** What the user typed, which `text` ends with (then `after`): its /name and $name are skills to run (not a goal's condition). */
                let request = goalTurn ? undefined : t.request;
                let after = goalTurn ? "" : (t.requestAfter ?? "");
                // A new goal's images go with its first turn (/goal resume takes none).
                let images = t.images;
                /** Make the goal active once its first turn has started (so Codex doesn't start one of its own first). */
                let activate = Boolean(goalTurn);
                /** A turn Codex started itself for the goal: waited on instead of starting one. */
                let adopt: string | undefined;
                /** The user's messages for the turn adopted: they go into it (turn/steer). */
                let pending: SteerMessage[] | undefined;
                /** The user's queued messages that `text` carries (not the prompt itself, which the session keeps). */
                let queued: SteerMessage[] | undefined;
                while (true) {
                    if (!adopt) await this.reloadSubs();
                    // Paused in Codex for a mode change: active again once this turn (under the mode) has started.
                    if (this.goalPausedForMode && !adopt) activate = true;
                    // The policy for the mode as it is now: it may have changed since the last turn.
                    const mode = this.cliSession.mode();
                    const policy = codexPolicy(mode, t.additionalDirectories, Boolean(t.readOnly), this.hooked("PreToolUse") && !this.nativeHooks);
                    const effort = this.effortOf(t);
                    const planning = this.planning(t, mode, model, effort, activate);
                    const note = planning.own ? undefined : modeNote(mode, Boolean(t.readOnly));
                    const asked = skills ? codexInput(text, request, skills, t.skills, after) : { text: pastedPrompt(text, request, t.skills ?? [], after), items: [] };
                    const input = [...this.input(note ? `${note}\n\n${asked.text}` : asked.text, images), ...asked.items];
                    this.turnMode = mode;
                    // The speed as it is now too: a sub-agent's session may have changed it since (its turn restarting, a queued message).
                    const tier = tierFor(this.cliSession.fastMode?.() ?? t.fastMode);
                    const serviceTier = tier ?? (typeof tierNow === "string" && FAST_TIERS.has(tierNow) ? null : undefined);
                    // Queued and restarted turns explicitly request this model again, even after a reroute.
                    if (model) this.threadModels.set(this.threadId!, model);
                    await this.waitFor(async () => {
                        if (adopt) {
                            this.promptDelivery = "taken";
                            // Codex's own turn runs under the thread's policy: a mode changed since restarts it (waitFor checks).
                            this.turnMode = this.running.get(adopt) ?? this.threadMode;
                            this.adopted = true;
                            await this.adoptTurn(adopt, pending);
                            adopt = pending = undefined;
                            return;
                        }
                        let r: any;
                        for (let attempt = 0; ; attempt++) {
                            // Not beside a turn of Codex's that was stopped for the mode and hasn't ended yet.
                            await this.stoppedEnded();
                            this.starting = true;
                            this.startingThreadMode = this.threadMode;
                            this.startingMode = mode;
                            if (this.promptDelivery !== "taken") this.promptDelivery = "sending";
                            try {
                                r = await this.rpc.request("turn/start", { threadId: this.threadId, input, clientUserMessageId: clientMessageId("turn"), cwd: t.cwd, model, effort, serviceTier, approvalPolicy: policy.approvalPolicy, sandboxPolicy: policy.sandboxPolicy, approvalsReviewer: policy.approvalsReviewer, summary: "auto", ...planning.params }).finally(() => (this.starting = false));
                                break;
                            } catch (e) {
                                // Any turn that started meanwhile was Codex's own.
                                this.settleStarted(undefined);
                                if (!(e instanceof CodexAnswerError)) {
                                    if (e instanceof CodexNotSent) {
                                        if (queued) this.unsteered.push(...queued);
                                        if (this.promptDelivery !== "taken") this.promptDelivery = "refused";
                                    }
                                    throw e;
                                }
                                // Refused for a turn of Codex's that's being stopped for the mode: again once it has ended.
                                if (attempt === 0 && !this.aborted && [...this.stoppedForMode].some((id) => this.running.has(id))) continue;
                                // Codex started the goal's next turn first (and so refused this one): the user's messages go into that one.
                                const id = this.goal?.status === "active" && !activate ? await this.nextGoalTurn(GOAL_TURN_GRACE_MS, false) : undefined;
                                if (!id) {
                                    // The messages this turn was for aren't lost with it: saved for the next turn.
                                    if (queued) this.unsteered.push(...queued);
                                    if (this.promptDelivery !== "taken") this.promptDelivery = "refused";
                                    throw e;
                                }
                                // Under the thread's policy, as any turn Codex starts itself, not this one's mode.
                                this.turnMode = this.running.get(id) ?? this.threadMode;
                                this.adopted = true;
                                this.promptDelivery = "taken";
                                return this.adoptTurn(id, [{ text, images, documents: [] }]);
                            }
                        }
                        this.turnId = r?.turn?.id;
                        this.promptDelivery = "taken";
                        this.threadMode = mode;
                        planning.taken();
                        // Which turn that started meanwhile was this one: the others were Codex's own.
                        this.settleStarted(this.turnId, mode);
                        // Codex's turns stopped for the mode before this one: this one goes on in their place, not after them.
                        this.startedTurns = this.startedTurns.filter((id) => !this.stoppedForMode.has(id));
                        if (this.turnId) {
                            this.turnsSeen.add(this.turnId);
                            this.ownTurns.add(this.turnId);
                        }
                        // The mode changed while it was starting: restarted under it, before anything goes into it.
                        if (this.restartIfStale()) return;
                        // Sent while the turn was starting: it can take them now.
                        if (this.turnId && this.steerWaiting) this.steerQueued();
                        if (activate && this.turnId && !this.aborted) {
                            activate = false;
                            const g = (await this.rpc.request("thread/goal/set", { threadId: this.threadId, status: "active" }))?.goal;
                            this.goalPausedForMode = false;
                            this.setGoal(g);
                        }
                    });
                    if (serviceTier !== undefined) tierNow = serviceTier ?? "default";
                    const plan = this.takePlan(this.turnId);
                    this.turnId = undefined;
                    // Codex gone before the turn's end: nothing could carry its plan out.
                    if (this.aborted || this.status === "failed" || (plan && this.failure)) {
                        if (plan) this.endPlan(plan, this.aborted ? "stopped" : "failed");
                        break;
                    }
                    images = [];
                    const restart = this.restartFor;
                    this.restartFor = undefined;
                    request = undefined;
                    after = "";
                    if (restart) {
                        if (plan) this.endPlan(plan, "passed");
                        // Stopped for the mode, not by the user: the goal goes on once the restarted turn has started.
                        if (this.goalOnRestart) activate = true;
                        this.goalOnRestart = false;
                        const stopped = await this.subsNote();
                        text = stopped ? `${modeSwitched(restart)}\n\n<system-reminder>\n${stopped}\n</system-reminder>` : modeSwitched(restart);
                        // A steer the interrupt beat goes in with it, not after the restarted turn.
                        await this.steering;
                        queued = this.unsteered.length ? this.unsteered.splice(0) : undefined;
                        if (queued) text = [text, joined(queued)].filter(Boolean).join("\n\n");
                        images = imagesOf(queued);
                        continue;
                    }
                    // A steer on its way when the turn ended: whether Codex took it decides what's next.
                    await this.steering;
                    const followUp = this.followUp && this.followUps++ < 5 ? this.followUp : undefined;
                    this.followUp = undefined;
                    // One with attachments isn't taken here: it stays queued, and goes as a prompt of its own once this run ends.
                    const next: SteerMessage[] = followUp ? [{ text: followUp, images: [], documents: [] }] : this.unsteered.length ? this.unsteered.splice(0) : await this.holdOver(await this.sink.drainQueued(() => this.progress()));
                    if (!next.length) {
                        // The goal still active: Codex goes on with it in a turn of its own, which this run waits for.
                        if (this.goal?.status === "active") adopt = await this.nextGoalTurn();
                        if (adopt) continue;
                        // Paused for a mode change (before or while waiting): it goes on here, under the mode.
                        if (this.goalPausedForMode && !this.aborted) {
                            text = modeSwitched(this.cliSession.mode());
                            queued = undefined;
                            continue;
                        }
                        // Nothing else to go on with: the user looks at its plan.
                        const answer = plan && (await this.reviewPlan(plan));
                        if (!answer) break;
                        text = answer.text;
                        request = answer.request;
                        queued = undefined;
                        continue;
                    }
                    if (plan) this.endPlan(plan, "passed");
                    // The user's words name skills; a watch's events (others' words, such as a PR comment) come after and don't.
                    const typed = next.filter((x) => !this.sink.fromWake?.(x.text));
                    const woke = next.filter((x) => this.sink.fromWake?.(x.text));
                    queued = [...typed, ...woke];
                    text = joined(queued);
                    // What was attached to the user's messages goes with them.
                    images = imagesOf(queued);
                    // Nor does what a UserPromptSubmit hook added after them: what's scanned ends before the first.
                    // (One with only an image has no words: joined leaves it out of the text, so it's left out here too.)
                    const said = typed.map((x) => x.text).filter(Boolean);
                    const cut = said.findIndex((x) => (this.sink.requestOf?.(x) ?? x) !== x);
                    const words = cut < 0 ? said : [...said.slice(0, cut), this.sink.requestOf!(said[cut]!)!];
                    request = words.length ? words.join("\n\n") : undefined;
                    after = request === undefined ? "" : text.slice(request.length);
                    // The goal active: Codex starts its next turn as this one ends, and the messages go into that one
                    // (a turn started here as well would run beside it).
                    const own = this.goal?.status === "active" ? await this.nextGoalTurn(GOAL_TURN_GRACE_MS, false) : undefined;
                    if (own) {
                        adopt = own;
                        pending = queued;
                    }
                }
            }
            // Codex's error may not say when the limit resets; its limits do.
            if (this.limitHit && !this.limits?.resetsAt && !this.aborted) await this.readLimits();
        } catch (e) {
            if (!this.aborted) this.failure = this.modeKilled ?? redact((e as Error).message);
        } finally {
            // Ended with the goal still active (an error, Codex gone): it waits for the user, not for Codex.
            await pausing;
            // Paused for a mode change that no turn took up: shown as it is.
            if (this.goalPausedForMode) {
                this.goalPausedForMode = false;
                this.sink.emit({ type: "goal", goal: this.goal ?? null });
            }
            if (this.threadId && this.goal?.status === "active") await withTimeout(this.rpc.request("thread/goal/set", { threadId: this.threadId, status: "paused" }), 2000, "").catch(() => {});
            this.clearQuestions();
            stopSteering?.();
            t.signal.removeEventListener("abort", onAbort);
            if (abortTimer) clearTimeout(abortTimer);
            for (const timer of this.modeKills) clearTimeout(timer);
            this.modeKills.clear();
            await this.rpc.proc.stop(1000);
            this.hookServer?.close();
            // Steers Codex hadn't taken by then never will be (its turn's end may not have come: it was stopped).
            this.steersDropped();
            // Settled once Codex is gone (its pending requests fail): nothing records a prompt after the turn's end.
            await this.steering;
            // Recorded as sent but never taken (the turn failed or was stopped): saved for the next turn.
            if (this.unsteered.length) this.sink.undelivered?.(this.unsteered.splice(0));
        }
        for (const [id, it] of this.items) this.endItem(id, it, this.aborted ? "Interrupted by user" : it.sub ? "Stopped with the sub-agent." : "Codex stopped before this finished.", true);
        // Sub-agents still working stopped with Codex.
        for (const sub of new Set(this.subs.values())) if (sub.turnId) this.endSubTurn(sub, "aborted");
        const text = this.texts.join("\n\n");
        const answer = answerOf(this.answer) || undefined;
        const notSent = this.promptDelivery === "unsent" || this.promptDelivery === "refused";
        if (this.aborted) return { reason: "aborted", text, answer, actions: this.actions, ...(notSent ? { refused: true } : {}) };
        if (this.failure) return { reason: "error", text, answer, actions: this.actions, error: this.limitHit ? `${limitAccountLabel(this.def.id, this.t.accountId)}: usage limit reached. ${resetSentence(this.limits?.resetsAt, "Codex")} Choose another account with /account or the plan meter, then send again.` : this.failure, ...(this.limitHit ? { limit: limitStopOf(this.limits, this.limits?.resetsAt) } : {}), ...(notSent ? { refused: true } : {}) };
        return { reason: "done", text, answer, actions: this.actions };
    }

    /** What thread/start (`fresh`), thread/resume or thread/fork says of the thread it opened (threadId). */
    protected noteThread(r: any, fresh = false) {
        const id = this.threadId!;
        if (typeof r?.model === "string") this.threadModels.set(id, r.model);
        if (typeof r?.reasoningEffort === "string") this.threadEfforts.set(id, r.reasoningEffort);
        // A Codex that doesn't say (0.177 does): it may be, so the next turn/start says which mode it is.
        if (r?.collaborationMode?.mode === "plan" || (!fresh && r?.collaborationMode === undefined)) this.planThreads.add(id);
        else this.planThreads.delete(id);
    }

    /**
     * How a turn plans. Plan mode is Codex's own (`own`): it asks its questions and presents a plan the user answers
     * (reviewPlan). PLAN_NOTE instead where nobody could answer (-p, the SDK, a sub-agent), and with a goal, or none
     * known yet: Codex doesn't go on with one in its plan mode (0.177). `params` are turn/start's; `taken`: it was accepted with them.
     */
    protected planning(t: BackendTurn, mode: PermissionMode, model: string | undefined, effort: string | undefined, goal: boolean): { own: boolean; params: Record<string, unknown>; taken: () => void } {
        const thread = this.threadId!;
        // Codex wants the model by name here, and an effort left out goes back to the model's default (0.177).
        const id = model ?? this.threadModels.get(thread);
        const own = mode === "plan" && id !== undefined && !t.untilQuiet && !t.readOnly && !goal && this.goal !== undefined && this.goal?.status !== "active";
        const said = id !== undefined && (own || this.planThreads.has(thread));
        return {
            own,
            params: said ? { collaborationMode: { mode: own ? "plan" : "default", settings: { model: id, reasoning_effort: effort ?? this.threadEfforts.get(thread) ?? null, developer_instructions: null } } } : {},
            taken: () => {
                if (effort) this.threadEfforts.set(thread, effort);
                if (own) this.planThreads.add(thread);
                else if (said) this.planThreads.delete(thread);
            },
        };
    }

    /** Codex writes its plan: its row shows from here. */
    private planStarted(item: any, turn: unknown) {
        // One item id per turn: a second plan in it (after a message steered into it) has a row of its own.
        const id = this.lastPlan === String(item.id) ? `${String(item.id)}-${++this.planSeq}` : String(item.id);
        this.lastPlan = String(item.id);
        this.planWriting = { item: String(item.id), id };
        this.sink.emit({ type: "tool_call_start", id, name: "ExitPlanMode" });
    }

    /** Codex's plan is written: a card in its turn. The user answers it once the turn is over (reviewPlan). */
    private planPresented(item: any, turn: unknown) {
        if (this.planWriting?.item !== String(item.id)) this.planStarted(item, turn);
        const id = this.planWriting!.id;
        this.planWriting = undefined;
        const text = String(item.text ?? "").trim();
        this.passPlan(turn);
        const plan: PresentedPlan = { id, text, started: Date.now() };
        this.sink.emit({ type: "tool_start", call: this.planCall(plan), title: "ExitPlanMode" });
        if (!text) return this.endPlan(plan, "failed", this.sink);
        this.plans.set(String(turn), plan);
        if (this.plans.size > 8) this.plans.delete(this.plans.keys().next().value!);
        // Part of what it said: another model the session goes on with reads it in the history.
        const out = this.output();
        noteMessage(out.answer, String(turn), "final_answer", text);
        out.texts.push(text);
    }

    private planCall(p: PresentedPlan) {
        return { type: "tool_call" as const, id: p.id, name: "ExitPlanMode", input: { plan: p.text } };
    }

    /** The plan `turn` presented, once: whoever takes it ends its row. */
    protected takePlan(turn: string | undefined): PresentedPlan | undefined {
        const p = turn === undefined ? undefined : this.plans.get(turn);
        if (p) this.plans.delete(turn!);
        return p;
    }

    /** What came after `turn`'s plan in it (the user's message, another plan) takes its place: as in Codex's own app, it isn't asked about. */
    private passPlan(turn: unknown) {
        const p = this.takePlan(String(turn));
        if (p) this.endPlan(p, "passed", this.sink);
    }

    /**
     * A plan's row ends: as the user answered it, or without an answer (what they sent goes first, stopped, failed).
     * It goes to the run, which may outlive the plan's turn (Codex gone without ending it); in that turn, with its events (`sink`).
     */
    protected endPlan(p: PresentedPlan, how: "passed" | "stopped" | "failed" | { content: string; isError: boolean }, sink: TurnSink = this.t.sink) {
        const result =
            typeof how === "object" ? how
            : how === "passed" ? { content: "The user went on without answering this plan: keep planning.", isError: true }
            : how === "stopped" ? { content: "Interrupted by user", isError: true, display: { summary: "Interrupted" } }
            : { content: "Codex stopped before the plan could be answered.", isError: true, display: { summary: "Interrupted" } };
        sink.emit({ type: "tool_end", call: this.planCall(p), result, durationMs: Date.now() - p.started });
    }

    /**
     * The user looks at Codex's plan, its turn over, as Codex's own app asks then: approved, Codex carries it out in
     * the mode they chose; with words, it goes on planning with them. What to send it, or undefined: nothing.
     */
    protected async reviewPlan(p: PresentedPlan): Promise<{ text: string; request?: string } | undefined> {
        const host = this.cliSession;
        // A message of theirs waits for this run to end: it goes first.
        if (this.heldOver) return void this.endPlan(p, "passed");
        // Out of plan mode since: the plan stays in the conversation, with nothing to answer (as in Codex's app).
        if (host.mode() !== "plan") return void this.endPlan(p, { content: "Plan mode had ended before the plan was written.", isError: true });
        const signal = this.t.signal;
        let off = () => {};
        const stopped = new Promise<undefined>((resolve) => {
            // An answer that stops the run itself (the plan taken to another session) comes first.
            const stop = () => setTimeout(() => resolve(undefined), 0);
            signal.addEventListener("abort", stop, { once: true });
            off = () => signal.removeEventListener("abort", stop);
            if (signal.aborted) stop();
        });
        const a = await Promise.race([host.approvePlan(p.text), stopped]).finally(off);
        const feedback = a?.feedback?.trim();
        if (a?.handoff) return void this.endPlan(p, { content: "The user is carrying out this plan in another session instead.", isError: true });
        if (!a || signal.aborted) return void this.endPlan(p, "stopped");
        if (a.approved) {
            const mode = a.mode ?? "default";
            host.setMode(mode);
            this.endPlan(p, { content: `The user approved the plan (permission mode: ${MODE_INFO[mode].label}).`, isError: false });
            return { text: IMPLEMENT_PLAN };
        }
        this.endPlan(p, { content: feedback ? `The user wants changes to the plan:\n${feedback}` : "The user rejected the plan.", isError: true });
        return feedback ? { text: feedback, request: feedback } : undefined;
    }

    protected setGoal(raw: unknown) {
        this.goal = codexGoal(raw);
        // Paused for a mode change only until the goal's next turn has started: still going, as the user sees it.
        const shown = this.goalPausedForMode && this.goal?.status === "paused" ? { ...this.goal, status: "active" as const } : this.goal;
        this.sink.emit({ type: "goal", goal: shown });
        this.goalWake?.();
    }

    /** The thread's goal, read before a prompt. Waited for only where it decides how the turn plans (planning). */
    protected async goalKnown() {
        const read = this.readGoal();
        if (this.cliSession.mode() === "plan" && this.goal === undefined) await read;
    }

    /** What the thread's goal is now, for the UI (a Codex without goals answers with an error: nothing to show). */
    protected async readGoal() {
        try {
            const r = await withTimeout(this.rpc.request("thread/goal/get", { threadId: this.threadId }), 5000, "");
            if (this.goal === undefined) this.setGoal(r?.goal ?? null);
        } catch {
            // An older Codex: no goals.
        }
    }

    /** /goal on Codex: answered here (a notice), or the text of the goal's first turn. */
    protected async goalCommand(c: GoalCommand): Promise<{ text: string } | undefined> {
        const say = (message: string, level: "info" | "warn" | "error" = "info") => void this.sink.emit({ type: "notice", level, message });
        if (c.kind === "invalid") return void say(c.message, "error");
        const threadId = this.threadId;
        let raw: unknown;
        try {
            raw = (await this.rpc.request("thread/goal/get", { threadId }))?.goal;
        } catch (e) {
            return void say(`This Codex doesn't keep goals (${redact((e as Error).message).replace(/^Codex:\s*/, "")}). Update Codex to use /goal with it.`, "error");
        }
        this.setGoal(raw);
        const current = this.goal ?? null;
        if (c.kind === "status") return void say(current ? describeCodexGoal(current) : "No goal set.");
        if (c.kind === "clear") {
            const r = await this.rpc.request("thread/goal/clear", { threadId });
            this.setGoal(null);
            return void say(r?.cleared === false || !current ? "No goal set" : `Goal cleared: ${current.condition}`);
        }
        if (!current && c.kind !== "set") return void say("No goal set. /goal <condition> sets one.");
        if (c.kind === "pause") {
            this.setGoal((await this.rpc.request("thread/goal/set", { threadId, status: "paused" }))?.goal);
            return void say("Goal paused. /goal resume continues it.");
        }
        if (c.kind === "resume") return { text: "" };
        if (current) await this.rpc.request("thread/goal/clear", { threadId });
        // Paused until its first turn has started, so Codex doesn't start one of its own first.
        this.setGoal((await this.rpc.request("thread/goal/set", { threadId, objective: c.condition, status: "paused" }))?.goal);
        return { text: c.condition };
    }

    /** Wait on a turn Codex started itself (it may have ended already: as it ended then), with the user's messages put into it. */
    protected async adoptTurn(id: string, messages?: SteerMessage[]) {
        // Words or an image to put in (a turn/steer with neither would be empty).
        const some = Boolean(messages?.some((m) => m.text || m.images.length));
        this.turnId = id;
        const ended = this.completedTurns.get(id);
        const stopped = this.stoppedForMode.delete(id);
        if (ended !== undefined && stopped) {
            // Stopped as it started, for the mode: restarted under it, with the messages.
            this.status = ended.status;
            this.restartFor = this.cliSession.mode();
            this.goalOnRestart = this.goal?.status === "active";
            if (some) this.unsteered.push(...messages!);
            this.turnDone?.();
            return;
        }
        if (ended !== undefined) {
            this.status = ended.status;
            if (ended.status === "failed") this.fail(ended.error, "Codex reported a failed turn");
            if (some) this.unsteered.push(...messages!);
            this.turnDone?.();
            return;
        }
        // Started under the thread's policy: stale for the mode now, the messages go into its restart instead.
        if (this.restartIfStale()) {
            if (some) this.unsteered.push(...messages!);
            return;
        }
        if (some) await this.steerTurn(id, this.input(joined(messages!), imagesOf(messages!)), joined(messages!), { dropped: () => void this.unsteered.push(...messages!) });
        // Sent while no turn was running (waiting for this one): it can take them now.
        if (this.steerWaiting) this.steerQueued();
    }

    /** The turn Codex starts by itself while the goal is active; undefined once the goal isn't (or Codex is gone, or it was stopped). */
    protected async nextGoalTurn(waitMs = GOAL_TURN_WAIT_MS, warn = true): Promise<string | undefined> {
        const deadline = Date.now() + waitMs;
        while (!this.aborted && this.goal?.status === "active") {
            // The newest Codex started that wasn't started here, still going (or failed: that's said).
            const id = this.startedTurns.filter((t) => !this.ownTurns.has(t) && (!this.completedTurns.has(t) || this.completedTurns.get(t)!.status === "failed" || this.stoppedForMode.has(t))).at(-1);
            this.startedTurns = [];
            if (id) return id;
            const left = deadline - Date.now();
            if (left <= 0) {
                if (!warn) return undefined;
                this.sink.emit({ type: "notice", level: "warn", message: "Codex didn't go on with the goal by itself, so it's paused. /goal resume continues it." });
                return undefined;
            }
            const gone = await Promise.race([new Promise<boolean>((r) => (this.goalWake = () => r(false))), this.rpc.done.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), left))]);
            this.goalWake = undefined;
            if (gone) return undefined;
        }
        return undefined;
    }

    protected async readLimits() {
        const revision = this.limitUpdates.revision;
        const read = ++this.limitUpdates.reads;
        const at = Date.now();
        try {
            const report = await withTimeout(this.rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }), 10_000, "Codex did not report plan limits");
            if (revision !== this.limitUpdates.revision || read < this.limitUpdates.acceptedRead) return;
            const parsed = parseCodexRateLimits(report, { at, accountId: this.t.accountId ?? "default" });
            if (parsed) {
                this.limitUpdates.acceptedRead = read;
                // A read is all of the account's limits.
                this.noteLimits(parsed.limits, parsed.partial, !parsed.partial);
            }
        } catch {
            // Older CLIs may only push updates, or have no limits to report.
        }
    }

    protected noteLimits(limits: PlanLimits, partial: boolean, full = false) {
        this.limits = mergeLimits(this.limits, limits, partial, full);
        this.cliSession.limits?.(limits, partial, full);
    }

    protected fail(error: any, fallback: string) {
        this.failure = redact(String(error?.message ?? fallback));
        if (error?.codexErrorInfo !== "usageLimitExceeded" || this.limitHit) return;
        this.limitHit = true;
        this.limitUpdates.revision++;
        this.noteLimits(limitStopReport(this.def.id, this.t.accountId ?? "default"), true);
    }

    /**
     * Cavvy's skills registered (skills/extraRoots/set), then all the
     * skills Codex has; Codex's own are listed for the menus. Undefined when
     * this Codex can't take them (they're pasted in instead).
     */
    protected async nativeSkills(t: BackendTurn): Promise<CodexSkill[] | undefined> {
        // A project's own skills only where the user trusted it (the session's list may come from implicit trust): those are pasted in.
        const folder = skillFolder((t.skills ?? []).filter((s) => t.trusted || s.source !== "project"));
        try {
            // Every turn, an empty list too: Cavvy's skills are the session's as they are now.
            await withTimeout(this.rpc.request("skills/extraRoots/set", { extraRoots: folder ? [join(folder, "skills")] : [] }, t.signal), 10_000, "Codex didn't answer skills/extraRoots/set");
            const r: any = await withTimeout(this.rpc.request("skills/list", { cwds: [t.cwd] }, t.signal), 10_000, "Codex didn't answer skills/list");
            const listed: CodexSkill[] = (Array.isArray(r?.data) ? r.data : []).flatMap((e: any) => (Array.isArray(e?.skills) ? e.skills : [])).filter((x: any) => typeof x?.name === "string" && typeof x?.path === "string");
            const { skills, own } = codexSkills(listed, t.skills ?? [], folder);
            this.sink.emit({ type: "cli_commands", provider: this.def.id, names: own.map((n) => n.toLowerCase()) });
            return skills;
        } catch (e) {
            if (t.signal.aborted || this.aborted) throw e;
            return t.skills?.length ? undefined : [];
        }
    }

    protected input(text: string, images: BackendTurn["images"]): unknown[] {
        const out: unknown[] = [];
        if (text) out.push({ type: "text", text, text_elements: [] });
        for (const i of images) out.push({ type: "image", url: `data:${i.mediaType};base64,${i.data}` });
        return out;
    }

    /** Stop the running turn: the main thread's, or one sub-agent's. */
    protected interrupt(sub?: { thread: string; turnId?: string }) {
        const [threadId, turnId] = sub ? [sub.thread, sub.turnId] : [this.threadId, this.turnId];
        if (threadId && turnId) void this.sendInterrupt(threadId, turnId);
    }

    /**
     * turn/interrupt for a turn. Codex answers turn/start a few ms before the turn is active, and says "no active turn
     * to interrupt" in between (seen with 0.163, #439): that turn's interrupt goes again as its turn/started comes (at
     * once if it came meanwhile), at most INTERRUPT_RETRIES times, and never for one that has ended. Never fails.
     */
    protected async sendInterrupt(threadId: string, turnId: string): Promise<void> {
        const key = `${threadId}/${turnId}`;
        try {
            await this.rpc.request("turn/interrupt", { threadId, turnId });
            this.interruptRetries.delete(key);
        } catch (e) {
            if (!NO_ACTIVE_TURN.test((e as Error)?.message ?? "") || this.turnStates.get(key) === "ended" || this.rpc.closed) return void this.interruptRetries.delete(key);
            const left = this.interruptRetries.get(key) ?? INTERRUPT_RETRIES;
            if (left <= 0) return void this.interruptRetries.delete(key);
            this.interruptRetries.set(key, left - 1);
            liveDebug("codex", "interrupt before the turn was active: again once it is", { thread: threadId, turn: turnId, started: this.turnStates.get(key) === "active" });
            // Started meanwhile (its turn/started overtook the answer): again now.
            if (this.turnStates.get(key) === "active") await this.sendInterrupt(threadId, turnId);
        }
    }

    /** Codex said a turn started or ended (any thread's): an interrupt it refused before the turn was active goes again now. */
    protected turnState(threadId: string | undefined, turnId: unknown, state: "active" | "ended") {
        if (!threadId || typeof turnId !== "string") return;
        const key = `${threadId}/${turnId}`;
        this.turnStates.delete(key);
        this.turnStates.set(key, state);
        if (this.turnStates.size > 128) this.turnStates.delete(this.turnStates.keys().next().value!);
        if (state === "ended") return void this.interruptRetries.delete(key);
        if (this.interruptRetries.has(key)) void this.sendInterrupt(threadId, turnId);
    }

    /** Start something that ends with turn/completed (or thread/compacted), and wait for that. */
    protected async waitFor(start: () => Promise<void>) {
        const done = new Promise<void>((resolve) => (this.turnDone = resolve));
        this.status = undefined;
        await start();
        // Interrupted while the turn was being started.
        if (this.aborted && this.turnId) this.interrupt();
        // The mode changed while it was being started (modeChanged had no turn to stop yet).
        else this.restartIfStale();
        await Promise.race([done, this.rpc.done]);
        this.turnDone = undefined;
        if (this.questions.size && this.status === "completed" && !this.aborted) await this.finishQuestions();
        // A command's PostToolUse hooks finish before the turn does (Codex can end it right after the command).
        if (this.hookRuns.size) await Promise.allSettled([...this.hookRuns]);
        this.adopted = false;
        if (!this.status && !this.aborted && !this.failure) this.failure = `Codex stopped before the turn finished${cliMessage(this.rpc.proc.stderr()) ? `: ${cliMessage(this.rpc.proc.stderr())}` : ""}`;
    }

    protected onNotification(method: string, p: any) {
        const thread = typeof p?.threadId === "string" ? p.threadId : undefined;
        if (method === "hook/completed" && this.nativeHooks && codexHookFailed(p)) {
            // Codex goes on with a call whose hook didn't run: the turn stops instead.
            this.sink.emit({ type: "notice", level: "error", message: "Your PreToolUse hooks couldn't run for a Codex tool call, so the turn was stopped." });
            this.interrupt(this.origin(p));
        }
        if (method === "thread/started" && typeof p?.thread?.id === "string" && typeof p.thread.model === "string") this.threadModels.set(p.thread.id, p.thread.model);
        const modelThread = thread ?? this.threadId;
        if (method === "model/rerouted" && typeof p?.toModel === "string" && modelThread) {
            const turn = typeof p.turnId === "string" ? p.turnId : this.turnId;
            if (turn) this.turnModels.set(`${modelThread}/${turn}`, p.toModel);
        }
        if (method === "turn/started" || method === "turn/completed") this.turnState(thread ?? this.threadId, p?.turn?.id, method === "turn/started" ? "active" : "ended");
        if (method === "turn/started" && typeof p.turn?.id === "string") {
            this.turnsSeen.add(p.turn.id);
            const model = modelThread && this.threadModels.get(modelThread);
            const key = `${modelThread}/${p.turn.id}`;
            if (model && !this.turnModels.has(key)) this.turnModels.set(key, model);
        }
        if (method === "thread/tokenUsage/updated") return this.onUsage(p, thread);
        // Codex streams its sub-agents' threads (and its reviewer's) on the same connection. Its
        // reviewer's verdicts are about any thread's action; everything else is that thread's own.
        if (thread && this.threadId && thread !== this.threadId && !ANY_THREAD.has(method)) return this.onSubThread(method, p, thread);
        switch (method) {
            case "turn/started":
                this.retries = 1;
                this.sink.emit({ type: "request_start" });
                // One Codex started itself, for the goal (it may start as the last ends, before that end is taken in).
                if (typeof p.turn?.id === "string" && p.turn.id !== this.turnId) {
                    this.startedTurns.push(p.turn.id);
                    if (this.startedTurns.length > 16) this.startedTurns.shift();
                    // Codex's own runs under the thread's policy; while a turn/start is on its way, it may be that one
                    // (known by its answer). One under a policy other than the mode's is stopped at once, before it
                    // does anything (not when it's adopted), and the goal goes on under the mode.
                    this.running.set(p.turn.id, this.starting ? undefined : this.threadMode);
                    this.stopStale();
                    this.goalWake?.();
                }
                break;
            case "thread/goal/updated":
                this.setGoal(p.goal);
                break;
            case "thread/goal/cleared":
                this.setGoal(null);
                break;
            case "item/agentMessage/delta":
                if (p.delta && !this.asyncMessages.has(p.itemId)) {
                    this.streamed.add(p.itemId);
                    this.sink.emit({ type: "text", text: p.delta });
                }
                break;
            case "item/reasoning/summaryTextDelta":
            case "item/reasoning/textDelta":
                if (p.delta) this.sink.emit({ type: "thinking", text: p.delta });
                break;
            case "item/reasoning/summaryPartAdded":
                this.sink.emit({ type: "thinking", text: "\n\n" });
                break;
            case "item/commandExecution/outputDelta":
                if (p.delta) this.sink.emit({ type: "tool_progress", id: p.itemId, text: p.delta });
                break;
            case "item/fileChange/patchUpdated":
                this.patchUpdated(p);
                break;
            case "item/started":
                if (p.item?.type === "plan") return this.planStarted(p.item, p.turnId);
                if (p.item?.type === "userMessage") this.steerTaken(p.item);
                this.onItemStarted(p.item ?? {});
                break;
            case "item/completed":
                if (p.item?.type === "plan") return this.planPresented(p.item, p.turnId);
                if (p.item?.type === "userMessage") this.steerTaken(p.item);
                this.onItemCompleted(p.item ?? {}, p.turnId);
                break;
            case "turn/completed":
                // What was steered into it that it never took goes with the next turn.
                if (typeof p.turn?.id === "string") this.steersDropped(p.turn.id);
                if (typeof p.turn?.id === "string") this.running.delete(p.turn.id);
                if (typeof p.turn?.id === "string") this.completedTurns.set(p.turn.id, { status: typeof p.turn.status === "string" ? p.turn.status : "completed", ...(p.turn.status === "failed" ? { error: p.turn.error } : {}) });
                if (p.turn?.id && this.turnId && p.turn.id !== this.turnId) break;
                this.status = p.turn?.status;
                if (p.turn?.status === "failed") this.fail(p.turn?.error, "Codex reported a failed turn");
                this.turnDone?.();
                break;
            case "thread/compacted":
                this.sink.emit({ type: "notice", level: "info", message: "Codex compacted its context.", data: { compacted: true } });
                // One Cavvy asked for (compact) runs the hooks itself.
                if (!this.compacting && this.hooked("PostCompact")) void this.cliSession.hooks!("PostCompact", { trigger: "auto", compact_summary: "" });
                this.status ??= "completed";
                this.turnDone?.();
                break;
            case "error":
                if (p.willRetry) this.sink.emit({ type: "retry", attempt: (this.retries = codexAttempt(p.error) ?? this.retries), delayMs: 0, reason: redact(codexRetryReason(p.error)) });
                else this.fail(p.error, "Codex reported an error");
                break;
            case "warning":
            case "configWarning":
            case "deprecationNotice": {
                const msg = codexWarning(p);
                if (msg) this.sink.emit({ type: "notice", level: "info", message: `Codex: ${msg}`, data: cliNotice(this.def.id, "info", msg) });
                break;
            }
            case "item/autoApprovalReview/completed": {
                if (p.review?.status === "approved") {
                    // Without an item id there is no command block to attach the verdict to.
                    if (typeof p.targetItemId !== "string" || !p.targetItemId) break;
                    // Redacted before it's trimmed: a secret can end in a space.
                    const reason = `Codex's reviewer (risk: ${redact(String(p.review.riskLevel ?? "unknown"))}): ${redact(String(p.review.rationale ?? "No reason supplied.")).trim()}`;
                    const open = this.items.get(p.targetItemId);
                    if (open) this.emitApproval(p.targetItemId, reason, open.sub);
                    else {
                        // Its item has ended (the block takes it now), or hasn't started (it waits for the block).
                        this.emitApproval(p.targetItemId, reason, this.subs.get(p.threadId));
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
                this.sink.emit({ type: "notice", level: "warn", message: redact(`${verdict} ${what}${why ? `: ${why}` : "."}`) });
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
                this.sink.emit({ type: "notice", level: "warn", message: redact(`Codex's reviewer: ${msg}`) });
                break;
            }
            case "model/rerouted":
                this.sink.emit({ type: "notice", level: "info", message: `Codex switched models: ${String(p.reason ?? p.toModel ?? "").trim() || "rerouted"}` });
                break;
            case "account/rateLimits/updated": {
                this.limitUpdates.revision++;
                const parsed = parseCodexRateLimits(p, { update: true, accountId: this.t.accountId ?? "default" });
                if (parsed) this.noteLimits(parsed.limits, parsed.partial);
                const reached = codexReachedType(p.rateLimits);
                if (reached && !this.limitNoted) {
                    this.limitNoted = true;
                    // On credits it isn't a stop: the turn goes on, and it costs.
                    const credits = creditsNote(this.limits);
                    this.sink.emit({ type: "notice", level: "warn", message: `${limitAccountLabel(this.def.id, this.t.accountId)}: usage limit reached (${reached})${credits}. ${resetSentence(this.limits?.resetsAt, "Codex")}`, data: { source: this.def.id, limit: limitNotice(this.def.id, this.t.accountId, this.limits, { credits: Boolean(credits) }) } });
                }
                break;
            }
        }
    }

    protected emitApproval(id: string, reason: string, sub?: SubAgent) {
        const e: AgentEvent = { type: "tool_approved", id, reason, sandboxed: false };
        if (sub) this.subEmit(sub, e);
        else this.sink.emit(e);
    }

    /**
     * A thread's token usage. Codex reports a thread's running total and
     * its last response's, and reports them again without new spend (on
     * thread/resume, with the earlier turn's id; when a compaction starts;
     * seen with 0.163): a report counts only when the total moved, or, the
     * thread's first here, when it's for a turn that started on this
     * connection. A sub-agent's spend counts too, but not toward the main
     * thread's context.
     */
    protected onUsage(p: any, thread: string | undefined) {
        const u = p.tokenUsage ?? {};
        const key = thread ?? this.threadId ?? "";
        const total = tokens(u.total);
        const last = tokens(u.last);
        const before = this.totals.get(key);
        if (total) this.totals.set(key, total);
        let spent: Tokens | undefined;
        if (before && total) {
            if (TOKEN_FIELDS.every((k) => total[k] === before[k])) return;
            spent = minus(total, before) ?? last;
        } else {
            if (typeof p.turnId === "string" && !this.turnsSeen.has(p.turnId)) return;
            spent = last;
        }
        if (!spent) return;
        const model = this.turnModels.get(`${key}/${p.turnId}`) ?? this.threadModels.get(key);
        const usage: Usage = {
            inputTokens: Math.max(0, spent.inputTokens - spent.cachedInputTokens),
            outputTokens: spent.outputTokens,
            cacheReadTokens: spent.cachedInputTokens,
            cacheWriteTokens: spent.cacheWriteInputTokens,
            reasoningTokens: spent.reasoningOutputTokens,
            // A ChatGPT plan isn't billed per token; with an API key the price isn't known here.
            cost: this.billedToPlan ? 0 : undefined,
            billing: this.billedToPlan ? "plan" : "api",
            resolvedModel: model ? `${this.def.id}:${model}` : undefined,
        };
        const main = !thread || !this.threadId || thread === this.threadId;
        if (main) {
            const context = last ? last.inputTokens + last.outputTokens : undefined;
            this.cliSession.usage(usage, { contextTokens: context, contextWindow: typeof u.modelContextWindow === "number" ? u.modelContextWindow : undefined });
            return;
        }
        this.cliSession.usage(usage, {});
        // Counted above: what the sub-agent's chip shows (kept until it's known whose thread this is).
        const shown: AgentEvent = { type: "usage", usage, cost: { usd: 0, estimated: true, unknown: !this.billedToPlan }, contextTokens: 0, displayOnly: true };
        const sub = this.subs.get(thread!);
        if (sub) this.subEmit(sub, shown);
        else this.keep(thread!, SHOWN_USAGE, shown);
    }

    /** What one of Codex's sub-agents' threads (or a thread not known yet) says. */
    protected onSubThread(method: string, p: any, thread: string) {
        const sub = this.subs.get(thread);
        if (!sub) {
            // Not known as a sub-agent (yet): kept a while, in case a spawn names it; a reviewer's never shows.
            if (SHOWN_FROM_SUBAGENTS.has(method)) this.keep(thread, method, p);
            // One of an earlier turn's, set going again under a policy from before the mode got stricter: stopped now, not once it's named.
            if (method === "turn/completed") this.unnamedTurns.delete(thread);
            if (method === "turn/started" && typeof p.turn?.id === "string" && this.subModes.has(thread)) {
                this.noteSubMode(thread);
                this.unnamedTurns.set(thread, p.turn.id);
                if (this.subStale(thread)) void this.sendInterrupt(thread, p.turn.id);
            }
            return;
        }
        switch (method) {
            case SHOWN_USAGE:
                this.subEmit(sub, p);
                break;
            case "turn/started":
                sub.turnId = typeof p.turn?.id === "string" ? p.turn.id : sub.turnId;
                if (!sub.nested) this.subEmit(sub, { type: "request_start" });
                // Messaged again under a policy from before the mode got stricter: stopped before it does anything.
                this.noteSubMode(thread);
                this.stopStaleSubs();
                break;
            case "item/started":
                this.onItemStarted(p.item ?? {}, sub);
                break;
            case "item/completed":
                this.onItemCompleted(p.item ?? {}, p.turnId, sub);
                break;
            case "item/commandExecution/outputDelta":
                if (p.delta) this.subEmit(sub, { type: "tool_progress", id: String(p.itemId ?? ""), text: p.delta });
                break;
            case "item/fileChange/patchUpdated":
                this.patchUpdated(p);
                break;
            case "turn/completed": {
                if (p.turn?.id && sub.turnId && p.turn.id !== sub.turnId) break;
                const status = p.turn?.status;
                // It finished before the stop for the mode reached it.
                if (status !== "interrupted") this.subsStopped.delete(thread);
                this.endSubTurn(sub, status === "completed" ? "done" : status === "interrupted" ? "aborted" : "error", typeof p.turn?.id === "string" ? p.turn.id : undefined);
                break;
            }
            case "error":
                if (!p.willRetry) this.subEmit(sub, { type: "notice", level: "error", message: redact(String(p.error?.message ?? "Codex reported an error")) });
                break;
            case "warning":
            case "configWarning": {
                const msg = codexWarning(p);
                if (msg) this.subEmit(sub, { type: "notice", level: "info", message: `Codex: ${msg}`, data: cliNotice(this.def.id, "info", msg) });
                break;
            }
        }
    }

    /** An event of a thread not known as a sub-agent's yet, for when it is. */
    protected keep(thread: string, method: string, p: unknown) {
        const q = this.unclaimed.get(thread) ?? [];
        if (!this.unclaimed.has(thread) && this.unclaimed.size >= 50) return;
        if (q.length < 500) q.push([method, p]);
        this.unclaimed.set(thread, q);
    }

    /** A file change's patch as Codex streams it: what its approval is checked against. */
    protected patchUpdated(p: any) {
        const open = this.items.get(String(p.itemId ?? ""));
        if (open && Array.isArray(p.changes)) open.changes = fileChanges(p);
    }

    protected subEmit(sub: SubAgent, e: AgentEvent) {
        this.sink.emit({ type: "subagent", parentId: sub.call, label: sub.label, event: e });
    }

    /** A sub-agent's turn is over: what it answered is its report, and its chip says how it ended. */
    protected endSubTurn(sub: SubAgent, reason: TurnEndReason, turnId = sub.turnId) {
        for (const [id, it] of this.items) if (it.sub === sub) this.endItem(id, it, reason === "done" ? "Codex didn't say how this ended." : "Stopped with the sub-agent.", true);
        const said = turnId !== undefined && sub.answer.turn === turnId ? answerOf(sub.answer) : "";
        sub.turnId = undefined;
        if (sub.nested) return;
        if (reason === "done" && this.hooked("SubagentStop") && !this.nativeHooks) {
            const thread = [...this.subs].find(([, s]) => s === sub)?.[0];
            void this.cliSession.hooks!("SubagentStop", { agent_id: thread, agent_type: "codex", description: sub.label, stop_hook_active: false, last_assistant_message: said });
        }
        if (said.trim()) this.subEmit(sub, { type: "text", text: said });
        this.subEmit(sub, { type: "turn_end", reason });
    }

    /** The threads a spawn started are sub-agents, shown under the call (a sub-agent's own, under its): what they did so far shows now. */
    protected claimThreads(threads: unknown, call: string, label: string, from?: SubAgent) {
        for (const thread of Array.isArray(threads) ? threads : []) {
            if (typeof thread !== "string" || thread === this.threadId || this.subs.has(thread)) continue;
            if (!from) {
                this.labels.delete(thread);
                this.labels.set(thread, label);
                if (this.labels.size > 200) this.labels.delete(this.labels.keys().next().value!);
            }
            this.subs.set(thread, from ? { call: from.call, label: from.label, nested: true, answer: { parts: [], last: "" } } : { call, label, nested: false, answer: { parts: [], last: "" } });
            this.noteSubMode(thread);
            this.unnamedTurns.delete(thread);
            const early = this.unclaimed.get(thread) ?? [];
            this.unclaimed.delete(thread);
            for (const [method, p] of early) this.onSubThread(method, p, thread);
        }
    }

    /** Threads named that aren't known here as sub-agents (nor the main thread). */
    protected unknownThreads(threads: unknown): string[] {
        return (Array.isArray(threads) ? threads : []).filter((t): t is string => typeof t === "string" && t !== this.threadId && !this.subs.has(t));
    }

    protected onItemStarted(item: any, sub?: SubAgent) {
        const id = String(item.id ?? "");
        // Async messages carry the complete text (and any choices) at completion.
        if (!sub && item.type === "agentMessage" && item.delivery === "async") this.asyncMessages.add(id);
        let open: OpenItem | undefined;
        switch (item.type) {
            case "commandExecution": {
                const { command } = shownCommand(item, this.t.cwd);
                open = { name: "Bash", input: { command }, title: commandTitle(command), started: Date.now() };
                break;
            }
            case "fileChange": {
                const changes = fileChanges(item);
                const first = changes[0];
                const name = changes.length && changes.every((c) => c.kind === "add") ? "Write" : "Edit";
                const what = first ? (first.movePath ? `${first.path} → ${first.movePath}` : first.path) : "";
                open = { name, input: { file_path: first?.path ?? "" }, title: `${name}(${what}${changes.length > 1 ? ` +${changes.length - 1} more` : ""})`, started: Date.now(), changes };
                break;
            }
            case "mcpToolCall": {
                const name = `mcp__${String(item.server ?? "")}__${String(item.tool ?? "")}`;
                const input = item.arguments && typeof item.arguments === "object" ? item.arguments : {};
                open = { name, input, title: `${String(item.server ?? "")} - ${String(item.tool ?? "")} (MCP)`, started: Date.now(), mcp: { server: String(item.server ?? ""), tool: String(item.tool ?? "") } };
                break;
            }
            case "webSearch": {
                // Its query usually comes only when it's done (item/completed).
                const query = webQuery(item);
                open = { name: "WebSearch", input: { query }, title: `WebSearch(${query})`, started: Date.now() };
                break;
            }
            case "sleep": {
                // It rests between checks (a persistent turn's), for as long as this unless something wakes it.
                const ms = Number(item.durationMs) || 0;
                open = { name: "Sleep", input: { duration_ms: ms }, title: `Wait(${turnDuration(ms)})`, started: Date.now() };
                break;
            }
            case "collabAgentToolCall": {
                if (item.tool === "spawnAgent") {
                    // A sub-agent of Codex's own: shown as one, with its thread's work under it.
                    const prompt = typeof item.prompt === "string" ? item.prompt : "";
                    const label = subAgentLabel(prompt);
                    open = { name: "Task", input: { description: label, prompt }, title: `Task(${label})`, started: Date.now() };
                } else if (RUNS_SUBAGENT.has(String(item.tool)) && this.unknownThreads(item.receiverThreadIds).length) {
                    // One from an earlier turn, set going again (resumed, or messaged): shown as a sub-agent, as a spawn is.
                    const prompt = typeof item.prompt === "string" ? item.prompt : "";
                    const label = this.labels.get(this.unknownThreads(item.receiverThreadIds)[0]!) ?? subAgentLabel(prompt);
                    open = { name: "Task", input: { description: label, prompt }, title: `Task(${label})`, started: Date.now() };
                } else open = { name: String(item.tool ?? item.type), input: {}, title: COLLAB_TITLES[String(item.tool)] ?? String(item.tool ?? item.type), started: Date.now() };
                break;
            }
            case "subAgentActivity":
                return this.subAgentActivity(item, sub);
            case "dynamicToolCall":
            case "imageView":
            case "imageGeneration": {
                const name = String(item.tool ?? item.type);
                open = { name, input: item.arguments && typeof item.arguments === "object" ? item.arguments : {}, title: name, started: Date.now() };
                break;
            }
        }
        if (!open || !id) return;
        open.sub = sub;
        this.items.set(id, open);
        // A change of several files: every one it writes (renames' both ends), for where the turn worked (agent.ts editedBy).
        const e: AgentEvent = { type: "tool_start", call: { type: "tool_call", id, name: open.name, input: open.input }, title: open.title, ...(open.changes && writtenPaths(open.changes).length > 1 ? { files: writtenPaths(open.changes) } : {}) };
        if (sub) this.subEmit(sub, e);
        else this.sink.emit(e);
        const approval = this.pendingApprovals.get(id);
        if (approval) this.emitApproval(id, approval, sub);
        this.pendingApprovals.delete(id);
    }

    /** What the user answered: Codex has no call for its questions, so the chat's row is a notice. */
    private showAnswer(a: AnsweredQuestion, sub?: SubAgent) {
        const row: AgentEvent = { type: "notice", level: "info", message: `You answered: ${answeredDisplay([a]).summary}`, data: { answered: a } };
        if (sub) return this.subEmit(sub, row);
        this.sink.emit(row);
        this.noteAsking();
    }

    /** Lists its question among the turn's actions: when it asks, and when it's answered, as what joined the turn between them took the first (progress). */
    private noteAsking() {
        const { actions } = this.output();
        if (!actions.includes(ASKED)) actions.push(ASKED);
    }

    /** An async question is already acknowledged by Codex. Its answer is new user input, not an RPC response. */
    protected askAsync(item: any, _turn?: string): boolean {
        const { sink, signal } = this.t;
        const ask = sink.askWhileWorking;
        if (!ask || signal.aborted || !Array.isArray(item.questions) || !item.questions.length) return false;
        // Codex's own turns (a goal's) go on without the user: what they ask is text, not a card the next one waits for.
        // A goal's first turn runs with it still paused.
        if (this.adopted || this.goal?.status === "active" || this.goal?.status === "paused") return false;
        const questions: BackendQuestion[] = [];
        for (const q of item.questions) {
            if (typeof q?.title !== "string" || !q.title.trim()) return false;
            const options = Array.isArray(q.options) ? q.options.filter((o: unknown) => typeof o === "string").map((label: string) => ({ label })) : [];
            questions.push({ question: q.title, options });
        }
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
                if (signal.aborted || this.aborted || this.status === "failed") {
                    sink.emit({ type: "notice", level: "warn", message: "Codex didn’t receive your answer." });
                    return;
                }
                this.unsteered.push({ text, images: [], documents: [] });
            };
            if (!this.turnId || this.status !== undefined) return dropped();
            const sent = this.steerTurn(this.turnId, this.input(text, []), text, { dropped });
            this.steering = this.steering.then(() => sent).then(() => {});
        };
        const pending = run().catch(() => {
            if (!signal.aborted) sink.emit({ type: "notice", level: "warn", message: "Couldn’t send your answer." });
        }).finally(() => this.questions.delete(work));
        this.questions.set(work, pending);
        this.noteAsking();
        return true;
    }

    /** Work and questions run concurrently. Only wait once Codex has finished its work. */
    protected async finishQuestions() {
        for (const work of this.questions.keys()) work.abort();
        await Promise.all(this.questions.values());
    }

    protected clearQuestions() {
        this.questions.clear();
        this.asyncMessages.clear();
    }

    protected onItemCompleted(item: any, turn: string | undefined, sub?: SubAgent) {
        const id = String(item.id ?? "");
        if (item.type === "agentMessage") {
            if (!sub) this.asyncMessages.delete(id);
            if (!sub && item.delivery === "async" && this.askAsync(item, turn)) return;
            const text = String(item.text ?? "");
            if (!text.trim()) return;
            // A sub-agent's answer is its report, when its turn ends; what it says on the way isn't the main agent's.
            noteMessage(sub ? sub.answer : this.output().answer, turn, item.phase, text);
            if (sub) return;
            if (!this.streamed.has(id)) this.sink.emit({ type: "text", text });
            this.output().texts.push(text);
            this.sink.emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }], provider: this.def.id, model: this.t.model.id } });
            return;
        }
        if (item.type === "contextCompaction") {
            if (!sub) this.sink.emit({ type: "notice", level: "info", message: "Codex compacted its context.", data: { compacted: true } });
            return;
        }
        if (item.type === "subAgentActivity") {
            this.subAgentActivity(item, sub);
            return;
        }
        const open = this.items.get(id);
        if (!open) return;
        const failed = item.status === "failed" || item.status === "declined";
        switch (item.type) {
            case "commandExecution": {
                const out = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
                const code = typeof item.exitCode === "number" ? item.exitCode : undefined;
                const content = item.status === "declined" ? this.takeRefusal(id, "The command was declined.") : `${out}${code !== undefined && code !== 0 ? `${out ? "\n" : ""}Exit code ${code}` : ""}` || "(no output)";
                this.endItem(id, open, content, failed || (code !== undefined && code !== 0), undefined, false, item.status !== "declined");
                break;
            }
            case "fileChange": {
                const changes = open.changes ?? fileChanges(item);
                const content = item.status === "declined" ? this.takeRefusal(id, "The change was declined.") : failed ? "The change was not applied." : `Changed ${changes.length} file${changes.length === 1 ? "" : "s"}: ${changes.map((c) => c.path).join(", ")}`;
                const body = changes.map((c) => `${c.kind} ${c.path}\n${c.diff}`).join("\n").slice(0, 20_000);
                this.endItem(id, open, content, failed, failed ? undefined : { summary: `Changed ${changes.length} file${changes.length === 1 ? "" : "s"}`, body }, false, item.status !== "declined");
                if (!failed && !sub) this.diagnose(changes);
                break;
            }
            case "mcpToolCall": {
                const refused = this.refusals.has(id) && (failed || Boolean(item.error));
                const content = refused ? this.takeRefusal(id, "") : item.error?.message ? String(item.error.message) : mcpText(item.result);
                this.refusals.delete(id);
                this.endItem(id, open, content, Boolean(item.error) || failed, undefined, false, !refused);
                break;
            }
            case "webSearch": {
                const query = webQuery(item) || String(open.input.query ?? "");
                const retitled = query !== open.input.query;
                if (retitled) Object.assign(open, { input: { query }, title: `WebSearch(${query})` });
                this.endItem(id, open, failed ? "Failed" : "Done", failed, undefined, retitled);
                break;
            }
            case "collabAgentToolCall": {
                const threads = item.receiverThreadIds;
                if (item.tool === "spawnAgent") {
                    // The call ends first: what its sub-agent did before Codex said whose it was (even all of it) comes after.
                    this.endItem(id, open, failed ? "Codex couldn't start the sub-agent." : "The sub-agent started; what it does shows under it.", failed);
                    if (!failed) {
                        this.claimThreads(threads, id, String(open.input.description ?? "sub-agent"), sub);
                        if (!sub && this.hooked("SubagentStart") && !this.nativeHooks) for (const thread of Array.isArray(threads) ? threads : []) void this.cliSession.hooks!("SubagentStart", { agent_id: String(thread), agent_type: "codex", description: String(open.input.description ?? "") });
                    }
                    break;
                }
                // What the sub-agents it waited on (or messaged) last said.
                const states = item.agentsStates && typeof item.agentsStates === "object" ? Object.entries<any>(item.agentsStates) : [];
                const said = states.map(([thread, st]) => `${this.subs.get(thread)?.label ?? this.labels.get(thread) ?? "Sub-agent"}: ${String(st?.status ?? "unknown")}${typeof st?.message === "string" && st.message.trim() ? `\n${st.message}` : ""}`).join("\n\n");
                this.endItem(id, open, said || (failed ? "Failed" : "Done"), failed);
                // A sub-agent of an earlier turn set going again: what it does shows under this call.
                const unknown = RUNS_SUBAGENT.has(String(item.tool)) && !failed ? this.unknownThreads(threads) : [];
                for (const thread of unknown) this.claimThreads([thread], id, open.name === "Task" ? String(open.input.description ?? "") : (this.labels.get(thread) ?? "Codex sub-agent"), sub);
                break;
            }
            default:
                this.endItem(id, open, failed ? "Failed" : "Done", failed);
        }
    }

    /**
     * Codex's newer sub-agents (multi_agent_v2) are announced by an item of
     * their own naming the thread, not by a spawn call: one that starts
     * shows as a sub-agent, as a spawn does. Its later activity (messaged,
     * finished) shows in its own thread's events.
     */
    protected subAgentActivity(item: any, sub?: SubAgent) {
        const id = String(item.id ?? "");
        const thread = typeof item.agentThreadId === "string" ? item.agentThreadId : "";
        // Started, or one of an earlier turn's messaged again (unknown here).
        if ((item.kind !== "started" && item.kind !== "interacted") || !id || !thread || thread === this.threadId || this.subs.has(thread)) return;
        const name = typeof item.agentPath === "string" ? (item.agentPath.split("/").filter(Boolean).pop() ?? "") : "";
        const label = this.labels.get(thread) ?? subAgentLabel(name.replace(/[_-]+/g, " "));
        const open: OpenItem = { name: "Task", input: { description: label, prompt: "" }, title: `Task(${label})`, started: Date.now(), sub };
        // A change of several files: every one it writes (renames' both ends), for where the turn worked (agent.ts editedBy).
        const e: AgentEvent = { type: "tool_start", call: { type: "tool_call", id, name: open.name, input: open.input }, title: open.title, ...(open.changes && writtenPaths(open.changes).length > 1 ? { files: writtenPaths(open.changes) } : {}) };
        if (sub) this.subEmit(sub, e);
        else this.sink.emit(e);
        // Over at once, as a spawn call is; then what its sub-agent did shows under it.
        this.endItem(id, open, item.kind === "started" ? "The sub-agent started; what it does shows under it." : "Codex went back to the sub-agent; what it does shows under it.", false);
        this.claimThreads([thread], id, label, sub);
    }

    protected takeRefusal(id: string, fallback: string): string {
        const r = this.refusals.get(id) ?? fallback;
        this.refusals.delete(id);
        return r;
    }

    /** An item is over. One whose input was only known at its end (a web search's query) says its title again. */
    protected endItem(id: string, open: OpenItem, content: string, isError: boolean, display?: { summary?: string; body?: string }, retitled = false, ran = true) {
        this.items.delete(id);
        const e: AgentEvent = { type: "tool_end", call: { type: "tool_call", id, name: open.name, input: open.input }, result: { content, isError, display }, durationMs: Date.now() - open.started, ...(retitled ? { title: open.title } : {}) };
        if (open.sub) return this.subEmit(open.sub, e);
        this.output().actions.push(open.title);
        this.sink.emit(e);
        if (ran) {
            const run = this.postToolUse(id, open, content, isError, e.durationMs).finally(() => this.hookRuns.delete(run));
            this.hookRuns.add(run);
        }
    }

    /** Cavvy has hooks for this event. */
    protected hooked(event: HookEvent): boolean {
        return Boolean(this.t.hooks?.[event]?.length && this.cliSession.hooks);
    }

    /** Codex took Cavvy's PreToolUse hook, trusted (an older Codex doesn't list hooks, or doesn't run them). */
    protected async hooksTaken(cwd: string): Promise<boolean> {
        try {
            if (codexHookTaken(await withTimeout(this.rpc.request("hooks/list", { cwds: [cwd] }), 20_000, "Codex didn't list its hooks"), this.nativeEvents)) return true;
        } catch (e) {
            if (this.aborted) throw e;
        }
        if (!saidNoNativeHooks) this.sink.emit({ type: "notice", level: "info", message: this.nativeEvents.includes("PreToolUse") ? `This Codex doesn't run ${APP_TITLE}'s hooks itself, so it asks about every command and your PreToolUse hooks see only those. Codex 0.160 or later runs them before every tool call.` : `This Codex doesn't run ${APP_TITLE}'s hooks itself, so your SubagentStart and SubagentStop hooks can't add context or keep a sub-agent going. Codex 0.160 or later can.` });
        saidNoNativeHooks = true;
        return false;
    }

    /** A call refused before Codex started it shows as one, with why: Codex reports no item for it. */
    protected refusedCall(id: string | undefined, call: { toolName: string; input: Record<string, unknown> }, reason: string, from?: Origin) {
        if (from && !from.sub) return;
        const c = { type: "tool_call" as const, id: id ?? `refused-${Date.now()}`, name: call.toolName, input: call.input };
        const target = call.toolName === "Bash" ? String(call.input.command ?? "") : String(call.input.file_path ?? "");
        const title = call.toolName === "Bash" ? commandTitle(target) : target ? `${call.toolName}(${target})` : call.toolName;
        for (const e of [{ type: "tool_start", call: c, title }, { type: "tool_end", call: c, result: { content: reason, isError: true }, durationMs: 0 }] as AgentEvent[]) {
            if (from?.sub) this.subEmit(from.sub, e);
            else this.sink.emit(e);
        }
    }

    /** The tool one of Codex's hooks calls. Hidden from the model (MCP Apps visibility), so only the hook calls it. */
    protected hookTool(event: CodexHookEvent): ServerTool {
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
                    this.sink.emit({ type: "notice", level: "warn", message: `${event} hooks couldn't run: ${redact((e as Error).message)}` });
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
    protected async nativeSubagent(event: "SubagentStart" | "SubagentStop", args: Record<string, unknown>, meta: Record<string, unknown>): Promise<string> {
        if (this.aborted) return "";
        const agentId = typeof args.agent_id === "string" ? args.agent_id : "";
        const description = this.subs.get(agentId)?.label ?? this.labels.get(agentId) ?? "";
        const said = typeof args.last_assistant_message === "string" ? args.last_assistant_message : "";
        const input = event === "SubagentStart" ? { agent_id: agentId, agent_type: "codex", description } : { agent_id: agentId, agent_type: "codex", description, stop_hook_active: args.stop_hook_active === true, last_assistant_message: said };
        const h = await this.cliSession.hooks!(event, input);
        if (h?.stop) {
            this.sink.emit({ type: "notice", level: "warn", message: `Stopped by a hook: ${h.stop}` });
            this.interrupt(this.origin({ threadId: meta.threadId }));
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
    protected async nativePreToolUse(args: Record<string, unknown>, meta: Record<string, unknown>): Promise<string> {
        if (this.aborted) return preToolUseAnswer({ deny: "Interrupted by user." });
        if (this.hooksItself(String(args.tool_name ?? ""))) return "";
        const from = this.origin({ threadId: meta.threadId });
        const agentLabel = from ? (from.sub?.label ?? "Codex sub-agent") : undefined;
        const id = typeof args.tool_use_id === "string" ? args.tool_use_id : undefined;
        const call = nativeCall(String(args.tool_name ?? ""), args.tool_input, this.t.cwd);
        const h = await this.cliSession.hooks!("PreToolUse", { tool_name: call.toolName, tool_input: call.input, ...(id ? { tool_use_id: id } : {}) });
        const context = h?.additionalContext;
        const deny = (reason: string) => {
            this.refusedCall(id, call, reason, from);
            return preToolUseAnswer({ deny: reason, context });
        };
        if (h?.stop) {
            this.sink.emit({ type: "notice", level: "warn", message: `Stopped by a hook: ${h.stop}` });
            this.interrupt(from);
            return deny(`Stopped by PreToolUse hook: ${h.stop}`);
        }
        if (h?.blocked) return deny(`Blocked by PreToolUse hook: ${h.blocked}`);
        if (h?.decision === "deny") return deny(`Denied by PreToolUse hook${h.reason ? `: ${h.reason}` : ""}`);
        const bypass = (this.turnMode ?? this.cliSession.mode()) === "bypassPermissions";
        const hookDecision = h?.decision === "allow" || h?.decision === "ask" ? h.decision : undefined;
        // Codex runs a rewrite in the call's place only where its input is Cavvy's (a command, an MCP call).
        const runnable = (input: Record<string, unknown>) => call.rewritable && (call.toolName !== "Bash" || typeof input.command === "string");
        if (h?.updatedInput && !runnable(h.updatedInput)) return deny(CANT_REWRITE_NATIVE);
        if (h?.updatedInput || hookDecision === "ask") {
            // A rewrite is checked as the call it now is, as one for Cavvy's own models is; a hook that
            // asks gets the user now, since Codex may not ask (bypass never does). Either way a PermissionRequest
            // hook may answer, and may rewrite it again: what it approved is what runs.
            const input = h?.updatedInput ?? call.input;
            const a = await this.cliSession.permission({ toolName: call.toolName, input, callId: id, hookDecision, hooksOnly: h?.updatedInput ? bypass : undefined, agentLabel, ...this.subAsk(from), ...this.ownMode() });
            if (!a.allow) {
                if (a.stop) this.interrupt(from);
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
    protected ownMode(): Pick<BackendPermission, "ownMode"> {
        return (this.turnMode ?? this.cliSession.mode()) === "auto" && !this.t.readOnly ? { ownMode: true } : {};
    }

    /**
     * What a request of one of Codex's sub-agents says besides its label. Here nothing: the process ends with the
     * turn, and its prompts with it. The live app-server's sub-agents go on past the turn (CodexLiveConnection).
     */
    protected subAsk(_from: Origin | undefined): Pick<BackendPermission, "background" | "signal"> {
        return {};
    }

    /**
     * A command or patch Codex asks about: PreToolUse hooks first. A deny
     * answers it; what they said otherwise goes with the ask. In bypass
     * mode Codex asks only so they see it, and the mode decides as before.
     */
    protected async ask(req: BackendPermission): Promise<PermissionAnswer> {
        if (!this.hooked("PreToolUse")) return this.cliSession.permission(req);
        // Codex ran them already, before the call: what they said of it goes with the ask.
        if (this.nativeHooks) {
            const said = req.callId ? this.hookAnswers.get(req.callId) : undefined;
            if (req.callId) this.hookAnswers.delete(req.callId);
            return this.cliSession.permission(said ? { ...req, hookDecision: said } : req);
        }
        const h = await this.cliSession.hooks!("PreToolUse", { tool_name: req.toolName, tool_input: req.input, ...(req.callId ? { tool_use_id: req.callId } : {}) });
        // continue: false first, so a deny that also says it ends the turn.
        if (h?.stop) return { allow: false, message: `Stopped by PreToolUse hook: ${h.stop}`, stop: true };
        if (h?.blocked) return { allow: false, message: `Blocked by PreToolUse hook: ${h.blocked}`, stop: false };
        if (h?.decision === "deny") return { allow: false, message: `Denied by PreToolUse hook${h.reason ? `: ${h.reason}` : ""}`, stop: false };
        if (h?.updatedInput) return { allow: false, message: CANT_REWRITE, stop: false };
        const hookDecision = h?.decision === "allow" || h?.decision === "ask" ? h.decision : undefined;
        return this.cliSession.permission({ ...req, hookDecision, hooksOnly: (this.turnMode ?? this.cliSession.mode()) === "bypassPermissions" });
    }

    /** Cavvy's Monitor, browser, worktree and session tools run the hooks themselves, as Monitor, BashOutput, KillShell, BrowserAct, EnterWorktree or SendToSession: Codex's run would be a second one. */
    protected hooksItself(toolName: string): boolean {
        const server = this.t?.orchestrator?.name;
        return (Boolean(server) && MONITOR_SERVER_TOOLS.some((t) => toolName === `mcp__${server}__${t}`)) || servedBrowserTool(server, toolName) || servedSimulatorTool(server, toolName) || servedComputerTool(server, toolName) || servedWorktreeTool(server, toolName) || servedSessionTool(server, toolName) || servedSuggestTool(server, toolName);
    }

    /** PostToolUse or PostToolUseFailure for a main-thread item that ran; what they say reaches Codex while it works. */
    protected async postToolUse(id: string, open: OpenItem, content: string, isError: boolean, durationMs: number) {
        const event: HookEvent = isError ? "PostToolUseFailure" : "PostToolUse";
        if (!this.hooked(event) || this.aborted || this.hooksItself(open.name)) return;
        const base = { tool_name: open.name, tool_input: open.input, tool_use_id: id, duration_ms: durationMs, ...(open.mcp ? { mcp_server: open.mcp.server } : {}) };
        const h = await this.cliSession.hooks!(event, isError ? { ...base, error: content.slice(0, 20_000), is_interrupt: false } : { ...base, tool_response: { content: content.slice(0, 20_000), is_error: false } });
        const notes = [h?.blocked ? `${event} hook feedback on ${open.title}:\n${h.blocked}` : "", h?.additionalContext ? `Context from a ${event} hook (${open.name}):\n${h.additionalContext}` : ""].filter(Boolean);
        if (notes.length) this.steer(`<system-reminder>\n${notes.join("\n\n")}\n</system-reminder>`);
        if (h?.stop) {
            this.sink.emit({ type: "notice", level: "warn", message: `Stopped by a hook: ${h.stop}` });
            this.interrupt();
        }
    }

    /** Build MCP overrides for every turn from CLI config/provenance, or return an error if unsafe to start. */
    protected async mcpOverrides(cwd: string, readOnly: boolean, reservedName?: string | string[]) {
        try {
            const r = codexMcpOverrides(await this.rpc.request("config/read", { cwd, includeLayers: true }), readOnly, reservedName);
            if (r.missingProvenance) this.sink.emit({ type: "notice", level: "warn", message: "Codex did not identify its config layers; all configured MCP servers are disabled for this turn, plugins included." });
            return r;
        } catch (e) {
            if (this.aborted) throw e;
            // Errors from the CLI can contain server secrets; never echo them.
            return "Codex didn't list its MCP servers safely, so this turn cannot run: unapproved servers could not be turned off.";
        }
    }

    /** Where a request comes from, when it isn't the main thread: one of Codex's sub-agents (or a thread not known as one). */
    protected origin(p: any): Origin | undefined {
        const thread = typeof p?.threadId === "string" ? p.threadId : undefined;
        if (!thread || !this.threadId || thread === this.threadId) return undefined;
        return { thread, turnId: typeof p.turnId === "string" ? p.turnId : this.subs.get(thread)?.turnId, sub: this.subs.get(thread) };
    }

    protected async onRequest(method: string, p: any): Promise<unknown> {
        const from = this.origin(p);
        // The prompt says when it's one of Codex's sub-agents asking.
        const agentLabel = from ? (from.sub?.label ?? "Codex sub-agent") : undefined;
        switch (method) {
            case "item/commandExecution/requestApproval": {
                const { command, dir } = shownCommand(p, this.t.cwd);
                const net = p.networkApprovalContext?.host ? ` It needs network access to ${String(p.networkApprovalContext.host)}.` : "";
                // Codex 0.162 asks about every command in untrusted mode, `cat` included. One that wants the
                // network says something. One in another folder is checked as `cd <folder> && …`, where it runs,
                // and only inside the workspace: a search there (`rg --hidden .`) reads what the checker can't see.
                const asksAlways = !net && insideWorkspace(dir, this.t.cwd, this.t.additionalDirectories) && codexPolicy(this.turnMode ?? this.cliSession.mode(), [], Boolean(this.t.readOnly)).approvalPolicy === "untrusted";
                const a = await this.ask({ toolName: "Bash", input: { command, description: typeof p.reason === "string" ? p.reason : undefined }, reason: `${typeof p.reason === "string" ? p.reason : ""}${net}`.trim() || undefined, asksAlways, agentLabel, ...this.subAsk(from), ...this.ownMode(), callId: typeof p.itemId === "string" ? p.itemId : undefined });
                return { decision: this.decision(a, p.itemId, from) };
            }
            case "item/fileChange/requestApproval": {
                const open = this.items.get(String(p.itemId ?? ""));
                // A sub-agent's change Codex asks about before saying whose thread it is: the change as it was announced.
                const changes = open?.changes ?? this.unclaimedChanges(p.threadId, p.itemId);
                if (!changes.length && typeof p.grantRoot === "string") {
                    const a = await this.cliSession.permission({ toolName: "Edit", input: { file_path: join(p.grantRoot, "*") }, title: `Write access to ${p.grantRoot}`, reason: p.reason ?? undefined, agentLabel, ...this.subAsk(from), ...this.ownMode() });
                    return { decision: this.decision(a, p.itemId, from) };
                }
                if (!changes.length) {
                    // Nothing to check against the rules (or to show): refused, not approved blind.
                    const a: PermissionAnswer = { allow: false, message: `${APP_TITLE} doesn't know which files this change writes, so it can't check it against your rules.`, stop: false };
                    this.sink.emit({ type: "notice", level: "warn", message: `Refused a change Codex asked about: ${a.message}` });
                    return { decision: this.decision(a, p.itemId, from) };
                }
                const first = changes[0];
                const name = changes.length && changes.every((c) => c.kind === "add") ? "Write" : "Edit";
                // Each file it writes, a rename's destination included, is checked against the rules.
                const others = writtenPaths(changes).slice(1);
                const a = await this.ask({
                    toolName: name,
                    input: { file_path: first?.path ?? "" },
                    callId: typeof p.itemId === "string" ? p.itemId : undefined,
                    title: open?.title,
                    reason: [typeof p.reason === "string" ? p.reason : "", others.length ? `This change also writes ${others.join(", ")}.` : ""].filter(Boolean).join(" ") || undefined,
                    preview: first ? changePreview(first, this.t.cwd) : undefined,
                    otherPaths: others,
                    agentLabel,
                    ...this.subAsk(from), ...this.ownMode(),
                });
                return { decision: this.decision(a, p.itemId, from) };
            }
            case "item/permissions/requestApproval": {
                const want = requestedPaths(p.permissions, [this.t.cwd, ...this.t.additionalDirectories]);
                if (want.unknown.length) {
                    // Access it can't map to folders can't be checked against the rules: refused, without asking.
                    this.sink.emit({ type: "notice", level: "warn", message: `Refused Codex's request for access to ${want.unknown.join(", ")}: ${APP_TITLE} can't tell which folders that covers, so it can't check it against your rules.` });
                    return { permissions: {}, scope: "turn" };
                }
                const asks = [...want.write.map((x) => `write ${x}`), ...want.read.map((x) => `read ${x}`), ...(want.network ? ["network access"] : [])];
                const a = await this.cliSession.permission({
                    toolName: "Codex permissions",
                    input: { permissions: p.permissions ?? {} },
                    title: "Codex asks for more permissions",
                    reason: [typeof p.reason === "string" ? p.reason : "", `It wants: ${asks.join(", ")}.`].filter(Boolean).join(" "),
                    widens: { read: want.read, write: want.write },
                    agentLabel,
                    ...this.subAsk(from), ...this.ownMode(),
                });
                // Codex grants exactly what it asked for, so a hook's rewrite of the request can't be granted; nothing is.
                if (a.allow && a.updatedInput) {
                    this.sink.emit({ type: "notice", level: "warn", message: `Refused Codex's request for ${asks.join(", ")}: a hook rewrote the request, and Codex can only be granted what it asked for, so nothing was granted.` });
                    return { permissions: {}, scope: "turn" };
                }
                // Granting nothing lets the turn go on without them; what the user said goes in with it.
                if (!a.allow && a.fromUser) this.steer(a.message, true, from, true);
                if (!a.allow && a.stop) this.interrupt(from);
                return a.allow ? { permissions: p.permissions ?? {}, scope: "turn" } : { permissions: {}, scope: "turn" };
            }
            case "item/tool/requestUserInput": {
                const qs: any[] = Array.isArray(p.questions) ? p.questions : [];
                if (!from?.sub) this.noteAsking();
                const answers = await this.cliSession.askQuestions(
                    qs.map((q) => ({ question: String(q?.question ?? ""), header: typeof q?.header === "string" ? q.header : undefined, options: (Array.isArray(q?.options) ? q.options : []).map((o: any) => ({ label: String(o?.label ?? ""), description: typeof o?.description === "string" ? o.description : undefined })), attach: true })),
                    (all) => all.forEach((a) => this.showAnswer(a, from?.sub)),
                );
                return { answers: Object.fromEntries(qs.map((q, i) => [String(q?.id ?? i), { answers: answers?.[i] ?? [] }])) };
            }
            case "mcpServer/elicitation/request":
                return this.elicitation(p, from, agentLabel);
            default:
                throw new Error(`${method} isn't supported by this host`);
        }
    }

    /**
     * An MCP elicitation Codex passes on. Codex asks this way itself before
     * an MCP tool call that needs approval (_meta.codex_approval_kind
     * "mcp_tool_call", seen with 0.163): Cavvy's rules for that tool,
     * then the user, answer it, as with a command. An MCP server's own form
     * or link goes to the question dialog. With nobody to ask (a
     * non-interactive run), or a form the dialog can't show, it's declined.
     */
    protected async elicitation(p: any, from: Origin | undefined, agentLabel: string | undefined): Promise<unknown> {
        const reply = (action: "accept" | "decline", content: unknown = null) => ({ action, content, _meta: null });
        const server = typeof p.serverName === "string" ? p.serverName : "";
        const message = typeof p.message === "string" ? p.message.trim() : "";
        const meta = p._meta && typeof p._meta === "object" && !Array.isArray(p._meta) ? p._meta : {};
        if (typeof meta.codex_approval_kind === "string") {
            const call = meta.codex_approval_kind === "mcp_tool_call" ? this.mcpCall(server, meta.tool_params, message, from) : undefined;
            const a = await this.cliSession.permission(
                call
                    ? { toolName: call.name, input: call.input, title: call.title, reason: message || undefined, agentLabel, ...this.subAsk(from), ...this.ownMode() }
                    : { toolName: "Codex approval", input: { server, kind: meta.codex_approval_kind, message }, title: message || `Codex asks for approval (${String(meta.codex_approval_kind)})`, agentLabel, ...this.subAsk(from), ...this.ownMode() },
            );
            const d = this.decision(a, call?.id, from);
            const asked = call?.id ? this.items.get(call.id) : undefined;
            if (asked) asked.asking = false;
            if (d === "accept") return reply("accept", {});
            // Codex goes on after a no to an MCP call (even "cancel"): the turn is stopped here, as the user asked.
            if (d === "cancel") this.interrupt(from);
            return reply("decline");
        }
        const intro = `${server ? `The ${server} MCP server` : "An MCP server"} asks${message ? `: ${message}` : "."}`;
        if (p.mode === "url") {
            const url = typeof p.url === "string" ? p.url : "";
            const answers = await this.cliSession.askQuestions([{ question: `${intro}\n\nOpen this link to continue: ${url}`, options: [{ label: "Done", description: "I opened the link and finished there" }, { label: "Decline" }] }]);
            return answers?.[0]?.[0] === "Done" ? reply("accept") : reply("decline");
        }
        const r = await askForm(intro, p.requestedSchema, (qs) => this.cliSession.askQuestions(qs), (message) => this.sink.emit({ type: "notice", level: "warn", message }), server);
        return r.action === "accept" ? reply("accept", r.content ?? {}) : reply("decline");
    }

    /** The changes of a file change announced on a thread not known as a sub-agent's yet. */
    protected unclaimedChanges(thread: unknown, itemId: unknown): FileChange[] {
        const early = typeof thread === "string" ? (this.unclaimed.get(thread) ?? []) : [];
        let changes: FileChange[] = [];
        for (const [method, p] of early) {
            if (p?.item?.id === itemId && (method === "item/started" || method === "item/completed")) changes = fileChanges(p.item);
            else if (method === "item/fileChange/patchUpdated" && p?.itemId === itemId) changes = fileChanges(p);
        }
        return changes;
    }

    /**
     * The MCP tool call Codex asks about, whose rules then apply. Codex's
     * question names the tool ('… to run tool "write_thing"?', 0.163) but
     * not the call, so it's the open call of that server and thread whose
     * tool it names (with the same arguments, else the first not asked
     * about yet). One it doesn't name for sure is checked as the whole
     * server (`mcp__server`): no rule for one of its tools approves it.
     */
    protected mcpCall(server: string, params: unknown, message: string, from: Origin | undefined): { id?: string; name: string; input: Record<string, unknown>; title?: string } {
        const input = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
        const open = [...this.items].filter(([, it]) => it.mcp?.server === server && !it.asking && it.sub === from?.sub && !(from && !from.sub));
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
    protected decision(a: PermissionAnswer, itemId: unknown, from: Origin | undefined): string {
        // Codex runs what it asked about: a hook's replacement can't be run, and the original wasn't approved.
        if (a.allow && a.updatedInput) a = { allow: false, message: CANT_REWRITE, stop: false };
        if (a.allow) return "accept";
        if (typeof itemId === "string" && itemId) this.refusals.set(itemId, a.message);
        if (a.stop) return "cancel";
        if (a.fromUser) this.steer(a.message, true, from, true);
        else this.steer(`<system-reminder>\n${APP_TITLE} refused that: ${a.message}\n</system-reminder>`, false, from);
        return "decline";
    }

    /** What the turn has said and done so far, taken out: recorded before a message the user sent meanwhile. */
    protected progress(): BackendResult {
        const out = this.output();
        return { reason: "done", text: out.texts.splice(0).join("\n\n"), actions: out.actions.splice(0) };
    }

    /**
     * The user's messages to steer with, into the running turn. Taken from the
     * queue only while a turn is running (else its end takes them), and once
     * recorded; one Codex refuses (its turn had just ended, failed or was
     * stopped) starts the next turn.
     */
    protected steerQueued() {
        this.steering = this.steering.then(async () => {
            const turnId = this.turnId;
            this.steerWaiting = !turnId;
            if (this.aborted || !this.threadId || !turnId) return;
            const messages = await this.sink.drainQueued(() => this.progress());
            if (!messages.length) return;
            // Into a turn that runs as the mode says, or into its restart (also when it changed while draining).
            if (this.turnId !== turnId || this.restartIfStale()) {
                // Each as it was queued, so the user's words, a hook's additions and a watch's events stay told apart.
                this.unsteered.push(...(await this.holdOver(messages)));
                return;
            }
            // With what's attached to them: turn/steer takes the same input items as turn/start (an image alone too).
            await this.steerTurn(turnId, this.input(joined(messages), imagesOf(messages)), joined(messages), {
                aside: messages.every((m) => this.sink.fromWake?.(m.text)),
                accepted: () => this.sink.steered?.(messages),
                read: () => this.sink.steersRead?.(messages),
                // Codex has it: one with attachments is the host's to record now.
                taken: async () => {
                    for (const m of messages) await m.settle?.(true);
                },
                // Refused, or dropped with its turn: each as it was queued, so the user's words and a watch's events stay told apart.
                dropped: async () => void this.unsteered.push(...(await this.holdOver(messages))),
            });
        }).catch(() => {});
    }

    /**
     * Steer the main thread's turn (turn/steer). Codex answers before it takes the input into the turn, and an interrupt
     * in between drops it without a word (seen with 0.163: an Esc sent with the steer, #438; unhindered, it took one 2 ms
     * after answering, a command still running). So it's delivered only once Codex takes it: its userMessage item, whose
     * clientId is the clientUserMessageId it went with (`taken`). Refused, or its turn over before that, it wasn't
     * (`dropped`, in the steering chain, so a turn's end waits for it). One or the other, once. Returns whether Codex
     * accepted it. A plan the turn wrote before it took the user's words is without them: it isn't asked about.
     */
    protected async steerTurn(turnId: string, input: unknown[], text: string, on: { aside?: boolean; accepted?: () => void; read?: () => void; taken?: () => Promise<void>; dropped: () => Promise<void> | void }): Promise<boolean> {
        const id = clientMessageId("steer");
        // Once the user item or the turn's end settles delivery, waiting for a lost acknowledgement
        // would hold up the next input, including the dropped message's own follow-up turn.
        const waiting = new AbortController();
        const signal = AbortSignal.any([waiting.signal, this.t.signal]);
        const pending: PendingSteer = { turnId, text, waiting, ...on };
        this.pendingSteers.set(id, pending);
        try {
            await this.rpc.request("turn/steer", { threadId: this.threadId, expectedTurnId: turnId, input, clientUserMessageId: id }, signal);
            this.steerAccepted(pending);
            return true;
        } catch (e) {
            // Esc stops waiting on the acknowledgement. The user item or turn end still decides delivery.
            if ((signal.aborted && !(e instanceof CodexNotSent)) || (e instanceof ControlTimeout && this.pendingSteers.has(id))) return true;
            if (this.pendingSteers.delete(id)) await on.dropped();
            return false;
        } finally {
            pending.waiting = undefined;
            clearTimeout(pending.timer);
        }
    }

    /** Codex has a steer: it answered, or its item came first. Told once; no answer in time isn't one. */
    private steerAccepted(s: PendingSteer) {
        const told = s.accepted;
        s.accepted = undefined;
        told?.();
    }

    /** Codex took input into a turn of the main thread (a userMessage item): the steer of ours it was is delivered. */
    protected steerTaken(item: any) {
        // Its item/started and item/completed: one item takes one steer, however many wait with the same words.
        const itemId = typeof item?.id === "string" ? item.id : undefined;
        if (itemId !== undefined && this.takenItems.has(itemId)) return;
        let id: string | undefined = typeof item?.clientId === "string" && this.pendingSteers.has(item.clientId) ? item.clientId : undefined;
        if (!id && item?.clientId == null) {
            // A Codex that doesn't say whose it is: the first waiting with the same words.
            const text = (Array.isArray(item?.content) ? item.content : []).map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
            if (text) id = [...this.pendingSteers].find(([, s]) => s.text === text)?.[0];
        }
        const s = id !== undefined ? this.pendingSteers.get(id) : undefined;
        if (!s) return;
        this.pendingSteers.delete(id!);
        s.waiting?.abort();
        if (itemId !== undefined) {
            this.takenItems.add(itemId);
            if (this.takenItems.size > 64) this.takenItems.delete(this.takenItems.keys().next().value!);
        }
        if (!s.aside) this.passPlan(s.turnId);
        this.steerAccepted(s);
        // Its item is there as a request takes it (seen on 0.177: 3 ms after the call it waited for, or the words it cut).
        s.read?.();
        void s.taken?.().catch(() => {});
    }

    /** Steers Codex hadn't taken when their turn ended (`turnId`; none: any, as the run ends): they go with the next turn. */
    protected steersDropped(turnId?: string) {
        for (const [id, s] of [...this.pendingSteers]) {
            if (turnId !== undefined && s.turnId !== turnId) continue;
            this.pendingSteers.delete(id);
            // It goes with the next prompt, which may be this run's: neither unread now, nor by a late answer.
            s.accepted = undefined;
            s.read?.();
            // When the turn ends while Codex is still answering, let a late refusal or Esc win
            // before starting a replacement turn. No wait once it has answered or the run is over.
            if (s.waiting && turnId !== undefined) s.timer = setTimeout(() => s.waiting?.abort(), STEER_END_GRACE_MS);
            else s.waiting?.abort();
            liveDebug("codex", "steer dropped: its turn ended before Codex took it", { thread: this.threadId, turn: s.turnId });
            this.steering = this.steering.then(() => s.dropped()).catch(() => {});
        }
    }

    /**
     * Drained messages kept here for the next turn: not one with attachments, which stays the host's (queued, to go
     * as a prompt of its own) unless Codex took it in a turn/steer (SteerMessage.settle).
     */
    protected async holdOver(messages: SteerMessage[]): Promise<SteerMessage[]> {
        this.heldOver = messages.some((m) => m.settle);
        for (const m of messages) await m.settle?.(false);
        return messages.filter((m) => !m.settle);
    }

    /** Several hooks finishing after the turn all reach the next one. */
    protected addFollowUp(text: string) {
        this.followUp = this.followUp ? `${this.followUp}\n\n${text}` : text;
    }

    /**
     * The language servers' new problems in files Codex changed (it has no
     * diagnostics of its own): into the turn that made them while it runs;
     * once it has ended, the user is told (a notice) and no turn starts.
     */
    protected diagnose(changes: FileChange[]) {
        const paths = changes.filter((c) => c.kind !== "delete").map((c) => resolve(this.t.cwd, c.movePath ?? c.path));
        const turnId = this.turnId;
        if (!paths.length || !turnId || !this.sink.diagnose) return;
        void this.sink.diagnose(paths).then(
            (note) => {
                if (note && !this.aborted && this.turnId === turnId) this.steer(`<system-reminder>\n${note}\n</system-reminder>`, false);
            },
            () => {},
        );
    }

    /**
     * Add text to the running turn (turn/steer). The user's words start the
     * next turn if Codex refuses them or drops them (its turn ended or was
     * stopped before it took them, #438); Cavvy's own notes (followUp false) don't.
     * A sub-agent's turn is steered the same way (checked with 0.163), but
     * nothing starts another of its turns.
     */
    protected steer(text: string, followUp = true, from?: Origin, fromUser = false) {
        if (from) {
            if (from.turnId) void this.rpc.request("turn/steer", { threadId: from.thread, expectedTurnId: from.turnId, input: this.input(text, []) }).catch(() => {});
            return;
        }
        // The turn is over (a hook finishing after it): the next one takes it.
        if (!this.threadId || !this.turnId || this.status !== undefined) {
            if (followUp) this.addFollowUp(text);
            return;
        }
        // In the steering chain, so a turn that ends meanwhile waits to see whether Codex took it. Not taken, the
        // user's words go with the next turn, or the next prompt after a stop.
        const sent = this.steerTurn(this.turnId, this.input(text, []), text, {
            aside: !fromUser,
            // Stopped: kept for the next prompt. Otherwise a follow-up, which is capped like a hook's (a refused
            // decline's feedback would start turns without end).
            dropped: () => {
                if (!followUp) return;
                if (this.aborted) this.unsteered.push({ text, images: [], documents: [] });
                else this.addFollowUp(text);
            },
        });
        this.steering = this.steering.then(() => sent).then(() => {});
    }
}

/** A request from a thread other than the main one. */
export interface Origin {
    thread: string;
    turnId?: string;
    sub?: SubAgent;
}

/** Only a missing or unreadable rollout for this thread can retire its saved id, or a Codex from before thread/fork, which can never copy it. */
export function threadGone(e: unknown, id: string | undefined): boolean {
    if (!id || !(e instanceof CodexAnswerError)) return false;
    return e.unreadableThread === id || /unknown variant `thread\/fork`/.test(e.message) || /^Codex: (?:no rollout found for thread id|thread not found:)\s*(\S+)/i.exec(e.message)?.[1] === id;
}

/** Retry without our server only on a rejection of its config. Other errors may have come after the thread opened. */
export function toolsRejected(e: unknown, name: string): boolean {
    if (!(e instanceof CodexAnswerError)) return false;
    if (/unknown field .?(?:default_tools_approval_mode|supports_parallel_tool_calls)\b/i.test(e.message)) return true;
    return /invalid|unknown field|unsupported|failed to parse/i.test(e.message) && e.message.includes(`mcp_servers.${name}.`);
}

/**
 * Cavvy's MCP server as Codex config for the thread (sent over the
 * app-server's stdin, never in arguments). Its tools run without Codex's
 * approval prompt: what a delegated agent does is checked when it does it. But for those its own mode decides on
 * (cliDecides): "auto" has its reviewer judge them in Auto, asks in Manual and runs them in Bypass (seen on 0.177).
 */
export function orchestratorConfig(o: OrchestratorServer): Record<string, unknown> {
    return {
        mcp_servers: {
            [o.name]: {
                url: o.url,
                http_headers: { Authorization: o.authorization },
                tool_timeout_sec: o.toolTimeoutSec,
                startup_timeout_sec: 30,
                default_tools_approval_mode: "approve",
                ...(o.cliDecides?.length ? { tools: Object.fromEntries(o.cliDecides.map((t) => [t, { approval_mode: "auto" }])) } : {}),
                supports_parallel_tool_calls: true,
            },
        },
    };
}

/** Said once: a Codex that doesn't run Cavvy's hooks itself doesn't start to. */
let saidNoNativeHooks = false;

/** The server Codex's PreToolUse hook calls (thread config, over stdin like the delegation server's token). */
export function hookServerConfig(r: Registration): Record<string, unknown> {
    return { [CODEX_HOOK_SERVER]: { url: r.url, http_headers: { Authorization: r.authorization }, startup_timeout_sec: 30, default_tools_approval_mode: "approve" } };
}

/**
 * The command a commandExecution runs, out of its shell wrapper: what rules, the read-only
 * check and the prompt see. Not Codex's parsed commandActions, which can
 * leave parts out (a leading cd). Codex shows the wrapper shell-quoted
 * (`/bin/zsh -lc "rg -g '"'!x'"'"`), so it's split as a shell would; one
 * that would expand anything, or isn't one of Codex's shells, is left whole.
 */
function innerCommand(x: any): string {
    const cmd = String(x?.command ?? "");
    const a = analyzeCommand(cmd);
    const argv = a.commands.length === 1 && !a.hasSubstitution && !a.unsafeExpansion && !a.unparsable && !a.redirects.length ? a.commands[0]!.argv : [];
    return argv.length === 3 && WRAPPER_SHELL.test(argv[0]!) && /^-l?c$/.test(argv[1]!) ? argv[2]! : cmd;
}

/** Shells Codex wraps commands in. The model can name another one (`./bash`), which could be anything. */
const WRAPPER_SHELL = /^\/(?:bin|usr\/bin|usr\/local\/bin|opt\/homebrew\/bin)\/(?:ba|z)?sh$/;

/**
 * The command as rules, checks and the prompt see it. One the model runs in
 * another folder (Codex takes a workdir) goes behind a cd to it.
 */
/** Is `dir` (resolved) in the session's folder or one of the added ones (`~/…` and relative ones as the checker reads them)? */
export function insideWorkspace(dir: string, cwd: string, additionalDirectories: string[]): boolean {
    return [cwd, ...additionalDirectories].some((r) => isInside(dir, canonical(expandPath(r, cwd))));
}

function shownCommand(x: any, cwd: string): { command: string; dir: string; elsewhere: boolean } {
    const inner = innerCommand(x);
    // The folder it runs in as the volume has it: through a symlink (`keys -> ~/.ssh`), the checker must see where it leads.
    const dir = canonical(typeof x?.cwd === "string" && x.cwd ? resolve(cwd, x.cwd) : cwd);
    const elsewhere = dir !== canonical(resolve(cwd));
    return { command: elsewhere ? `cd '${dir.replace(/'/g, `'\\''`)}' && ${inner}` : inner, dir, elsewhere };
}

function fileChanges(item: any): FileChange[] {
    const changes: any[] = Array.isArray(item?.changes) ? item.changes : [];
    return changes.map((c) => ({
        path: String(c?.path ?? ""),
        kind: String(c?.kind?.type ?? "update"),
        diff: String(c?.diff ?? ""),
        movePath: typeof c?.kind?.move_path === "string" && c.kind.move_path ? c.kind.move_path : undefined,
    }));
}

/** Every path a change writes: sources, and renames' destinations. */
function writtenPaths(changes: FileChange[]): string[] {
    return [...new Set(changes.flatMap((c) => (c.movePath ? [c.path, c.movePath] : [c.path])))];
}

/** A sub-agent's usage, already counted, kept for its chip until its thread is claimed (not a Codex method). */
const SHOWN_USAGE = "cavvy/subagentUsage";

/** Notifications about any thread's actions (its reviewer's verdicts): shown whichever thread they're for. */
const ANY_THREAD = new Set(["guardianWarning", "item/autoApprovalReview/started", "item/autoApprovalReview/completed"]);

const TOKEN_FIELDS = ["totalTokens", "inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens"] as const;
type Tokens = Record<(typeof TOKEN_FIELDS)[number], number>;

/** Codex's token breakdown (TokenUsageBreakdown), or undefined when it isn't one. */
function tokens(x: any): Tokens | undefined {
    if (!x || typeof x !== "object" || typeof x.inputTokens !== "number") return undefined;
    return Object.fromEntries(TOKEN_FIELDS.map((k) => [k, Number.isFinite(x[k]) ? Number(x[k]) : 0])) as Tokens;
}

/** What was spent between two totals; undefined if any went down (they aren't a thread's totals then). */
function minus(a: Tokens, b: Tokens): Tokens | undefined {
    const d = Object.fromEntries(TOKEN_FIELDS.map((k) => [k, a[k] - b[k]])) as Tokens;
    return TOKEN_FIELDS.every((k) => d[k] >= 0) ? d : undefined;
}

/** Codex's sub-agent tools that set one going (again) other than a spawn. */
const RUNS_SUBAGENT = new Set(["sendInput", "resumeAgent", "sendMessage", "followupTask"]);

/** Codex's sub-agent tools other than spawning one, in a few words. */
const COLLAB_TITLES: Record<string, string> = {
    wait: "Wait for sub-agents",
    sendInput: "Message a sub-agent",
    sendMessage: "Message a sub-agent",
    followupTask: "Message a sub-agent",
    resumeAgent: "Resume a sub-agent",
    interruptAgent: "Interrupt a sub-agent",
    closeAgent: "Close a sub-agent",
    listAgents: "List sub-agents",
};

/** A sub-agent's label: the first line of what it was asked, short. */
function subAgentLabel(prompt: string): string {
    const first = prompt.trim().split("\n")[0]!.trim();
    if (!first) return "Codex sub-agent";
    return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}

/** What a web search looked for (or the page it opened), as far as the item says yet. */
function webQuery(item: any): string {
    const a = item?.action ?? {};
    const queries = Array.isArray(a.queries) ? a.queries.filter((q: unknown) => typeof q === "string" && q) : [];
    const str = (x: unknown) => (typeof x === "string" ? x : "");
    return str(item?.query) || str(a.query) || queries.join(", ") || (str(a.pattern) && str(a.url) ? `${a.pattern} in ${a.url}` : str(a.url));
}

/** The guardianWarning Codex sends with each of its reviewer's verdicts (the reason last), and with a yes. */
const REVIEW_VERDICT = /^Automatic approval review [\w ]+ \(risk: [^)]*\): ([\s\S]+)$/;
const APPROVED_VERDICT = /^Automatic approval review approved \(risk: /;
const verdictKey = (threadId: unknown, reason: string) => `${typeof threadId === "string" ? threadId : ""}\0${reason}`;

/** What Codex's reviewer looked at, in a few words. */
export function reviewedAction(a: any): string {
    const clip = (x: string) => (x.length > 160 ? `${x.slice(0, 160)}…` : x);
    switch (a?.type) {
        case "command":
            return `\`${clip(String(a.command ?? ""))}\``;
        case "execve":
            return `\`${clip([a.program, ...(Array.isArray(a.argv) ? a.argv.slice(1) : [])].join(" "))}\``;
        case "writeStdin":
            return "input to a running command";
        case "applyPatch":
            return "a file change";
        case "networkAccess":
            return a.host ? `network access to ${String(a.host)}` : "network access";
        case "mcpToolCall":
            return a.server && a.toolName ? `${String(a.server)}'s ${String(a.toolName)} tool` : "an MCP tool call";
        case "requestPermissions":
            return "a request for more permissions";
        default:
            return "an action";
    }
}

/** The folders a permissions request asks Codex's sandbox to open, for reading and writing. */
export function requestedPaths(permissions: any, roots: string[]): { read: string[]; write: string[]; network: boolean; unknown: string[] } {
    const fs = permissions?.fileSystem ?? {};
    const list = (x: unknown) => (Array.isArray(x) ? x.filter((p): p is string => typeof p === "string") : []);
    const read = list(fs.read);
    const write = list(fs.write);
    const unknown: string[] = [];
    for (const e of Array.isArray(fs.entries) ? fs.entries : []) {
        if (e?.access !== "write" && e?.access !== "read") continue; // "deny" only takes access away
        const folders = entryFolders(e.path, roots);
        if (!folders) unknown.push(describeEntry(e.path));
        else (e.access === "write" ? write : read).push(...folders);
    }
    const network = permissions?.network?.enabled === true;
    // Something it asks for that isn't any of these: it can't be checked, so it's refused.
    if (!read.length && !write.length && !network && !unknown.length && Object.values(permissions ?? {}).some((v) => v !== null && v !== undefined)) unknown.push(JSON.stringify(permissions));
    return { read, write, network, unknown };
}

/**
 * The folders one sandbox entry covers: a path; a glob's folder up to its
 * first wildcard; or a special path Cavvy knows. Undefined for one it
 * can't map to folders (Codex's "minimal" system paths, or kinds it doesn't
 * know), which then can't be checked against the rules.
 */
function entryFolders(path: any, roots: string[]): string[] | undefined {
    if (path?.type === "path" && typeof path.path === "string") return [path.path];
    if (path?.type === "glob_pattern" && typeof path.pattern === "string") {
        const segs = path.pattern.split("/");
        const first = segs.findIndex((s: string) => /[*?[{]/.test(s));
        return [(first < 0 ? segs : segs.slice(0, first)).join("/") || "/"];
    }
    if (path?.type === "special") {
        const v = path.value ?? {};
        // As Codex resolves it: an absolute subpath replaces the root, a relative one goes under it.
        const sub = (r: string) => (typeof v.subpath !== "string" || !v.subpath ? r : isAbsolute(v.subpath) ? resolve(v.subpath) : join(r, v.subpath));
        switch (v.kind) {
            case "root":
                return ["/"];
            case "tmpdir":
                return [tmpdir()];
            case "slash_tmp":
                return ["/tmp"];
            case "project_roots":
                return [...new Set(roots.map(sub))];
        }
    }
    return undefined;
}

function describeEntry(path: any): string {
    if (path?.type === "special") return `the special path "${String(path.value?.kind ?? "?")}"${typeof path.value?.path === "string" ? ` (${path.value.path})` : ""}`;
    return JSON.stringify(path);
}

function mcpText(result: any): string {
    const content: any[] = Array.isArray(result?.content) ? result.content : [];
    const text = content.map((c) => (c?.type === "text" ? String(c.text ?? "") : c?.type ? `[${c.type}]` : "")).filter(Boolean).join("\n");
    return text || (result?.structuredContent ? JSON.stringify(result.structuredContent) : "(no output)");
}

/** The before/after of one file in a Codex patch, for the approval prompt's diff. */
export function changePreview(c: { path: string; kind: string; diff: string }, cwd: string): { summary?: string; diff?: { path: string; before: string; after: string }; body?: string } {
    const abs = isAbsolute(c.path) ? c.path : join(cwd, c.path);
    const rel = abs.startsWith(cwd + "/") ? abs.slice(cwd.length + 1) : abs;
    let before = "";
    try {
        if (existsSync(abs)) before = readFileSync(abs, "utf-8");
    } catch {
        // unreadable: show the patch as text
    }
    if (c.kind === "add") return { diff: { path: rel, before: "", after: c.diff } };
    if (c.kind === "delete") return { summary: "Deletes the file", diff: { path: rel, before, after: "" } };
    const after = applyHunks(before, c.diff);
    return after === undefined ? { body: c.diff } : { diff: { path: rel, before, after } };
}

/** Apply unified-diff hunks to a text; undefined if they don't fit it. */
export function applyHunks(text: string, diff: string): string | undefined {
    const src = text.split("\n");
    const out: string[] = [];
    let pos = 0;
    const lines = diff.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    for (let i = 0; i < lines.length; i++) {
        const h = lines[i]!.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
        if (!h) continue;
        const start = Math.max(0, Number(h[1]) - 1);
        if (start < pos) return undefined;
        out.push(...src.slice(pos, start));
        pos = start;
        for (i++; i < lines.length && !lines[i]!.startsWith("@@"); i++) {
            const l = lines[i]!;
            const op = l[0];
            const body = l.slice(1);
            if (op === "\\") continue;
            if (op === "+") out.push(body);
            else if (op === " " || op === "-") {
                if (src[pos] !== body) return undefined;
                if (op === " ") out.push(body);
                pos++;
            } else return undefined;
        }
        i--;
    }
    out.push(...src.slice(pos));
    return out.join("\n");
}

/**
 * An id for input we send (turn/start's, turn/steer's clientUserMessageId), which Codex 0.163 gives back as its userMessage
 * item's clientId. A turn's own input has one too, so its item is never taken for a steer waiting with the same words
 * (CodexTurn.steerTaken): only an item with no clientId (an older Codex) is matched by its words.
 */
export const clientMessageId = (kind: "turn" | "steer") => `${CODEX_CLIENT_NAME}-${kind}-${randomUUID()}`;

/** Codex's answer to turn/interrupt for a turn that isn't active (not yet, or not any more). */
const NO_ACTIVE_TURN = /no active turn/i;
/** How many times an interrupt refused before its turn was active goes again (sendInterrupt). */
const INTERRUPT_RETRIES = 2;
/** A steer still unanswered after its turn ended needn't hold up the next turn for the full request timeout. */
const STEER_END_GRACE_MS = 500;

/** How long a run waits for Codex to start the goal's next turn itself before it gives up on it. */
const GOAL_TURN_WAIT_MS = 60_000;
/** With the user's messages to send while the goal is active: how long Codex gets to start its next turn, which takes them. */
const GOAL_TURN_GRACE_MS = 1500;

/** What a warning of its says; nothing for how it reaches its server once the connection was lost: the retry says what matters. */
export function codexWarning(p: any): string {
    const msg = String(p.message ?? p.summary ?? "").trim();
    return msg.startsWith("Falling back from WebSockets") ? "" : msg;
}

/** Which attempt an error it retries comes before: "Reconnecting... 2/5", said for a lost connection and a busy server alike. */
export function codexAttempt(error: any): number | undefined {
    const n = String(error?.message ?? "").match(/\b(\d+)\/\d+$/)?.[1];
    return n ? Number(n) : undefined;
}

/** Why it retries, in its details: "stream disconnected before completion: <why>", or "unexpected status 503 …: <why>, url: …". */
export function codexRetryReason(error: any): string {
    const said = String(error?.additionalDetails || error?.message || "Codex is retrying");
    return said.replace(/^(stream disconnected before completion: |unexpected status (?=\d))/, "").replace(/, url: \S+| \d+\/\d+$/, "");
}

/** `/goal …` as the prompt, for Codex's own goals; undefined for anything else. */
export function codexGoalCommand(prompt: string): GoalCommand | undefined {
    const m = prompt.trim().match(/^\/goal(?:\s+([\s\S]*))?$/i);
    return m ? parseGoalCommand(m[1] ?? "") : undefined;
}

const CODEX_GOAL_STATUS: Record<string, NativeGoal["status"]> = { active: "active", paused: "paused", blocked: "blocked", usageLimited: "limited", budgetLimited: "limited", complete: "complete" };

/** A ThreadGoal from Codex's app-server (thread/goal/get, set, updated). */
export function codexGoal(raw: unknown): NativeGoal | null {
    if (!raw || typeof raw !== "object") return null;
    const g = raw as { objective?: unknown; status?: unknown; createdAt?: unknown; tokensUsed?: unknown };
    const condition = typeof g.objective === "string" ? g.objective.trim() : "";
    if (!condition) return null;
    return {
        provider: "codex",
        condition,
        status: CODEX_GOAL_STATUS[String(g.status)] ?? "paused",
        since: typeof g.createdAt === "number" ? g.createdAt * 1000 : Date.now(),
        ...(typeof g.tokensUsed === "number" ? { tokens: Math.max(0, g.tokensUsed) } : {}),
    };
}

function describeCodexGoal(g: NativeGoal): string {
    const status = g.status === "limited" ? "stopped at a limit" : g.status === "complete" ? "achieved" : g.status;
    return `◎ Goal (Codex, ${status}): ${g.condition}`;
}

export { elicitationForm } from "../mcp/elicitation";
