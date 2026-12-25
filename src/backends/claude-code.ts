// Claude Code as an agent backend: the user's own installed `claude`, signed
// in by the user (their Claude plan, or whatever they set up in Claude Code).
//
// Each turn starts `claude -p` with stream-json input and output, the protocol
// Anthropic documents for driving Claude Code from another program (the Agent
// SDK speaks it too). Claude Code runs the turn with its own system prompt,
// tools and context management; Cavvy shows the stream and answers the
// permission prompts Claude Code sends over stdio (can_use_tool). Sessions
// continue with --resume.
//
// Claude Code runs sub-agents in the background by default. Their result
// comes after the turn's: Claude Code says what runs in the background
// (background_tasks_changed), when each is done (task_notification), and then
// takes a turn of its own with the report (a result with origin
// task-notification). So a run lasts until the prompts it sent are answered
// (each result names the prompt it answers, by the uuid it was sent with) and
// nothing it waits for is left in the background. Sub-agents and workflows
// run until they're done or the user stops them, as in Claude Code (no limit
// by default: backgroundTiming.maxWaitMs); background commands until their
// own timeout or the grace for one without.
//
// What this never does: read, copy or forward Claude Code's credentials (its
// keychain entry, ~/.claude/.credentials.json, CLAUDE_CODE_OAUTH_TOKEN), call
// Anthropic's API with them, or change the binary. Anthropic's terms allow an
// end user to sign in to the unmodified Claude Code binary with their own
// subscription, and forbid other programs collecting or routing requests
// through those credentials. Cavvy's own provider keys are removed from
// the CLI's environment (childEnv), so it can't be pointed at one of those.

import { homedir } from "os";
import type { AssistantMessage, ChatRequest, ModelInfo } from "../providers/types";
import { ONE_OFF_TIMEOUT_MS, oneOffAnswer, oneOffPrompt, oneOffRefusal } from "./one-off";
import { ProviderError } from "../providers/types";
import type { ProviderDef } from "../providers/registry";
import { defaultAccount } from "../providers/accounts";
import { cliEnv } from "../providers/agent-env";
import { claudeCodeWindow } from "../providers/anthropic-models";
import type { PermissionMode } from "../permissions/modes";
import { formatSkill } from "../agent/skills";
import { claudeNames, claudePrompt, forClaudeCode, skillFolder } from "./native-skills";
import { CLAUDE_CLI, JsonLinesProcess, cliMessage, extraArgs, requireCli } from "./cli";
import { backendModel, type AgentBackendClient, type BackgroundStop, type BackendResult, type BackendTurn, type BackendWake } from "./types";
import { ClaudeLive } from "./claude-live";
import type { AgentCliStatus } from "./index";
import { ClaudeTurn } from "./claude-turn";
import { isEffort } from "../config/settings";
import { STREAM_ARGS, requestId, claudeFastModeVersion, claudeRecord, claudeResponse, claudeText, claudeThinkingSummaryVersion, textBlocks, mediaBlocks } from "./claude-protocol";
import { claudeConfigDir } from "./claude-args";

/** checkAgentCli, imported when it's asked for (index.ts imports this file). */
async function checkAgentCliLazy(providerId: string, signal?: AbortSignal, accountId?: string): Promise<AgentCliStatus> {
    return (await import("./index")).checkAgentCli(providerId, signal, accountId);
}

export class ClaudeCodeBackend implements AgentBackendClient {
    readonly agentBackend = true as const;
    /** Turns running now: the main agent's, and sub-agents' on Claude Code. */
    private turns = new Set<ClaudeTurn>();
    /**
     * What each Claude Code session had spent at the end of its last run here:
     * a resumed run's totals include it. (Not kept across restarts: the first
     * resumed run after one counts the earlier runs' spend again.)
     */
    private spent = new Map<string, number>();
    /** Each limit window's last status and reset, so "close to the limit" is said once for each (Claude Code repeats it per request). */
    private limitSeen = new Map<string, string>();
    /** The sessions' live processes (src/backends/claude-live.ts), made at the first live turn. */
    private _live?: ClaudeLive;
    /** It takes over turns Claude Code starts by itself (its live sessions'). */
    readonly adoptsTurns = true;

    constructor(readonly def: ProviderDef) {}

    get live(): ClaudeLive {
        return (this._live ??= new ClaudeLive(this.def, { spending: this.spent, limitSeen: this.limitSeen }, async (accountId, signal) => ({ status: await checkAgentCliLazy(this.def.id, signal, accountId) }), (signal) => this.listModels(signal)));
    }

    /**
     * A one-off request (a prompt hook, MCP sampling, a title): Claude Code
     * answers it with its own model and sign-in, in a session of its own with
     * no tools, settings, MCP servers or session file. Its token limit isn't
     * one Claude Code takes, so maxTokens is left to the model.
     */
    async stream(req: ChatRequest): Promise<AssistantMessage> {
        const refused = oneOffRefusal(this.def.name, req);
        if (refused) throw refused;
        const bin = requireCli(this.def.id, CLAUDE_CLI);
        const model = req.model.id === "default" ? [] : ["--model", req.model.id];
        const args = [...extraArgs(this.def.id), ...STREAM_ARGS, "--tools", "", "--disable-slash-commands", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--system-prompt", req.system, ...model];
        // Without the CLI's own telemetry, update and flag requests: a title cost 0.77 -> 0.42 CPU-s to its answer (measured,
        // Linux, the bench's stand-in API), the same model answering. Only here: a session's CLI and the model list keep them.
        const env = { ...cliEnv(this.def.id, req.account ?? defaultAccount(this.def.id)), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
        const proc = new JsonLinesProcess(bin, args, { cwd: homedir(), env });
        const kill = () => void proc.kill();
        req.signal?.addEventListener("abort", kill, { once: true });
        const timer = setTimeout(kill, ONE_OFF_TIMEOUT_MS);
        try {
            proc.send({ type: "user", message: { role: "user", content: [{ type: "text", text: oneOffPrompt(req) }] }, parent_tool_use_id: null, session_id: "" }, { required: true });
            for await (const m of proc.messages()) {
                if (m.type !== "result") continue;
                if (m.is_error || m.subtype !== "success") throw new ProviderError(`${this.def.name}: ${cliMessage(String(m.result ?? m.subtype ?? "the request failed"))}`);
                return oneOffAnswer(this.def.id, req.model.id, typeof m.result === "string" ? m.result : "");
            }
            if (req.signal?.aborted) throw new ProviderError("Interrupted");
            throw new ProviderError(`${this.def.name} exited without answering${proc.stderr() ? `: ${cliMessage(proc.stderr())}` : ""}`);
        } finally {
            clearTimeout(timer);
            req.signal?.removeEventListener("abort", kill);
            void proc.kill();
        }
    }

    /**
     * Claude Code's model list, from its initialize reply: the CLI starts and
     * answers without making any API request.
     */
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
        const bin = requireCli(this.def.id, CLAUDE_CLI);
        // No settings, MCP servers or session file: this only asks for the list.
        const proc = new JsonLinesProcess(bin, [...extraArgs(this.def.id), ...STREAM_ARGS, "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"], { cwd: homedir(), env: cliEnv(this.def.id, defaultAccount(this.def.id)) });
        const kill = () => void proc.kill();
        signal?.addEventListener("abort", kill, { once: true });
        const timer = setTimeout(kill, 30_000);
        try {
            const id = requestId();
            proc.send({ type: "control_request", request_id: id, request: { subtype: "initialize" } }, { required: true });
            for await (const m of proc.messages()) {
                const r = m.type === "control_response" ? claudeResponse(m.response) : undefined;
                if (r?.request_id !== id) continue;
                if (r.subtype !== "success") throw new ProviderError(`Claude Code: ${r.error ?? "initialize failed"}`);
                const models = Array.isArray(r.response?.models) ? r.response.models : [];
                const version = r.response?.claude_code_version;
                return models.flatMap((item: unknown) => {
                    const x = claudeRecord(item);
                    const value = claudeText(x?.value);
                    if (!x || !value) return [];
                    const name = claudeText(x.displayName);
                    // What an alias stands for.
                    const resolved = claudeText(x.resolvedModel);
                    const other = resolved && resolved !== value ? resolved : undefined;
                    return [
                        backendModel(this.def.id, value, name === undefined ? undefined : `${name}${other ? ` (${other})` : ""}`, {
                            supportsFastMode: x.supportsFastMode === true && claudeFastModeVersion(version),
                            summarizesThinking: claudeThinkingSummaryVersion(version),
                            effortLevels: Array.isArray(x.supportedEffortLevels) ? x.supportedEffortLevels.filter(isEffort) : undefined,
                            // Its result says the window; until then, the size it serves the model at.
                            contextWindow: claudeCodeWindow(value) ?? claudeCodeWindow(resolved),
                            // On the account it was listed with (its model limits cover it or not).
                            ...(other ? { resolvedModel: other.slice(0, 100), resolvedFor: defaultAccount(this.def.id) } : {}),
                        }),
                    ];
                });
            }
            throw new ProviderError(`Claude Code exited without listing its models${proc.stderr() ? `: ${cliMessage(proc.stderr())}` : ""}`);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", kill);
            void proc.kill();
        }
    }

    /**
     * Stop background tasks of a session's run (these, or every one): Claude Code's stop_task. Its tasks run
     * only while its run does (until #219 PR 4 keeps the process): with none, there's nothing to stop.
     */
    async stopBackground(sessionKey: string, ids?: string[]): Promise<Record<string, BackgroundStop>> {
        const turn = [...this.turns].find((t) => t.sessionKey === sessionKey);
        if (turn) return turn.stopBackground(ids);
        if (this._live?.get(sessionKey)) return this._live.stopBackground(sessionKey, ids);
        return Object.fromEntries((ids ?? []).map((id) => [id, "unknown" as const]));
    }

    async wakeReport(w: BackendWake): Promise<string | undefined> {
        return this._live?.wakeReport(w.ref);
    }

    async restart(sessionKey: string): Promise<void> {
        await this._live?.restart(sessionKey);
    }

    async release(sessionKey: string): Promise<void> {
        await this._live?.release(sessionKey);
    }

    /** Stop every live process (Cavvy is quitting). */
    async shutdown(): Promise<void> {
        await this._live?.shutdown();
    }

    async runTurn(t: BackendTurn): Promise<BackendResult> {
        // One process per session, kept between turns (#219), unless agentCli.liveSessions is off: then one per turn, as
        // before. So too a turn nothing takes reports after (-p, the SDK runner, a sub-agent): its run waits for its
        // background work, with the bounded wait below (servers stopped at the answer, #193's timeouts), until the
        // live layer has that policy (#219 PR 5).
        // A turn Claude Code started by itself (a wake) is on the live process, whatever the setting says now: its
        // report is taken there, never asked again of a new process.
        if (t.adopt || (t.liveSessions !== false && !t.untilQuiet)) return this.live.runTurn(t);
        // A process still kept for the session (live sessions turned off since): it goes first, or it would go on
        // beside this run in the same Claude Code session (its background work reporting there).
        const kept = this._live?.get(t.sessionKey);
        if (kept) {
            const tasks = kept.tasks.running().length;
            await this._live!.release(t.sessionKey);
            if (tasks) t.sink.emit({ type: "notice", level: "warn", message: `Live sessions are off (agentCli.liveSessions), so Claude Code's process for this session was stopped, and ${tasks === 1 ? "its background task" : `its ${tasks} background tasks`} with it.` });
        }
        const bin = requireCli(this.def.id, CLAUDE_CLI);
        const key = (id: string) => `${t.accountId ?? "default"}:${id}`;
        // Cavvy's skills Claude Code doesn't read itself come as a plugin of their own, so it runs them like its own.
        const configDir = t.skills?.length ? claudeConfigDir(this.def.id, t) : undefined;
        const plugged = t.skills?.length ? forClaudeCode(t.skills, t.cwd, t.trusted, configDir) : [];
        const pluginDir = skillFolder(plugged, { plugin: true });
        // One it has under no name (the plugin couldn't be made, an untrusted project's) is pasted in, as for Cavvy's models.
        const names = claudeNames(t.skills ?? [], pluginDir ? plugged : [], t.cwd, t.trusted, configDir);
        const prompt = claudePrompt(t.prompt, t.request, t.skills ?? [], names, formatSkill, t.requestAfter);
        const turn = new ClaudeTurn(this.def, bin, { ...t, prompt }, t.resumeId ? this.spent.get(key(t.resumeId)) : undefined, this.limitSeen);
        turn.pluginDir = pluginDir;
        turn.skillNames = names;
        this.turns.add(turn);
        try {
            // The text goes last: Claude Code reads a /command only from the last block (what's before it goes along with it),
            // so with images or PDFs first, /skill and its own commands run with them attached instead of reaching the model as words.
            return await turn.run([...mediaBlocks(t.images, t.documents ?? []), ...textBlocks(prompt, t.preamble)]);
        } finally {
            this.turns.delete(turn);
            const s = turn.spending();
            if (s) this.spent.set(key(s.sessionId), s.total);
        }
    }

    /** Claude Code's own /compact, on the session being continued. */
    async compact(t: Omit<BackendTurn, "prompt" | "images"> & { instructions?: string }): Promise<BackendResult> {
        if (!t.resumeId) return { reason: "done", text: "", actions: [] };
        return this.runTurn({ ...t, prompt: `/compact${t.instructions ? ` ${t.instructions}` : ""}`, images: [] });
    }

    /** Each running turn takes its own agent's mode now (a read-only sub-agent's stays read-only). */
    setMode(_m: PermissionMode) {
        for (const turn of this.turns) turn.setMode(turn.agentMode());
        this._live?.setMode();
    }

    setIdleMode() {
        this._live?.setMode();
    }
}
