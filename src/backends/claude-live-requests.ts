// Control requests in both directions, including hooks and permission cards between turns.

import type { AgentEvent } from "../agent/agent";
import type { ModelInfo } from "../providers/types";
import { redact } from "../util/redact";
import { answerPermission, ClaudeHooks, refusal } from "./claude-answers";
import { servedUrl } from "./claude-args";
import type { PendingTool } from "./claude-items";
import type { CliTurn } from "./claude-live";
import type { ClaudeLiveTasks } from "./claude-live-tasks";
import { MODES, saysWhyItAsks, servedToolPolicies } from "./claude-policy";
import { attachTiming, claudeRecord, claudeRequest, claudeResponse, liveTiming, requestId, type ClaudeFields, type ClaudePermission, type ClaudeResponse } from "./claude-protocol";
import type { JsonLinesProcess } from "./cli";
import { liveDebug } from "./live/debug";
import type { LiveSettings } from "./live/types";
import type { BackendTurn, SessionHost } from "./types";

interface RequestHost {
    readonly def: { name: string };
    readonly proc: Pick<JsonLinesProcess, "send" | "hasExited">;
    readonly session: Pick<SessionHost, "mode" | "setMode" | "hookHandler" | "canAsk" | "askQuestions" | "approvePlan" | "permission">;
    readonly cfg: Pick<BackendTurn, "orchestrator" | "readOnly" | "hooks" | "model">;
    readonly cur?: CliTurn;
    readonly ended: boolean;
    readonly tasks: Pick<ClaudeLiveTasks, "asker">;
    failed(message: string): void;
    refused(message: string): void;
    retire(): void;
    reportFastMode(m: ClaudeFields): void;
    modelChanged(id: string): void;
    tool(id: string): PendingTool | undefined;
    emit(e: AgentEvent): void;
}

export class ClaudeLiveRequests {
    private controls = new Map<string, (r: ClaudeResponse | undefined) => void>();
    private hookAbort = new AbortController();
    private hooks = new ClaudeHooks();
    private mcpKey?: string;
    /**
     * The mode Claude Code is in: the one it was started in (its first turn's), then each it took. Cavvy's own can
     * be ahead of it between turns, when a background sub-agent may still ask under the earlier one.
     */
    private cliMode: string = MODES.default;
    /** It says why it asks (saysWhyItAsks). */
    private saysWhy = false;
    /** Its permission requests not answered yet, by request id: aborted when it stops waiting for one, or ends. */
    private asks = new Map<string, AbortController>();
    /** The Cavvy turn whose question or plan the user turned down: Claude Code ends it there (aborted_tools). */
    private turnedDown?: string;

    constructor(private readonly host: RequestHost) {
        // Started for this turn, in the mode it was then (ClaudeCliAdapter.spawn).
        this.cliMode = MODES[this.host.session.mode()];
    }

    version(version: unknown) {
        this.saysWhy = saysWhyItAsks(version);
    }

    abortHooks() {
        this.hookAbort.abort();
    }

    abort() {
        this.abortHooks();
        for (const ask of this.asks.values()) ask.abort();
    }

    finish() {
        for (const resolve of [...this.controls.values()]) resolve(undefined);
        this.controls.clear();
    }

    cancel(id: unknown) {
        // It no longer waits for this answer (the sub-agent that asked was stopped): the card goes.
        if (typeof id === "string") this.asks.get(id)?.abort();
    }

    response(value: unknown) {
        const r = claudeResponse(value);
        if (!r) return;
        this.host.reportFastMode(r.response ?? {});
        const id = r.request_id;
        const resolve = this.controls.get(id);
        this.controls.delete(id);
        resolve?.(r);
    }

    async stopTask(id: string): Promise<void> {
        liveDebug("claude", "stop_task", { id });
        const r = await this.control({ subtype: "stop_task", task_id: id });
        // Success says nothing (it comes for an unknown id too): the task's own notification does.
        if (r?.subtype !== "success") throw new Error(String(r?.error ?? "stop_task failed"));
    }

    async apply(s: Partial<LiveSettings>): Promise<"applied" | "restart"> {
        const ok = (r: ClaudeResponse | undefined) => r?.subtype === "success";
        const model: ModelInfo = s.model ?? this.host.cfg.model;
        liveDebug("claude", "apply", { model: s.model?.id, effort: s.effort, mode: s.mode, fastMode: s.fastMode });
        if (s.model) {
            if (!ok(await this.control({ subtype: "set_model", model: s.model.id }))) return "restart";
            this.host.modelChanged(s.model.id);
        }
        const flags: Record<string, unknown> = {};
        if ("effort" in s) {
            // No effort (or one this model doesn't have) can't be set back on a running process.
            if (!s.effort || (model.effortLevels && !model.effortLevels.includes(s.effort))) return "restart";
            flags.effortLevel = s.effort;
        }
        if ("fastMode" in s) flags.fastMode = Boolean(s.fastMode && model.supportsFastMode);
        if (Object.keys(flags).length && !ok(await this.control({ subtype: "apply_flag_settings", settings: flags }))) return "restart";
        if (s.mode) {
            // The mode now, not the turn's: a Stop hook's continuation reuses the turn it went on from, and the user can
            // switch while a prompt waits for Esc's clean-up.
            const mode = MODES[this.host.session.mode()];
            if (!ok(await this.control({ subtype: "set_permission_mode", mode }))) return "restart";
            this.cliMode = mode;
        }
        return "applied";
    }

    inMode(): boolean {
        return this.cliMode === MODES[this.host.session.mode()];
    }

    /** Cavvy's mode changed: Claude Code takes it now, between turns too (its background sub-agents follow it). */
    setMode(mode: Parameters<SessionHost["setMode"]>[0]): void {
        // Its mode once it says so: what it asks about till then, it asks under the earlier one.
        void this.control({ subtype: "set_permission_mode", mode: MODES[mode] }).then((r) => {
            if (r?.subtype === "success") this.cliMode = MODES[mode];
        });
    }

    /** Send a control request; its answer, or undefined when none comes (the CLI went away, or `timeoutMs` passed). */
    control(request: Record<string, unknown>, timeoutMs = liveTiming.controlMs): Promise<ClaudeResponse | undefined> {
        if (this.host.ended) return Promise.resolve(undefined);
        const id = requestId();
        if (request.subtype !== "initialize") liveDebug("claude", "control", { subtype: request.subtype });
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.controls.delete(id);
                liveDebug("claude", "control: no answer", { subtype: request.subtype });
                resolve(undefined);
            }, timeoutMs);
            this.controls.set(id, (r) => {
                clearTimeout(timer);
                if (request.subtype !== "initialize") liveDebug("claude", "control: answer", { subtype: request.subtype, ok: r?.subtype });
                resolve(r);
            });
            void this.host.proc.send({ type: "control_request", request_id: id, request }).then((ok) => {
                if (ok || this.host.proc.hasExited || !this.controls.delete(id)) return;
                clearTimeout(timer);
                this.host.retire();
                if (request.subtype === "initialize") this.host.failed(`${this.host.def.name} closed its input before initialization.`);
                resolve(undefined);
            });
        });
    }

    /** Cavvy's MCP server for delegation: set when it's new or its tools changed, before a prompt goes. */
    async attach() {
        const o = this.host.cfg.orchestrator;
        const servers = o && !this.host.cfg.readOnly
            ? {
                  [o.name]: {
                      type: "http",
                      url: servedUrl(o),
                      headers: { Authorization: o.authorization },
                      timeout: o.toolTimeoutSec * 1000,
                      // Loaded when a task needs them (Claude Code's ToolSearch; their names are listed to the model): always loaded, their
                      // definitions were ~13 KB, ~3,300 tokens, on every request of every step, for tools most turns never use.
                      alwaysLoad: false,
                      tools: servedToolPolicies(o),
                  },
              }
            : {};
        const key = JSON.stringify(servers);
        if (key === (this.mcpKey ?? "{}")) return;
        this.mcpKey = key;
        const r = await this.control({ subtype: "mcp_set_servers", servers }, attachTiming.timeoutMs);
        const names = Object.keys(servers);
        // CLI errors may echo arbitrary env/header values; names and static reasons only.
        const failed = !r || r.subtype !== "success" ? names : names.filter((name) => claudeRecord(r.response?.errors)?.[name]);
        if (failed.length) {
            // Tried again with the next prompt.
            this.mcpKey = undefined;
            this.host.emit({ type: "notice", level: "warn", message: `Claude Code ${!r ? "timed out waiting for" : "couldn't connect to"} MCP servers: ${failed.map((name) => redact(name)).join(", ")}.` });
        }
    }

    hookRegistration() {
        return this.hooks.registration(this.host.session, this.host.cfg.hooks);
    }

    private refuse(m: ClaudeFields, message: string) {
        this.host.refused(message);
        const frame = refusal(m, message);
        if (frame) void this.host.proc.send(frame, { required: true });
    }

    async onControlRequest(m: ClaudeFields) {
        const req = claudeRequest(m);
        if (!req || typeof m.request_id !== "string") return this.refuse(m, "Declined an invalid or unsupported Claude Code request.");
        const reply = (response: Record<string, unknown>) => this.host.proc.send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } }, { required: true });
        if (req.subtype === "hook_callback") {
            // The session's signal, not a turn's: a background sub-agent's hooks run between turns too.
            const r = await this.hooks.answer(req, this.host.session, this.host.cfg.orchestrator?.name, this.hookAbort.signal);
            return "refused" in r ? this.refuse(m, r.refused) : reply(r.output);
        }
        const ask = new AbortController();
        const id = m.request_id;
        const earlier = this.asks.get(id);
        if (earlier) {
            earlier.abort();
            return this.refuse(m, "Declined a duplicate Claude Code request.");
        }
        this.asks.set(id, ask);
        try {
            const answer = await this.permission(req, ask.signal);
            if (!ask.signal.aborted) reply({ ...answer, toolUseID: req.tool_use_id });
        } catch (e) {
            if (!ask.signal.aborted) {
                const message = e instanceof Error ? redact(e.message) : "Unknown error";
                this.host.refused("Declined a Claude Code request after a permission check failed.");
                reply({ behavior: "deny", message: `The permission check failed: ${message}`, interrupt: true, toolUseID: req.tool_use_id });
            }
        } finally {
            this.asks.delete(id);
        }
    }

    /** Whether the user turned down a question or a plan of this turn, now that a result came. */
    takeTurnedDown(ref: string): boolean {
        const was = this.turnedDown === ref;
        this.turnedDown = undefined;
        return was;
    }

    private permission(req: ClaudePermission, signal: AbortSignal) {
        liveDebug("claude", "permission", { tool: req.tool_name, between: !this.host.cur, agent: req.agent_id });
        return answerPermission(req, {
            session: this.host.session, orchestrator: this.host.cfg.orchestrator, cliMode: this.cliMode, saysWhy: this.saysWhy, signal,
            tool: () => this.host.tool(req.tool_use_id),
            asker: this.host.tasks.asker(req),
            refused: (message) => this.host.refused(message),
            turnedDown: () => { this.turnedDown = this.host.cur?.ref; },
            modeChanged: (mode) => { this.cliMode = MODES[mode]; },
        });
    }
}
