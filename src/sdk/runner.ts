// The engine behind query(): a run like `cavvy -p` (run-setup.ts), kept open
// for more prompts, with permission prompts going to canUseTool. Loaded on a
// query's first use, so importing the SDK stays cheap.

import { dirname, resolve } from "path";
import { existsSync, statSync } from "fs";
import type { Admitted, Agent, AgentEvent, PermissionRequest, PermissionResponse, TurnEndReason } from "../agent/agent";
import { findSession, listSessions } from "../agent/session-list";
import { loadCavvyEnv, preloadKeys } from "../auth/credentials";
import { cavvyHome } from "../config/paths";
import { isTrusted, projectConfigSummary, trustUntilExit } from "../config/trust";
import { PERMISSION_MODES, startMode, type PermissionMode } from "../permissions/modes";
import { BUILTIN_TOOLS } from "../tools/index";
import type { Tool } from "../tools/types";
import { isAgentBackend } from "../backends/types";
import { attachMentions } from "../agent/prompt-parts";
import { createRunAgent, endRun, setupRun, startRun, SetupError, type RunSetup } from "../run-setup";
import { messageOf, TurnTally, type MapOptions, type SDKMessage } from "./messages";
import { CavvySdkError } from "./errors";
import type { SdkTool } from "./tool";
import type { CanUseTool, Options, QueryParams, SDKUserMessage } from "./types";

export interface Sink {
    push(m: SDKMessage): void;
    /** The query is over: with a failure, the iterator throws its error (whatever was thrown, null included). */
    end(failure?: { error: unknown }): void;
}

export interface RunControl {
    interrupt(): void;
    /** Into the running turn, or the next turn when none is running. False once the query is over. */
    steer(text: string): boolean;
    setPermissionMode(mode: PermissionMode): void;
    /** Stop everything and clean up; resolves once that's done. */
    close(): Promise<void>;
    readonly sessionId: Promise<string>;
}

/** Session files open in a query of this process: a second one would write over the first. */
const openSessions = new Set<string>();

/** The .env notes have been reported (by the first query). */
let noted = false;

let envLoaded: Promise<{ legacyModel?: string; notes: string[] }> | undefined;

/** Cavvy's own .env files and stored keys, once a process, as the CLI loads them: the legacy .env model, and notes about them for the first query. */
function loadEnv(): Promise<{ legacyModel?: string; notes: string[] }> {
    return (envLoaded ??= (async () => {
        const installDir = resolve(dirname(import.meta.dir), "..");
        const env = loadCavvyEnv([resolve(cavvyHome(), ".env"), resolve(installDir, ".env")]);
        await preloadKeys();
        return env;
    })());
}

/** Tools the run adds besides the built-ins, in any folder (the Skill tool, when it has skills). */
const RESERVED_TOOLS = ["Skill"];

function checkOptions(o: Options): void {
    const fail = (m: string): never => {
        throw new CavvySdkError(m);
    };
    if (o.cwd !== undefined && (typeof o.cwd !== "string" || !existsSync(o.cwd) || !statSync(o.cwd).isDirectory())) fail(`cwd "${o.cwd}" is not a folder.`);
    if (o.permissionMode !== undefined && !PERMISSION_MODES.includes(o.permissionMode)) fail(`Unknown permissionMode "${o.permissionMode}". Use one of: ${PERMISSION_MODES.join(", ")}.`);
    if (o.maxTurns !== undefined && !(Number.isInteger(o.maxTurns) && o.maxTurns > 0)) fail("maxTurns must be a positive whole number.");
    if (o.canUseTool !== undefined && typeof o.canUseTool !== "function") fail("canUseTool must be a function.");
    const names = new Set<string>();
    for (const t of o.tools ?? []) {
        if ((t as SdkTool)?.kind !== "sdk-tool") fail("tools: make each tool with tool().");
        if (BUILTIN_TOOLS.some((b) => b.name === t.name) || RESERVED_TOOLS.includes(t.name)) fail(`tools: "${t.name}" is the name of a built-in tool. Pick another name.`);
        if (names.has(t.name)) fail(`tools: two tools are named "${t.name}".`);
        names.add(t.name);
    }
}

/** A tool() as the agent's Tool. */
function toAgentTool(t: SdkTool): Tool<any> {
    const readOnly = Boolean(t.options.readOnly);
    return {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        // Allowed without a prompt (deny and ask rules still apply).
        category: "meta",
        readOnly,
        title: (input) => {
            try {
                return t.options.title?.(input) ?? t.name;
            } catch {
                return t.name;
            }
        },
        validate: (_input, ctx) => (!readOnly && ctx.mode() === "plan" ? `Plan mode is active: ${t.name} isn't marked read-only, so it can't run until the plan is approved.` : undefined),
        run: async (input, ctx) => {
            try {
                const r = await t.handler(input, { signal: ctx.signal, cwd: ctx.state.cwd });
                if (typeof r === "string") return { content: r };
                if (r && typeof r === "object" && typeof r.content === "string") return { content: r.content, isError: Boolean(r.isError) };
                return { content: `${t.name} returned ${r === undefined ? "nothing" : "a value that isn't a string or { content }"}.`, isError: true };
            } catch (e) {
                return { content: `${t.name} failed: ${(e as Error)?.message ?? String(e)}`, isError: true };
            }
        },
    };
}

function textOfInput(m: SDKUserMessage): string {
    if (typeof m === "string") return m;
    if (m && typeof m === "object" && m.type === "user" && typeof m.content === "string") return m.content;
    throw new CavvySdkError('A prompt message must be a string or { type: "user", content: string }.');
}

/** Lifecycle, input queue, and turn loop for a single query(). */
class QueryRunner {
    private readonly o: Options;
    private readonly prompt: QueryParams["prompt"];
    private readonly sink: Sink;
    private readonly closed = new AbortController();
    private turn: AbortController | undefined;
    private pendingMode: PermissionMode | undefined;
    /** Turns can still start: false once the last one ended (or the query is closing). */
    private accepting = true;
    /** Prompts not started yet, in order: each one is a turn. */
    private readonly pending: string[] = [];
    /** Messages for the running turn (steer()), taken between its steps. */
    private readonly steering: string[] = [];
    private wake: (() => void) | undefined;
    private setMode: ((m: PermissionMode) => void) | undefined;
    /** The run's agent, once it has one. */
    private agent: Agent | undefined;
    private setup: RunSetup | undefined;
    private started: Promise<unknown> | undefined;
    private held: string[] | undefined;
    private tally: TurnTally | undefined;
    // Warnings from before the init message wait for it: init comes first.
    private early: { message: string; level: "info" | "warn" }[] | undefined = [];
    private resolveId!: (id: string) => void;
    private rejectId!: (e: unknown) => void;
    readonly sessionId: Promise<string>;
    private readonly userAbort: AbortSignal | undefined;
    private readonly onUserAbort: () => void;
    // ---- input: a string is one turn; an iterable is read from the start, alongside the turns.
    private inputDone = false;
    /** The input iterable threw: what it threw, kept as is (a falsy value too). */
    private inputFailure: { error: unknown } | undefined;
    private reading = false;
    private readonly done: Promise<void>;

    private readonly poke = () => {
        const w = this.wake;
        this.wake = undefined;
        w?.();
    };

    // Hooks also tell (level info) what they did.
    private readonly warn = (message: string, level: "info" | "warn" = "warn") =>
        this.early ? this.early.push({ message, level }) : this.sink.push({ type: "system", subtype: "notice", level, message });

    constructor(params: QueryParams, sink: Sink) {
        this.o = params.options ?? {};
        this.prompt = params.prompt;
        this.sink = sink;
        this.sessionId = new Promise<string>((res, rej) => ((this.resolveId = res), (this.rejectId = rej)));
        this.sessionId.catch(() => {});

        this.userAbort = this.o.abortController?.signal;
        this.onUserAbort = () => this.closed.abort();
        if (this.userAbort?.aborted) this.closed.abort();
        else this.userAbort?.addEventListener("abort", this.onUserAbort, { once: true });
        this.closed.signal.addEventListener("abort", () => this.turn?.abort(), { once: true });
        this.closed.signal.addEventListener("abort", this.poke, { once: true });

        this.done = this.run().then(
            () => ((this.accepting = false), this.sink.end()),
            (e) => ((this.accepting = false), this.sink.end({ error: e })),
        );
    }

    /** Public control handle for this query; safe to call at any point, including after it ended. */
    control(): RunControl {
        return {
            interrupt: () => this.turn?.abort(),
            steer: (text) => {
                if (!this.accepting || this.closed.signal.aborted) return false;
                if (this.turn) {
                    this.steering.push(text);
                    // A backend that can (Codex) takes it into the running turn now.
                    this.agent?.queueChanged();
                } else {
                    this.pending.push(text);
                    this.poke();
                }
                return true;
            },
            setPermissionMode: (m) => {
                if (!PERMISSION_MODES.includes(m)) throw new CavvySdkError(`Unknown permission mode "${m}".`);
                if (this.setMode) this.setMode(m);
                else this.pendingMode = m;
            },
            close: async () => {
                this.closed.abort();
                await this.done;
            },
            sessionId: this.sessionId,
        };
    }

    /** Those `steering` holds that their hooks let go; one they block is dropped (the hook's warning says so). */
    private async admitSteering(admit: (text: string) => Promise<Admitted>): Promise<Admitted[]> {
        const take = this.steering.slice();
        const admitted: Admitted[] = [];
        for (const text of take) {
            const a = await admit(text);
            if (a.admission === "stopped") return [];
            admitted.push(a);
        }
        // Only steer() adds to it meanwhile, at the end.
        this.steering.splice(0, take.length);
        return admitted.filter((a) => a.admission === "go");
    }

    /** Pumps the prompt string or async iterable into `pending` alongside the turn loop. */
    private readInput(): void {
        if (this.reading) return;
        this.reading = true;
        if (typeof this.prompt === "string") {
            this.pending.unshift(this.prompt);
            this.inputDone = true;
            return;
        }
        const it = this.prompt[Symbol.asyncIterator]();
        // Closing doesn't wait for a message that may never come.
        const stop = () =>
            void Promise.resolve()
                .then(() => it.return?.())
                .catch(() => {});
        this.closed.signal.addEventListener("abort", stop, { once: true });
        void (async () => {
            try {
                while (!this.closed.signal.aborted) {
                    const r = await it.next();
                    if (r.done || this.closed.signal.aborted) break;
                    this.pending.push(textOfInput(r.value));
                    this.poke();
                }
            } catch (e) {
                if (!this.closed.signal.aborted) {
                    this.inputFailure = { error: e };
                    this.closed.abort();
                }
            } finally {
                this.inputDone = true;
                this.closed.signal.removeEventListener("abort", stop);
                this.poke();
            }
        })();
    }

    /** Decides folder trust for this query without permanently trusting a folder that only lacks config today. */
    private resolveTrust(cwd: string): boolean {
        // Trust, as `cavvy -p`, but a folder trusted for having nothing to protect is trusted for
        // this query only: one that has project configuration by the next query is judged again.
        let trusted = this.o.trusted;
        // Said by the caller, as the user saying yes to the trust prompt: agent CLIs get the project's configuration too.
        if (trusted) trustUntilExit(cwd);
        else if (trusted === undefined) {
            const found = projectConfigSummary(cwd);
            trusted = isTrusted(cwd) || !found.length;
            if (!trusted) this.warn(`This folder isn't trusted, so ${found.join(", ")} and its memory files are ignored (except deny/ask rules). Pass trusted: true, or run cavvy there once to trust it.`);
        }
        return Boolean(trusted);
    }

    /** Locates the session file to resume or continue and ensures no other query holds it open. */
    private resolveResumeFile(cwd: string): string | undefined {
        let resumeFile: string | undefined;
        if (this.o.resume !== undefined) {
            resumeFile = findSession(cwd, this.o.resume);
            if (!resumeFile) throw new CavvySdkError(`No session matching "${this.o.resume}" in ${cwd}.`);
        } else if (this.o.continue) resumeFile = listSessions(cwd, 1)[0]?.file;
        if (resumeFile && openSessions.has(resumeFile)) throw new CavvySdkError(`Session ${this.o.resume ?? resumeFile} is open in another query in this process. Close that one first.`);
        return resumeFile;
    }

    /** Initializes run setup, locks its session files in `openSessions`, and resolves `sessionId`. */
    private async initializeSetup(cwd: string, trusted: boolean, resumeFile: string | undefined, legacyModel: string | undefined): Promise<RunSetup> {
        try {
            this.setup = await setupRun({
                cwd,
                trusted,
                modelRef: this.o.model,
                fallbackModel: legacyModel,
                resumeFile,
                allowedTools: this.o.allowedTools ?? [],
                disallowedTools: this.o.disallowedTools ?? [],
                addDirs: this.o.additionalDirectories ?? [],
                effort: this.o.effort,
                fastMode: this.o.fastMode,
                settings: this.o.settings,
                persist: this.o.persistSession ?? true,
                warn: this.warn,
                onUsage: (u, usd) => this.tally?.addUsage(u, usd),
            });
        } catch (e) {
            throw e instanceof SetupError ? new CavvySdkError(e.message.replace("pass --model provider:model", 'set the model option ("provider:model")')) : e;
        }
        const s = this.setup;
        // An unsaved copy holds its original too: the copy forks the original's agent backend sessions.
        const files = [s.session.path, ...(s.original ? [s.original.path] : [])];
        if (files.some((f) => openSessions.has(f))) throw new CavvySdkError(`Session ${s.original?.meta.id ?? s.session.meta.id} is open in another query in this process. Close that one first.`);
        this.held = files;
        for (const f of files) openSessions.add(f);
        this.resolveId(s.session.meta.id);
        return s;
    }

    /** Configures permission mode, SDK tools, and event/permission hooks, then creates the agent. */
    private buildAgent(s: RunSetup, cwd: string): { mode: PermissionMode; backend: boolean; toolNames: string[] } {
        // ---- permission mode: options > settings (bypass from settings only from the user's own, or from options.settings)
        const start = startMode(this.pendingMode ?? this.o.permissionMode, s.settings, cwd, this.o.settings?.permissions?.defaultMode === "bypassPermissions");
        let mode = start.mode;
        if (start.ignoredBypass) this.warn("Ignored defaultMode bypassPermissions from project settings; only your user settings or the permissionMode option can enable it.");
        this.setMode = (m) => {
            const from = mode;
            mode = m;
            // As the terminal does: a backend's running turn takes it, and the model hears of it.
            this.agent?.noteModeChange(from, m);
        };

        const custom = (this.o.tools ?? []).map(toAgentTool);
        const backend = isAgentBackend(s.client);
        if (custom.length && backend) this.warn(`${s.provider.name} runs its own tools, so the SDK tools (${custom.map((t) => t.name).join(", ")}) aren't offered to it.`);
        const tools = () => [...s.tools(), ...custom];

        const map: MapOptions = { sessionId: s.session.meta.id, thinking: true, partial: Boolean(this.o.includePartialMessages), subagents: true };
        const emit = (e: AgentEvent) => {
            this.tally?.observe(e);
            const m = messageOf(e, map);
            if (m) this.sink.push(m);
        };
        const ask = this.o.canUseTool;
        this.agent = createRunAgent(s, {
            mode: { get: () => mode, set: (m) => (mode = m) },
            tools,
            maxTurns: this.o.maxTurns,
            appendSystemPrompt: this.o.appendSystemPrompt,
            host: {
                emit,
                askPermission: ask ? (req) => askVia(ask, req, this.turn?.signal ?? this.closed.signal, emit, (name) => this.tally?.denials.push(name)) : undefined,
                ui: {
                    askQuestion: async () => undefined,
                    unattended: true,
                    approvePlan: async () => ({ approved: false, unattended: true, feedback: "This run can't approve plans. Give the complete plan as your final answer." }),
                },
                // Their UserPromptSubmit hooks run while they're still here: stopped meanwhile, they start the next turn.
                drainQueued: (_record, admit) => (admit ? this.admitSteering(admit) : this.steering.splice(0)),
            },
        });
        return { mode, backend, toolNames: backend ? [] : tools().map((t) => t.name) };
    }

    /** Emits the system init message first, then flushes any startup notices buffered ahead of it. */
    private emitInitAndEarlyNotices(s: RunSetup, cwd: string, mode: PermissionMode, backend: boolean, toolNames: string[]): void {
        this.sink.push({
            type: "system",
            subtype: "init",
            session_id: s.session.meta.id,
            cwd,
            model: s.ref,
            permission_mode: mode,
            tools: toolNames,
            ...(backend ? { agent_backend: s.provider.name } : {}),
            mcp_servers: [...s.mcp.servers.values()].map((m) => ({ name: m.name, status: m.status })),
        });
        const notes = this.early!;
        this.early = undefined;
        for (const n of notes) this.warn(n.message, n.level);
    }

    /** Expands mentions and runs one prompt turn, pushing its result unless the input stream failed. */
    private async runTurn(s: RunSetup, cwd: string, prompt: string): Promise<void> {
        this.turn = new AbortController();
        this.tally = new TurnTally();
        let reason: TurnEndReason;
        try {
            // As in `cavvy -p`; nobody answers a server's form here, so those are declined.
            const { parts, notices } = await attachMentions(prompt, { state: s.toolState, roots: [cwd, ...(s.settings.permissions?.additionalDirectories ?? [])], checker: s.checker, mcp: s.mcp, signal: this.turn.signal });
            for (const n of notices) this.warn(n);
            reason = await this.agent!.run(parts, { signal: this.turn.signal, display: prompt });
        } catch (e) {
            reason = this.turn.signal.aborted ? "aborted" : "error";
            if (reason === "error") this.tally.errors.push((e as Error)?.message ?? String(e));
        }
        // A turn stopped because the input failed has no result: the query throws that failure instead.
        if (!this.inputFailure) this.sink.push(this.tally.result(reason, s.session.meta.id, s.ref));
        this.tally = undefined;
        this.turn = undefined;
        // Sent too late for the turn to take: the next turn.
        this.pending.unshift(...this.steering.splice(0));
    }

    /** Runs queued prompts in order until the input finishes or the query closes. */
    private async runTurns(s: RunSetup, cwd: string): Promise<void> {
        while (!this.closed.signal.aborted) {
            if (!this.pending.length) {
                if (this.inputDone) break;
                await new Promise<void>((r) => (this.wake = r));
                continue;
            }
            await this.runTurn(s, cwd, this.pending.shift()!);
        }
        // At once: a steer() said yes to after this would never run.
        this.accepting = false;
    }

    /** Stops input, tears down the run, and releases session locks on exit. */
    private async cleanup(): Promise<void> {
        // The input stops with the query (its generator's finally runs once it next yields or returns).
        this.closed.abort();
        this.userAbort?.removeEventListener("abort", this.onUserAbort);
        if (this.setup) {
            await endRun(this.setup, this.agent, this.started, this.warn).catch(() => {});
            this.setup.session.release();
        }
        for (const f of this.held ?? []) openSessions.delete(f);
        this.rejectId(new CavvySdkError("The query ended before its session started."));
    }

    private async run(): Promise<void> {
        try {
            checkOptions(this.o);
            const cwd = resolve(this.o.cwd ?? process.cwd());
            this.readInput();
            const env = await loadEnv();
            if (!noted) for (const n of env.notes) this.warn(n);
            noted = true;

            const trusted = this.resolveTrust(cwd);
            const resumeFile = this.resolveResumeFile(cwd);
            if (this.closed.signal.aborted) {
                if (this.inputFailure) throw this.inputFailure.error;
                return;
            }

            const s = await this.initializeSetup(cwd, trusted, resumeFile, env.legacyModel);
            const { mode, backend, toolNames } = this.buildAgent(s, cwd);
            this.emitInitAndEarlyNotices(s, cwd, mode, backend, toolNames);
            this.started = startRun(s, this.warn);
            await this.runTurns(s, cwd);
            if (this.inputFailure) throw this.inputFailure.error;
        } catch (e) {
            // What was said before it failed (an MCP server that didn't start, say) still helps.
            for (const n of this.early ?? []) this.sink.push({ type: "system", subtype: "notice", level: n.level, message: n.message });
            this.early = undefined;
            this.rejectId(e);
            throw e;
        } finally {
            await this.cleanup();
        }
    }
}

/** One query. Its methods are safe to call at any point, including after it ended. */
export function startQuery(params: QueryParams, sink: Sink): RunControl {
    return new QueryRunner(params, sink).control();
}

/** A permission prompt, answered by canUseTool. Gives up (denies) when the turn ends first. */
async function askVia(ask: CanUseTool, req: PermissionRequest, turnSignal: AbortSignal, emit: (e: AgentEvent) => void, denied: (tool: string) => void): Promise<PermissionResponse> {
    const signal = req.signal ? AbortSignal.any([req.signal, turnSignal]) : turnSignal;
    if (signal.aborted) return { allow: false };
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<undefined>((r) => {
        onAbort = () => r(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        const answer = await Promise.race([
            Promise.resolve().then(() =>
                ask(req.tool.name, structuredClone(req.input ?? {}), {
                    signal,
                    title: req.title,
                    reason: req.decision.reason,
                    suggestions: [...(req.decision.suggestions ?? [])],
                    toolUseId: req.callId,
                    agent: req.agentLabel,
                }),
            ),
            aborted,
        ]);
        if (!answer) return { allow: false };
        if (answer.behavior === "allow") return { allow: true, ...(answer.rules?.length ? { rules: answer.rules, scope: "session" as const } : {}) };
        denied(req.tool.name);
        return { allow: false, ...(answer.message?.trim() ? { feedback: answer.message } : {}) };
    } catch (e) {
        denied(req.tool.name);
        const message = (e as Error)?.message ?? String(e);
        emit({ type: "notice", level: "warn", message: `canUseTool failed for ${req.title}, so the call was denied: ${message}` });
        return { allow: false, feedback: `The permission check failed (${message}), so this call was denied.`, unanswered: true };
    } finally {
        signal.removeEventListener("abort", onAbort!);
    }
}
