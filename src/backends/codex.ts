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

import { homedir } from "os";
import { spawnRpc, withTimeout, handshake, clientMessageId, connect } from "./codex-rpc";
import type { LimitOrdering } from "./codex-account";
import { FAST_TIERS, CodexTurn } from "./codex-turn";
import { ProviderError, type AssistantMessage, type ChatRequest, type ModelInfo } from "../providers/types";
import { ONE_OFF_TIMEOUT_MS, oneOffAnswer, oneOffPrompt, oneOffRefusal } from "./one-off";
import type { ProviderDef } from "../providers/registry";
import type { PermissionMode } from "../permissions/modes";
import { cliMessage } from "./cli";
import { codexMcpOverrides } from "./codex-mcp";
import { defaultAccount } from "../providers/accounts";
import { backendModel, type AgentBackendClient, type BackgroundStop, type BackendResult, type BackendTurn } from "./types";
import type { NativeGoal } from "../agent/goal";
import type { CodexLive } from "./codex-live";

/** A one-off's thread: only the question, so no shell, web search, sub-agents, goals, apps or memories (and no MCP servers, turned off by name). */
const ONE_OFF_CONFIG = { web_search: "disabled", "features.multi_agent": false, "features.goals": false, "features.apps": false, "features.memories": false, "features.shell_tool": false, "features.unified_exec": false };

/** Prefer the current catalog; the legacy field is only used by older CLIs. */
export function codexFastTier(m: { serviceTiers?: { id: string }[]; additionalSpeedTiers?: string[] }): string | undefined {
    const tiers = Array.isArray(m.serviceTiers) ? m.serviceTiers.map((t) => t.id) : m.additionalSpeedTiers ?? [];
    return tiers.find((t) => FAST_TIERS.has(t));
}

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
