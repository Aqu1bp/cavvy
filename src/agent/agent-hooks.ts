// The person's hooks in one agent: run at each event, what they said shown, and what they decided kept for the turn.
import { withoutPluginHooks } from "../plugins/native";
import { effortFor, type Settings } from "../config/settings";
import { toolNameFor } from "../mcp/manager";
import { modelRef, textOf, type ModelInfo } from "../providers/types";
import { costOf } from "../providers/pricing";
import { redact } from "../util/redact";
import { runHooks, type HookServices, type HookOutcome } from "./hooks";
import type { HookEvent } from "../config/hook-config";
import { FileWatchHooks, type FileEvent } from "./file-watch-hooks";
import type { TurnEndReason, AgentEvent, AgentOptions } from "./agent";
import type { ToolCalls } from "./tool-calls";
import type { ContextUse } from "./context-use";
import type { NoticeData } from "../server/protocol/timeline";
import type { Session } from "./session";
import type { Tool, ToolState } from "../tools/types";

/** What it needs of the agent. */
export interface AgentHooksHost {
    addReminder(text: string): void;
    readonly calls: Pick<ToolCalls, "toolContext">;
    readonly context: Pick<ContextUse, "contextTokens">;
    readonly disposed: boolean;
    emit(e: AgentEvent): void;
    endNotice(level: "warn" | "error", message: string, data?: NoticeData): void;
    readonly model: ModelInfo;
    readonly o: Pick<AgentOptions, "helpers" | "isSubagent" | "mode" | "settings" | "subagent">;
    pluginsNative(): boolean;
    readonly running: boolean;
    readonly session: Pick<Session, "accountId" | "meta" | "recordUsage">;
    readonly state: Pick<ToolState, "cwd" | "projectRoot">;
    readonly tools: Tool<any>[];
}

export class AgentHooks {
    constructor(private readonly host: AgentHooksHost) {}

    /** additionalContext from PostToolUse hooks, sent along with the tool results. */
    private toolHookContext: string[] = [];

    /** Goes to the model with the next tool results. */
    tellWithResults(text: string) {
        this.toolHookContext.push(text);
    }

    takeToolContext(): string[] {
        return this.toolHookContext.splice(0);
    }

    /** A hook said continue: false during this turn: the turn ends, with this reason. */
    hookStop?: string;

    private fileWatch?: FileWatchHooks;

    dispose() {
        this.fileWatch?.close();
        this.fileWatch = undefined;
    }

    /** Said once: the next turn isn't stopped by it. */
    tellStop() {
        this.host.endNotice("warn", `Stopped by a hook: ${this.hookStop}`);
        this.hookStop = undefined;
    }

    /** A hook said continue: false: the turn ends here, with its reason. */
    stoppedByHook(): TurnEndReason {
        this.tellStop();
        this.host.emit({ type: "turn_end", reason: "blocked" });
        return "blocked";
    }

    /**
     * The UserPromptSubmit hooks, for a prompt the user sent: whether one blocked it (the user is told), or
     * the context they add, as a note for the model.
     */
    /** `blocked`: the hook's reason. */
    async promptHooks(promptText: string, signal: AbortSignal): Promise<{ blocked?: string; context?: string }> {
        if (this.host.o.isSubagent || !this.settings().hooks?.UserPromptSubmit?.length) return {};
        const h = await this.run("UserPromptSubmit", { prompt: promptText }, signal);
        const blocked = h?.blocked ?? h?.stop;
        if (blocked) {
            this.hookStop = undefined;
            this.host.emit({ type: "notice", level: "warn", message: `Prompt blocked by hook: ${blocked}` });
            return { blocked };
        }
        return h?.additionalContext ? { context: `Context from a UserPromptSubmit hook:\n${h.additionalContext}` } : {};
    }

    /**
     * Run this agent's hooks for an event, with the input fields every event
     * has. Problems and systemMessages show as notices. A sub-agent's hooks
     * get its parent's session id, and its own as agent_id.
     */
    async run(event: HookEvent, payload: Record<string, unknown>, signal?: AbortSignal): Promise<HookOutcome | undefined> {
        const settings = this.host.o.settings();
        if (!settings.hooks?.[event]?.length) return undefined;
        const sub = this.host.o.subagent;
        const common: Record<string, unknown> = { session_id: sub?.parentSessionId ?? this.host.session.meta.id, permission_mode: this.host.o.mode.get(), ...(sub ? { agent_id: this.host.session.meta.id, agent_type: sub.type } : {}) };
        const effort = effortFor(this.host.model, settings.effort);
        if (effort) common.effort = { level: effort };
        const h = await runHooks(settings, event, { ...common, ...payload }, this.host.state.cwd, this.services(signal)).catch((e): HookOutcome => ({ errors: [`${event} hook failed: ${(e as Error).message}`], messages: [] }));
        for (const message of h.errors) this.host.emit({ type: "notice", level: "warn", message });
        // A hook's systemMessage is for you to read, not a problem.
        for (const message of h.messages) this.host.emit({ type: "notice", level: "info", message });
        if (h.stop && this.host.running) this.hookStop ??= h.stop;
        if (h.watchPaths) this.watchFiles()?.setDynamic(h.watchPaths);
        return h;
    }

    /** What prompt and mcp_tool hooks run on: the small model, and this agent's MCP tools. */
    services(signal?: AbortSignal): HookServices {
        const helpers = this.host.o.helpers;
        return {
            signal,
            complete: helpers?.complete
                ? async (system, prompt, sig, model) => {
                      const r = model ? await helpers.resolveModel?.(model) : undefined;
                      if (model && !r) throw new Error(`${model} isn't set up here`);
                      if (!r) return helpers.complete!(system, prompt, sig);
                      const res = await r.client.stream({ model: r.model, system, messages: [{ role: "user", content: [{ type: "text", text: redact(prompt) }] }], tools: [], maxTokens: 1024, lightweight: true, signal: sig, account: this.host.session.accountId(r.model.provider) }, () => {});
                      if (res.usage) {
                          const cost = costOf(res.usage, r.model);
                          this.host.session.recordUsage(modelRef(r.model), res.usage, cost.usd, cost.unknown);
                          this.host.emit({ type: "usage", usage: res.usage, cost, contextTokens: this.host.context.contextTokens });
                      }
                      return textOf(res);
                  }
                : undefined,
            callTool: async (server, name, input, sig) => {
                const tool = this.host.tools.find((t) => t.category === "mcp" && t.name === toolNameFor(server, name));
                if (!tool) throw new Error(`no tool ${name} on a connected MCP server "${server}"`);
                const r = await tool.run(input, this.host.calls.toolContext("", sig));
                return { text: r.content, isError: Boolean(r.isError) };
            },
            onAsync: (o) => {
                for (const message of o.errors) this.host.emit({ type: "notice", level: "warn", message });
                for (const message of o.messages) this.host.emit({ type: "notice", level: "info", message });
                if (o.additionalContext) this.host.addReminder(`Context from a background hook:\n${o.additionalContext}`);
            },
        };
    }

    /** The FileChanged watcher, once there are FileChanged hooks or paths to watch. Main agent only. */
    watchFiles(): FileWatchHooks | undefined {
        if (this.host.o.isSubagent || this.host.disposed) return undefined;
        const list = this.host.o.settings().hooks?.FileChanged ?? [];
        if (!this.fileWatch && !list.length) return undefined;
        this.fileWatch ??= new FileWatchHooks(this.host.state.projectRoot, (path, event) => void this.fileChanged(path, event));
        this.fileWatch.setConfigured(list.map((h) => h.matcher));
        return this.fileWatch;
    }

    private async fileChanged(path: string, event: FileEvent) {
        await this.run("FileChanged", { file_path: path, event });
    }

    /** The session's working directory moved (Bash cd, or the user's own shell command). */
    async cwdChanged(from: string) {
        if (from === this.host.state.cwd) return;
        this.host.emit({ type: "cwd", cwd: this.host.state.cwd });
        await this.run("CwdChanged", { old_cwd: from, new_cwd: this.host.state.cwd });
    }

    /** Settings for the hooks Cavvy runs: without the plugins' when Claude Code runs those. */
    settings(): Settings {
        const s = this.host.o.settings();
        return this.host.pluginsNative() ? withoutPluginHooks(s) : s;
    }
}
