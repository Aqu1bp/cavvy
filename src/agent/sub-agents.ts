// The agents this one starts: a Task's child on a session of its own, tasks in the background, and how each one's report reaches the model.
import type { Tool, ToolState } from "../tools/types";
import { MCP_SERVER_NAME } from "../config/name";
import { nestedAgentLabel, readOnlyBackendMode } from "./backend-events";
import { untilAborted } from "./request-errors";
import { ComputerSession } from "../computer/session";
import { buildSystemPrompt, SUBAGENT_CORE, EXPLORE_APPEND } from "./system-prompt";
import { isTrusted } from "../config/trust";
import { mcpToolMatches } from "../permissions/rules";
import { EXPLORE_TOOLS } from "../tools/index";
import { THEME_TOOL_NAMES } from "../themes/tools";
import { NOTE_TOOL_NAMES } from "../tools/suggestion-note-tools";
import { SUGGEST_TOOL_NAMES } from "../tools/suggest-tools";
import { SESSION_TOOL_NAMES } from "../tools/session-tools";
import { CRON_TOOL_NAMES } from "./schedule-tools";
import { SERVER_TOOL_NAMES } from "../tools/server-tools";
import { APP_TITLE } from "../config/paths";
import { createAgentWorktree, type AgentServers, startAgentServers, fromServers, keepLocal, withAgentHooks, childMode, type WorktreeOutcome, finishAgentWorktree, worktreeNote } from "./subagent-setup";
import type { AgentWorktree } from "./subagent-setup";
import { modelRef, parseModelRef, assistantText, type ModelInfo, type ProviderClient } from "../providers/types";
import { loadAgents, type AgentDef, DEFAULT_MAX_TURNS, findSkill, agentMemoryDir, agentMemoryPrompt, readAgentMemory } from "./agents";
import { reminder } from "./turn-notes";
import type { UserContent } from "../providers/types";
import { getProvider } from "../providers/registry";
import { endedText, delegatedInfo } from "./background";
import { redact } from "../util/redact";
import { Session } from "./session";
import { reportKey } from "./session-lines";
import { isAgentBackend } from "../backends/types";
import { Delegations, type DelegatedTask, wasStopped, type ChildRequest, taskReport, WAIT_ENDED, type ChildResult, taskStatusText, type TaskDoing, inheritedEffort } from "./delegation";
import type { Agent, PermissionRequest, PermissionResponse, AgentEvent, TurnEndReason, AgentOptions } from "./agent";
import type { ToolCalls } from "./tool-calls";
import type { AgentHooks } from "./agent-hooks";
import { sameCli } from "../backends/defs";
import type { TurnSnapshots } from "./turn-snapshots";

/** What of its agent's options a sub-agent has as they are. */
type Inherited = "approvedMcpServers" | "checker" | "classifier" | "context" | "helpers" | "listings" | "skills" | "trusted";
/** Each of an agent's options, said: one added to them doesn't reach a sub-agent, or fail to, by being forgotten here. */
type EveryOption = { [K in keyof Required<AgentOptions>]: AgentOptions[K] };

/** What it needs of the agent. */
export interface SubAgentsHost {
    addReminder(text: string): void;
    readonly calls: Pick<ToolCalls, "requestContext">;
    readonly client: ProviderClient;
    readonly disposed: boolean;
    emit(e: AgentEvent): void;
    fastMode(): boolean;
    readonly hooks: Pick<AgentHooks, "run">;
    readonly liveSessions: boolean;
    readonly model: ModelInfo;
    noteReach(e: AgentEvent): void;
    readonly o: Pick<AgentOptions, Inherited | "host" | "isSubagent" | "mode" | "nativeWebSearch" | "sessionMode" | "settings">;
    readonly oneShot: boolean;
    projectTrusted(): boolean | undefined;
    readonly running: boolean;
    runningCliTasks(): { provider: string; accountId: string }[];
    readonly session: Session;
    spawn(o: AgentOptions): Agent;
    readonly state: Pick<ToolState, "browser" | "computer" | "cwd" | "fileHistory" | "fileState" | "lends" | "lsp" | "projectRoot" | "secrets" | "session" | "shells" | "simulator" | "wakes">;
    readonly tools: Tool<any>[];
    readonly turnSnapshots?: Pick<TurnSnapshots, "make">;
}

/** One sub-agent's run: what was asked for, what it runs on and where. */
interface ChildRun {
    callId: string;
    req: ChildRequest;
    signal: AbortSignal;
    type: string;
    def: AgentDef;
    model: ModelInfo;
    client: ProviderClient;
    effort: ReturnType<typeof inheritedEffort>;
    /** It runs on an agent CLI. */
    backend: boolean;
    label: string;
    worktree?: AgentWorktree;
    cwd: string;
    projectRoot: string;
    /** What it couldn't set up, shown under it. */
    notes: string[];
    /** Background shells it starts (in the shared list): stopped with it if it's stopped. */
    shellsStarted: Set<string>;
    lastError?: string;
}

interface ChildPrompt {
    own: string;
    checkout?: string;
    memoryDir?: string;
}

const maxTurnsOf = (def: AgentDef) => def.maxTurns ?? DEFAULT_MAX_TURNS;

/** Tells whoever watches a task its last step, and what it waits for the user to approve (the first, where several wait). */
function childDoing(doing?: (d: TaskDoing) => void) {
    let last: TaskDoing["step"];
    const asks = new Set<{ title: string }>();
    const oneLine = (title: string) => {
        const s = redact(title).replace(/\s+/g, " ").trim();
        return s.length > DOING_CHARS ? `${s.slice(0, DOING_CHARS - 1)}…` : s;
    };
    const tell = () => {
        const [first] = asks;
        doing?.({ ...(last ? { step: last } : {}), ...(first ? { asking: first.title } : {}) });
    };
    return {
        step(title: string) {
            if (!doing) return;
            last = { title: oneLine(title), at: Date.now() };
            tell();
        },
        /** Returns what to call once it's answered. */
        asking(title: string): () => void {
            const waiting = { title: oneLine(title) };
            asks.add(waiting);
            tell();
            return () => {
                asks.delete(waiting);
                tell();
            };
        },
    };
}

export class SubAgents {
    constructor(private readonly host: SubAgentsHost) {}

    /** Tasks a backend (Claude Code, Codex) delegated to other models through Cavvy's MCP tools. */
    delegations?: Delegations;

    /** Stops the delegated tasks still running: those, to wait for. */
    close() {
        return this.delegations?.close() ?? [];
    }

    /** Sub-agents running now (Task, delegated tasks). */
    children = new Set<Agent>();

    /** Where each of its sub-agents works (by its call's id), as it last said or was started in: its commands run there. */
    subCwd = new Map<string, string>();

    tasks(): Delegations {
        return (this.delegations ??= new Delegations(
            (req, signal, doing) => this.runChild(req.callId ?? "", req, signal, doing),
            (t) => this.taskSettled(t),
            () => this.host.o.host.backgroundChanged?.(),
            (t) => this.taskTold(t),
        ));
    }

    /**
     * A finished task's report comes to the agent by itself: into the turn running, or in one of its own. Not where
     * nothing can start a turn (-p), nor with the kill switch off: it goes with the next prompt then.
     */
    get reportsBack(): boolean {
        return Boolean(this.host.state.wakes) && !this.host.o.isSubagent && !this.host.oneShot && this.host.liveSessions;
    }

    private taskSettled(t: DelegatedTask) {
        if (t.delivered || this.host.disposed) return;
        if (this.reportsBack) {
            // Kept with the session at once, until the agent has it: whatever closes meanwhile, it isn't lost.
            const text = taskEndedNote(t, isAgentBackend(this.host.client));
            this.host.session.holdReport(t, text);
            // A call waiting on it gives its result, a moment from now: only what none gave comes by itself.
            setTimeout(() => this.reportTask(t, text), 0);
        }
        // Finished while nothing was running: its result goes with the next prompt.
        else if (!this.host.running) this.deliverTasks();
    }

    /** A task ended and no call has its report: the agent is woken for it. */
    private reportTask(t: DelegatedTask, text: string) {
        if (t.delivered || this.host.disposed) return;
        const key = reportKey(t);
        // Stopped, by the user or by the agent: no news worth a turn. It's told with the next prompt.
        if (wasStopped(t)) return;
        this.host.state.wakes?.push({
            source: "task",
            key,
            label: redact(endedText(delegatedInfo(t))),
            text,
            unlimited: true,
            saved: true,
            taken: (yes) => {
                t.delivered = yes;
                if (yes) return void this.host.session.takenReports.add(key);
                this.host.session.takenReports.delete(key);
                if (!this.host.session.heldReports.has(key)) this.host.session.holdReport(t, text);
            },
        });
    }

    /** The agent has a task's report (a call gave it, or it goes with a prompt): nothing else brings it. */
    private taskTold(t: DelegatedTask) {
        this.host.state.wakes?.drop(reportKey(t));
        // A CLI has its call's answer now; Cavvy's own turn stores it with the round's other results.
        if (isAgentBackend(this.host.client)) this.host.session.reportTold(reportKey(t));
        else this.host.session.takenReports.add(reportKey(t));
    }

    /** Results the backend hasn't been given go with the next prompt (at turn end, or when they come in later). */
    deliverTasks(notify = true) {
        const backend = isAgentBackend(this.host.client);
        const name = backend ? (getProvider(this.host.model.provider)?.name ?? this.host.model.provider) : (this.host.model.name ?? this.host.model.id);
        for (const t of this.delegations?.undelivered() ?? []) {
            this.delegations!.deliver(t);
            this.host.addReminder(taskEndedNote(t, backend));
            // The window announces it (notifyBackground), unless the kill switch is off (liveSessions): then a line, as before.
            if (notify && (!this.host.o.host.announcesBackgroundEnds || !this.host.liveSessions)) this.host.emit({ type: "notice", level: "info", message: `${backend ? "Delegated" : "Background"} task ${t.id} "${t.description}" (${t.model}) ${t.status === "done" ? "finished" : t.status}. Its result goes to ${name} with your next message.` });
        }
    }

    /** Reports kept with the session that no agent was given (it was closed, or Cavvy quit, before they were): they go with this prompt. */
    deliverHeld() {
        if (this.host.o.isSubagent) return;
        for (const [key, text] of this.host.session.heldReports) {
            // The turn's own, or among what goes with it already.
            if (this.host.session.takenReports.has(key)) continue;
            this.host.addReminder(text);
            this.host.state.wakes?.drop(key);
            this.host.session.takenReports.add(key);
        }
    }

    /** Background tasks that ended while this turn's tools ran: their results go with the tool results (one that wakes the agent comes as its wake, takeWakes). */
    takeTaskResults(): UserContent[] {
        if (isAgentBackend(this.host.client)) return [];
        return (this.delegations?.undelivered() ?? []).filter((t) => !this.reportsBack || wasStopped(t)).map((t) => {
            this.delegations!.deliver(t);
            return reminder(taskEndedNote(t, false));
        });
    }

    /** At the end of a turn of Cavvy's own: background tasks still running say where their results will go. */
    noteRunningTasks() {
        if (this.host.o.isSubagent) return;
        // One that finished while the model was answering: said now, and its result goes with the next prompt.
        if (!this.reportsBack) this.deliverTasks();
        const running = this.delegations?.running().length ?? 0;
        if (!running) return;
        this.host.emit({ type: "notice", level: "info", message: `${running} background task${running === 1 ? " is" : "s are"} still running. ${this.whenTasksEnd(running, this.host.model.name ?? this.host.model.id)}` });
    }

    /** What follows once the tasks still running at a turn's end finish. */
    whenTasksEnd(running: number, name: string): string {
        if (this.reportsBack) return `${name} goes on when ${running === 1 ? "it finishes" : "they finish"}.`;
        return `${running === 1 ? "Its result goes" : "Their results go"} to ${name} with your next message (/tasks shows them, /tasks stop stops them).`;
    }

    /** The user interrupted the turn: stop the delegated tasks it waits on (not those in the background, #228). */
    cancelTasks() {
        if (!this.host.liveSessions) {
            // The kill switch: as before #228, interrupting a turn stops every delegated task, those in the background too.
            const all = this.delegations?.cancelAll() ?? 0;
            if (all) this.host.emit({ type: "notice", level: "info", message: `Stopped ${all} delegated task${all === 1 ? "" : "s"}.` });
            return;
        }
        const n = this.delegations?.cancelForeground() ?? 0;
        if (n) this.host.emit({ type: "notice", level: "info", message: `Stopped ${n} delegated task${n === 1 ? "" : "s"}.` });
        const left = this.delegations?.running().filter((t) => !t.controller.signal.aborted).length ?? 0;
        if (left) this.host.emit({ type: "notice", level: "info", message: `${left} background task${left === 1 ? " keeps" : "s keep"} running (/tasks stop stops ${left === 1 ? "it" : "them"}).` });
    }

    /** Children, and the CLI's own background work, keep the accounts they started with even when the parent switches. */
    childUsesAccount(provider: string, id: string): boolean {
        return this.host.runningCliTasks().some((t) => sameCli(t.provider, provider) && t.accountId === id)
            || [...this.children].some((child) => child.session.accountId(provider) === id || child.subagents.childUsesAccount(provider, id));
    }

    async runSubagent(callId: string, opts: { description: string; prompt: string; agentType?: string; model?: string; background?: boolean }, signal: AbortSignal): Promise<{ report: string; isError?: boolean; model?: string; background?: boolean }> {
        const agent = opts.agentType || "general-purpose";
        const def = loadAgents(this.host.state.projectRoot, this.host.projectTrusted()).find((a) => a.name === agent);
        const req: ChildRequest = { description: opts.description, prompt: opts.prompt, agent, model: opts.model, callId, def };
        // A one-shot run (-p) ends with this turn: nothing would be there to take a background result.
        if (def && (opts.background || def.background) && !this.host.oneShot) return this.startBackground(req, def, signal);
        // Only where a report can come by itself: else its result would have to wait for a next prompt that may not come.
        const ran = def && this.reportsBack ? await this.runWaited(req, def, signal) : await this.runChild(callId, req, signal);
        if ("id" in ran && ran.status === "running") return { report: `${taskReport(ran)}\n\n${WAIT_ENDED} ${TASK_REPORTS}`, model: ran.model, background: true };
        // It ended as the message came: this is its result, and nothing else brings it.
        if ("id" in ran) this.tasks().deliver(ran);
        const r = "id" in ran ? ran.result! : ran;
        if (r.status === "cancelled") return { report: "The sub-agent was interrupted by the user.", model: r.model };
        if (r.status === "failed") return { report: r.report, isError: true, model: r.model };
        return { report: r.report, model: r.model };
    }

    /** A Task the model waits on: its result, or the task it became when the user sent a message meanwhile (the model reads that first). */
    private async runWaited(req: ChildRequest, def: AgentDef, signal: AbortSignal): Promise<ChildResult | DelegatedTask> {
        // Taken before anything is awaited: a message that comes while it's being set up counts.
        const mark = this.tasks().mark();
        return this.tasks().runHeld({ ...req, model: req.model ?? (def.model && def.model !== modelRef(this.host.model) ? await this.typeModel(def.model) : modelRef(this.host.model)), writes: !def.readOnly && def.isolation !== "worktree" }, signal, mark);
    }

    /** The model an agent type's task runs on, for its row and report: the type's own where that's set up, else this one. */
    private async typeModel(own: string): Promise<string> {
        return (await this.host.o.helpers?.resolveModel?.(own)) ? own : modelRef(this.host.model);
    }

    /** Times every background task was stopped (stopBackground): a Task being set up meanwhile doesn't start. */
    backgroundStops = 0;

    /** A Task in the background: it returns now, and the result comes with the next tool results or prompt. */
    private async startBackground(req: ChildRequest, def: AgentDef, signal: AbortSignal): Promise<{ report: string; isError?: boolean; model?: string; background?: boolean }> {
        // Taken before anything is awaited: a Stop (Esc, /tasks stop) while it's being set up means it doesn't start (#259).
        const generation = this.tasks().generation;
        const stops = this.backgroundStops;
        // (Nothing is awaited where it needn't be: a TaskStatus in the same response finds it.)
        const model = req.model ?? (def.model && def.model !== modelRef(this.host.model) ? await this.typeModel(def.model) : modelRef(this.host.model));
        if (signal.aborted) return { report: "The user stopped this turn while the background task was being set up, so it wasn't started.", isError: true, model };
        if (stops !== this.backgroundStops) return { report: "The user stopped the background tasks while this one was being set up, so it wasn't started.", isError: true, model };
        const t = this.tasks().start({ ...req, model, generation, writes: !def.readOnly && def.isolation !== "worktree" }, { status: "TaskStatus", cancel: "/tasks stop (the user's)" });
        if (typeof t === "string") return { report: t, isError: true, model };
        return { report: `Started background task ${t.id} "${t.description}" (${t.agent} on ${t.model}). ${TASK_REPORTS}`, model, background: true };
    }

    /** The TaskStatus tool: a background task's result or state, or all of them. */
    async taskStatus(id: string | undefined, waitMs: number, signal: AbortSignal): Promise<{ text: string; isError?: boolean }> {
        const none = "No background tasks were started in this session.";
        if (!this.delegations) return { text: none, isError: Boolean(id) };
        return taskStatusText(this.delegations, id, waitMs, signal, this.delegations.mark(), none);
    }

    /**
     * Run a sub-agent on its own fresh session: on the model asked for, the
     * agent type's, or this agent's. It shares this agent's permission mode
     * (unless its definition sets one), rules and prompts (labeled with its
     * task), and its spend is added to this session's. What its definition
     * adds (src/agent/agents.ts) is set up here: a worktree, its own MCP
     * servers, hooks, skills and memory.
     */
    async runChild(callId: string, req: ChildRequest, signal: AbortSignal, doing?: (d: TaskDoing) => void): Promise<ChildResult> {
        const started = Date.now();
        const chosen = await this.chooseChild(req);
        const refused = (report: string, model = req.model ?? modelRef(this.host.model)): ChildResult => ({ status: "failed", report, model, tokens: 0, durationMs: Date.now() - started });
        if (typeof chosen === "string") return refused(chosen);
        const { def, model } = chosen;
        const c: ChildRun = {
            ...chosen, callId, req, signal, notes: [], shellsStarted: new Set(),
            // Prompts and progress name the model when it isn't this agent's.
            label: modelRef(model) !== modelRef(this.host.model) ? `${req.description} (${modelRef(model)})` : req.description,
            cwd: this.host.state.cwd, projectRoot: this.host.state.projectRoot,
        };
        const noWorktree = await this.makeWorktree(c);
        if (noWorktree) return refused(noWorktree);
        this.subCwd.set(callId, c.cwd);
        const servers = await this.startServers(c);
        const prompt = this.childPrompt(c, servers);
        const session = await this.childSession(c, prompt);
        const computer = ComputerSession.of(this.host.state).fork();
        const child = this.host.spawn(this.childOptions(c, { session, computer, prompt, tools: this.childTools(def, servers), told: childDoing(doing) }));
        let reason: TurnEndReason;
        try {
            reason = await this.runToEnd(c, child);
        } finally {
            this.children.delete(child);
            // Nothing takes a sub-agent's later turns: the CLI process kept for it goes, with what it left running
            // (Claude Code runs a sub-agent's turns on its per-run path, untilQuiet, so it has none). Before its servers
            // close, so nothing still running there finds them gone.
            await child.releaseBackends();
            await servers?.close().catch(() => undefined);
            computer.dispose();
        }
        const worktreeText = await this.cleanUp(c);
        return this.childResult(c, child, reason, worktreeText, started);
    }

    /** The agent type asked for and the model it runs on, or why it can't run. */
    private async chooseChild(req: ChildRequest): Promise<Pick<ChildRun, "type" | "def" | "model" | "client" | "effort" | "backend"> | string> {
        const type = req.agent || "general-purpose";
        const defs = req.def?.name === type && (req.def.source !== "project" || this.host.projectTrusted() !== false) ? [req.def] : loadAgents(this.host.state.projectRoot, this.host.projectTrusted());
        const def = defs.find((a) => a.name === type);
        if (!def) return `Unknown agent type "${type}". Available: ${defs.map((d) => d.name).join(", ")}`;

        let model = this.host.model;
        let client = this.host.client;
        const ref = req.model || def.model;
        if (ref && ref !== modelRef(this.host.model)) {
            const r = await this.host.o.helpers?.resolveModel?.(ref);
            if (r) ({ model, client } = r);
            // An agent type's model that isn't set up falls back to this one; one asked for by name doesn't.
            else if (req.model) return `Can't run a sub-agent on ${req.model}: ${parseModelRef(req.model) ? "that provider isn't set up here, or the model isn't known" : "it isn't a provider:model reference"}. Call ListModels to see the models that can run.`;
        }
        // Asked for (delegate's effort), else the agent type's, else the session's: each only where the model has it.
        const effort = req.effort ?? (def.effort && inheritedEffort(model, def.effort)) ?? inheritedEffort(model, this.host.o.settings().effort);
        const backend = isAgentBackend(client);
        return { type, def, model, client, effort, backend };
    }

    /** Its own checkout: the agent works there, and it's removed afterwards if nothing changed (cleanUp). Why not, when it couldn't be made. */
    private async makeWorktree(c: ChildRun): Promise<string | undefined> {
        if (c.def.isolation !== "worktree") return undefined;
        try {
            const w = await createAgentWorktree({ cwd: this.host.state.cwd, projectRoot: this.host.state.projectRoot, agent: c.def.name });
            // Its turn made the worktree its sub-agent works in: a place of its own (whose calls may name paths relative to it).
            this.host.turnSnapshots?.make([w.path]);
            Object.assign(c, { worktree: w, cwd: w.cwd, projectRoot: w.projectRoot });
            return undefined;
        } catch (e) {
            return `Couldn't create a git worktree for the ${c.def.name} agent (it has isolation: worktree): ${redact((e as Error).message ?? String(e))}`;
        }
    }

    /** The MCP servers its definition starts for it. */
    private async startServers(c: ChildRun): Promise<AgentServers | undefined> {
        const { def, model, notes, signal } = c;
        let servers: AgentServers | undefined;
        if (def.mcpServers?.length && c.backend) notes.push(`mcpServers apply to agents ${APP_TITLE} runs itself; on ${getProvider(model.provider)?.name ?? model.provider} it has the session's servers.`);
        else if (def.mcpServers?.length) {
            servers = await startAgentServers(def, { projectRoot: this.host.state.projectRoot, settings: this.host.o.settings(), has: (name) => this.host.tools.some((t) => fromServers(t.name, [name])), signal }).catch((e) => {
                notes.push(`Its MCP servers didn't start: ${redact((e as Error).message ?? String(e))}`);
                return undefined;
            });
            notes.push(...(servers?.notes ?? []));
        }
        return servers;
    }

    /** The tools it gets: this agent's, less those only a session has, and what its definition allows. */
    private childTools(def: AgentDef, servers: AgentServers | undefined): Tool<any>[] {
        const exclude = new Set(["Task", "TaskStatus", "Monitor", "ListModels", "TodoWrite", "AskUserQuestion", "RequestSecret", "RequestSignIn", "ExitPlanMode", ...SERVER_TOOL_NAMES, ...CRON_TOOL_NAMES, ...SESSION_TOOL_NAMES, ...SUGGEST_TOOL_NAMES, ...NOTE_TOOL_NAMES, ...THEME_TOOL_NAMES]);
        let tools = this.host.tools.filter((t) => !exclude.has(t.name));
        // Its own servers' tools (their names never match a configured server's: startAgentServers refuses those).
        if (servers?.tools.length) tools = [...tools, ...servers.tools];
        if (def.readOnly) tools = tools.filter((t) => EXPLORE_TOOLS.has(t.name) || (t.category === "mcp" && t.readOnly === true));
        if (def.tools?.length) {
            const allow = new Set(def.tools);
            // The servers it names, and the file tools its memory needs, come with it; a server it lists tools of gets only those.
            const named = [...(servers?.referenced ?? []), ...(servers?.started ?? [])].filter((name) => !def.tools!.some((a) => fromServers(a, [name])));
            tools = tools.filter((t) => allow.has(t.name) || [...allow].some((a) => mcpToolMatches(a, t.name)) || fromServers(t.name, named) || (def.memory && MEMORY_TOOLS.has(t.name)));
        }
        if (def.disallowedTools?.length) {
            const deny = def.disallowedTools;
            tools = tools.filter((t) => !deny.includes(t.name) && !deny.some((d) => mcpToolMatches(d, t.name)));
        }
        return tools;
    }

    /** What it's told besides its task. `own`: its definition's prompt with what goes with it; `checkout`: its worktree. */
    private childPrompt(c: ChildRun, servers: AgentServers | undefined): ChildPrompt {
        const { def, worktree, notes } = c;
        // What goes in its system prompt besides its own: the skills it preloads, its memory, its servers' instructions.
        const extra: string[] = [];
        for (const name of def.skills ?? []) {
            const skill = findSkill(name, this.host.state.projectRoot, this.host.projectTrusted());
            if (skill) extra.push(`# Skill: ${name}\n\n${skill.body}`);
            else notes.push(`Skill "${name}" wasn't found, so it wasn't loaded.`);
        }
        // The main checkout's, not a worktree's: what it learns outlives the worktree.
        const memoryDir = def.memory ? agentMemoryDir(def.memory, def.name, this.host.state.projectRoot) : undefined;
        if (def.memory && memoryDir) {
            const dir = memoryDir;
            const readable = def.memory === "user" || (this.host.projectTrusted() ?? isTrusted(this.host.state.projectRoot));
            if (def.memory === "local") keepLocal(dir);
            extra.push(agentMemoryPrompt(def.memory, dir, readable ? readAgentMemory(dir) : undefined));
        }
        if (servers?.instructions) extra.push(servers.instructions);
        const own = [def.prompt, ...extra].filter(Boolean).join("\n\n");
        // Each worktree's path and branch are new: they come after what every agent of the type shares (and caches).
        const checkout = worktree && `# Your worktree\nYou work in a git worktree of your own, ${worktree.path}, on branch ${worktree.branch} (from ${worktree.base.slice(0, 12)}). Make your changes there. When you're done, commit them on that branch; the main agent will review and merge it. If you change nothing, the worktree is removed.`;
        return { own, checkout, memoryDir };
    }

    /** A session of its own, not saved. */
    private async childSession(c: ChildRun, { own, checkout }: ChildPrompt): Promise<Session> {
        const { def, model, projectRoot } = c;
        const system = await buildSystemPrompt({
            cwd: projectRoot,
            model,
            replaceCore: own ? `${SUBAGENT_CORE}\n\n${own}` : SUBAGENT_CORE,
            append: def.readOnly ? EXPLORE_APPEND : undefined,
            includeGit: false,
            projectFiles: this.host.projectTrusted(),
            ...(checkout ? { checkout: { project: this.host.state.projectRoot, note: checkout } } : {}),
        });
        const session = Session.create(projectRoot, { persist: false, system });
        // Not saved itself: a Claude Code or Codex session it runs on is recorded in this one.
        session.runsFor = this.host.session;
        for (const provider of ["claude-code", "codex"]) session.setAccount(provider, this.host.session.accountId(provider));
        return session;
    }

    /** How it runs: this agent's options, with its definition's over them, and its events and prompts under the call that started it. */
    private childOptions(c: ChildRun, { session, computer, prompt, tools, told }: { session: Session; computer: ComputerSession; prompt: ChildPrompt; tools: Tool<any>[]; told: ReturnType<typeof childDoing> }): EveryOption {
        const { callId, req, signal, def, model, client, effort, backend, label, worktree, cwd, projectRoot } = c;
        const { own, checkout, memoryDir } = prompt;
        const parentHost = this.host.o.host;
        const parentMode = this.host.o.mode;
        const askUser = parentHost.askPermission && (async (p: PermissionRequest): Promise<PermissionResponse> => {
            const answered = told.asking(p.title);
            try {
                return await untilAborted(parentHost.askPermission!({ ...p, agentLabel: backend && p.agentLabel ? nestedAgentLabel(label, p.agentLabel) : label, signal }), signal, { allow: false });
            } finally {
                answered();
            }
        });
        return {
            approvedMcpServers: this.host.o.approvedMcpServers,
            checker: this.host.o.checker,
            classifier: this.host.o.classifier,
            context: this.host.o.context,
            helpers: this.host.o.helpers,
            listings: this.host.o.listings,
            skills: this.host.o.skills,
            trusted: this.host.o.trusted,
            session,
            model,
            client,
            tools,
            isSubagent: true,
            systemPrompt: undefined,
            settings: () => {
                const parent = this.host.o.settings();
                return { ...parent, effort, hooks: withAgentHooks(parent.hooks, def.hooks) };
            },
            parentRequests: () => this.host.calls.requestContext(),
            delegatedTask: req.prompt,
            // At the speed the parent runs at (not fast where the parent's model has none and shows standard),
            // on its own model if that one has fast mode.
            parentFastMode: () => this.host.fastMode(),
            subagent: { type: c.type, description: req.description, parentSessionId: this.host.session.meta.id },
            readOnly: def.readOnly,
            sessionMode: backend && def.readOnly ? (this.host.o.sessionMode ?? (() => parentMode.get())) : undefined,
            // A read-only agent on Claude Code or Codex runs in a mode where they ask before changing anything (and Cavvy refuses).
            // In auto, Codex's is its read-only auto mode: reads run in its read-only sandbox without asking. Claude Code's
            // stays in default, where every command comes to Cavvy, which runs read-only ones without asking.
            // One whose definition sets a mode runs in it, unless the session's is bypass, auto or plan (childMode).
            mode: backend && def.readOnly
                ? { get: () => readOnlyBackendMode(parentMode.get(), model.provider), set: () => {} }
                : def.permissionMode
                  ? { get: () => childMode(parentMode.get(), def.permissionMode), set: () => {} }
                  : this.host.o.mode,
            memoryDir,
            maxTurns: maxTurnsOf(def),
            // Claude Code and Codex use their own system prompts: this goes on top.
            appendSystemPrompt: backend ? [BACKEND_SUBAGENT, own, checkout, def.readOnly ? BACKEND_READ_ONLY : ""].filter(Boolean).join("\n\n") : undefined,
            nativeWebSearch: this.host.o.nativeWebSearch && model.provider === this.host.model.provider,
            toolState: {
                cwd,
                projectRoot,
                // What it has read: the parent's files, unless it works in a checkout of its own.
                fileState: worktree ? new Map() : new Map(this.host.state.fileState),
                todos: [],
                shells: trackShells(this.host.state.shells, c.shellsStarted),
                // Its commands are the session's: marked as its own are (what they leave running is found by it).
                session: this.host.state.session,
                fileHistory: this.host.state.fileHistory,
                // Its Bash sees the secrets the user gave this session (only the main agent can ask for one).
                secrets: this.host.state.secrets,
                // Same servers, its own record of what it edited and was told.
                lsp: this.host.state.lsp?.fork(),
                // Its pages are the session's tabs.
                browser: this.host.state.browser,
                // And its device, the session's.
                simulator: this.host.state.simulator,
                // The apps the session uses are open to it, but where it is in them is its own.
                computer,
                lends: this.host.state.lends,
            },
            host: {
                emit: (e) => {
                    if (e.type === "notice" && e.level === "error") c.lastError = e.message;
                    const did = e.type === "subagent" ? e.event : e;
                    if (did.type === "tool_start") {
                        told.step(did.title);
                    }
                    // What its own sub-agents do (Codex's, say) is named as theirs, under this one, as they ask.
                    const step: AgentEvent = { type: "subagent", parentId: callId, label, event: e.type === "subagent" ? { ...e, label: nestedAgentLabel(label, e.label) } : e };
                    // Where it writes is the turn's work as much as the parent's own calls.
                    this.host.noteReach(step);
                    parentHost.emit(step);
                },
                // A stopped sub-agent's prompt is withdrawn (declined), so it can stop rather than wait for an answer.
                // A backend's own sub-agent (one of Codex's) asks as itself, under this one.
                askPermission: askUser,
                saveRules: parentHost.saveRules,
                ui: {},
            },
        };
    }

    /** Its turn, from the SubagentStart hooks on. What fails it is kept for its report. */
    private async runToEnd(c: ChildRun, child: Agent): Promise<TurnEndReason> {
        const { callId, req, signal, label } = c;
        const parentHost = this.host.o.host;
        this.children.add(child);
        for (const n of c.notes) parentHost.emit({ type: "subagent", parentId: callId, label, event: { type: "notice", level: "warn", message: n } });
        try {
            const starting = await this.host.hooks.run("SubagentStart", { agent_id: child.session.meta.id, agent_type: c.type, description: req.description }, signal);
            if (starting?.additionalContext) child.addReminder(`Context from a SubagentStart hook:\n${starting.additionalContext}`);
            // continue: false: it doesn't start at all (and the parent's turn ends too).
            if (starting?.stop) {
                c.lastError = `Stopped by SubagentStart hook: ${starting.stop}`;
                return "blocked";
            }
            return await child.run([{ type: "text", text: req.prompt }], { signal });
        } catch (e) {
            c.lastError ??= redact((e as Error).message ?? String(e));
            return signal.aborted ? "aborted" : "error";
        }
    }

    /** Ends what it left running where it was stopped, and its worktree if it left nothing there. What to say of the worktree. */
    private async cleanUp({ signal, shellsStarted, worktree }: ChildRun): Promise<string> {
        // Stopped: so is what it left running (a watcher writing files, say), even where the shell itself has exited.
        if (signal.aborted) await Promise.all([...shellsStarted].map((id) => this.host.state.shells.get(id)?.kill().catch(() => undefined)));
        // Its worktree goes if it left nothing there, and nothing it started still runs in it.
        if (!worktree) return "";
        const busy = [...shellsStarted].some((id) => this.host.state.shells.get(id)?.exitCode === null);
        const outcome: WorktreeOutcome = busy ? { removed: false, error: "A background shell it started is still running there, so the worktree is kept." } : await finishAgentWorktree(worktree).catch(() => ({ removed: false, error: "Git couldn't tell whether it has changes, so it was kept." }));
        return worktreeNote(worktree, outcome);
    }

    /** Its report for the agent that asked, its spend folded into this session's. */
    private childResult(c: ChildRun, child: Agent, reason: TurnEndReason, worktreeText: string, started: number): ChildResult {
        // Fold the child's spend into the parent session's totals.
        let tokens = 0;
        let cost = 0;
        for (const u of child.session.usageRecords) {
            this.host.session.recordUsage(u.model, u.usage, u.cost, u.unknown);
            tokens += u.usage.inputTokens + u.usage.outputTokens + (u.usage.cacheReadTokens ?? 0) + (u.usage.cacheWriteTokens ?? 0);
            cost += u.cost;
        }
        // Both Task and delegate need the fallback before any action or worktree notes.
        const answer = c.backend ? child.backend.backendReport?.answer : assistantText(child.session.messages).trim();
        const report = [answer || (reason === "done" ? "(The sub-agent finished without a report.)" : ""), child.backend.backendReport?.note].filter(Boolean).join("\n\n");
        const result = (status: ChildResult["status"], text: string): ChildResult => ({ status, report: [text, worktreeText].filter(Boolean).join("\n\n"), model: modelRef(c.model), tokens, cost: cost || undefined, durationMs: Date.now() - started });
        switch (reason) {
            case "aborted":
                return result("cancelled", report ? `It was stopped. Its last message:\n${report}` : "It was stopped before it reported anything.");
            case "error":
            case "blocked":
                return result("failed", `The sub-agent stopped with an error${c.lastError ? `: ${c.lastError}` : "."}${report ? `\nIts last message:\n${report}` : ""}`);
            case "denied":
                return result("failed", `The user declined one of its actions, which stopped it.${report ? ` Its last message:\n${report}` : ""}`);
            case "max_turns":
                return result("done", `${report}\n\n(It stopped at its limit of ${maxTurnsOf(c.def)} model turns.)`.trim());
            default:
                return result("done", report);
        }
    }
}

/** How a Task's result reaches the model once it's in the background. */
export const TASK_REPORTS = "Its result comes to you automatically when it finishes; TaskStatus shows how it's going, or waits for it.";

/** The shared background-shell list, noting the ids of the shells added through it. */
export function trackShells<V>(shells: Map<string, V>, added: Set<string>): Map<string, V> {
    return new Proxy(shells, {
        get(target, p) {
            if (p === "set") return (k: string, v: V) => (added.add(k), target.set(k, v));
            const v = Reflect.get(target, p, target);
            return typeof v === "function" ? v.bind(target) : v;
        },
    });
}

/** How much of a running task's step is told to whoever asks how it's going. */
export const DOING_CHARS = 160;

/** What the main agent hears when a task it started in the background (or delegated, on a backend) has ended. */
export function taskEndedNote(t: DelegatedTask, delegated: boolean): string {
    return `${delegated ? `A task you delegated (with the ${MCP_SERVER_NAME} delegate tool)` : `A sub-agent you started in the background (Task ${t.id})`} has ended. Its result:\n\n${taskReport(t)}`;
}

/** The tools an agent with memory keeps it with, even when its definition's tools list leaves them out. */
export const MEMORY_TOOLS = new Set(["Read", "Write", "Edit"]);

export const BACKEND_SUBAGENT = `You are working as a sub-agent of ${APP_TITLE}: another agent gave you one self-contained task. Complete it, then reply with a final report. The other agent sees only your last message, so make it complete: findings, file paths with line numbers, what you changed (if anything), and anything left unresolved. Don't commit, push or make changes outside the task's scope.`;

export const BACKEND_READ_ONLY = "This task is read-only: read, search and run read-only commands, but don't change any files, and don't run tests, builds or scripts; those will be refused. Report what should be changed or run instead.";
