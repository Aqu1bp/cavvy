// Open items, streamed text and what the turn has said and done.

import type { CodexItem, CodexNotification } from "./codex-protocol";
import { resolve } from "path";
import { turnDuration } from "../util/duration";
import type { AgentEvent } from "../agent/agent";
import { noteMessage, fileChanges, shownCommand, webQuery, subAgentLabel, RUNS_SUBAGENT, COLLAB_TITLES, writtenPaths, mcpText, type FileChange, type SubAgent, type OpenItem, type Answer, type TurnOutput } from "./codex-items";
import { commandTitle } from "./cli";
import type { ProviderDef } from "../providers/registry";
import type { BackendTurn, SessionHost, TurnSink } from "./types";
import type { CodexSteering } from "./codex-steering";
import type { CodexAgents } from "./codex-agents";
import type { CodexRequests } from "./codex-requests";

interface OutputHost {
    readonly aborted: boolean;
    readonly agents: Pick<CodexAgents, "claimThreads" | "subEmit" | "subs" | "unknownThreads">;
    askAsync(item: CodexItem, turn?: string): boolean;
    readonly cliSession: Pick<SessionHost, "hooks">;
    readonly def: Pick<ProviderDef, "id">;
    readonly labels: ReadonlyMap<string, string>;
    output(): TurnOutput;
    readonly requests: Pick<CodexRequests, "hooked" | "itemOpened" | "nativeHooks" | "ran" | "takeRefusal">;
    readonly sink: TurnSink;
    readonly steers: Pick<CodexSteering, "steer">;
    readonly t: Pick<BackendTurn, "cwd" | "model">;
    readonly threadId: string | undefined;
    readonly turnId: string | undefined;
}

/** A tool's arguments as they came: usually an object, but any JSON is allowed. */
function callInput(x: unknown): Record<string, unknown> {
    return x && typeof x === "object" ? (x as Record<string, unknown>) : {};
}

export class CodexOutput {
    constructor(private readonly host: OutputHost) {}

    items = new Map<string, OpenItem>();
    private streamed = new Set<string>();
    private asyncMessages = new Set<string>();
    texts: string[] = [];
    /** The main thread's answer: what a sub-agent on Codex reports. */
    answer: Answer = { parts: [], last: "" };
    actions: string[] = [];

    delta({ method, params: p }: CodexNotification) {
        switch (method) {
            case "item/agentMessage/delta":
                if (p.delta && !this.asyncMessages.has(p.itemId)) {
                    this.streamed.add(p.itemId);
                    this.host.sink.emit({ type: "text", text: p.delta });
                }
                break;
            case "item/reasoning/summaryTextDelta":
            case "item/reasoning/textDelta":
                if (p.delta) this.host.sink.emit({ type: "thinking", text: p.delta });
                break;
            case "item/reasoning/summaryPartAdded":
                this.host.sink.emit({ type: "thinking", text: "\n\n" });
                break;
            case "item/commandExecution/outputDelta":
                if (p.delta) this.host.sink.emit({ type: "tool_progress", id: p.itemId, text: p.delta });
                break;
            case "item/fileChange/patchUpdated":
                this.patchUpdated(p);
                break;
        }
    }

    /** A file change's patch as Codex streams it: what its approval is checked against. */
    patchUpdated(p: { itemId: string; changes: CodexItem["changes"] }) {
        const open = this.items.get(p.itemId);
        if (open && Array.isArray(p.changes)) open.changes = fileChanges(p);
    }

    onItemStarted(item: CodexItem, sub?: SubAgent) {
        const id = item.id;
        // Async messages carry the complete text (and any choices) at completion.
        if (!sub && item.type === "agentMessage" && item.delivery === "async") this.asyncMessages.add(id);
        let open: OpenItem | undefined;
        switch (item.type) {
            case "commandExecution": {
                const { command } = shownCommand(item, this.host.t.cwd);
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
                const input = callInput(item.arguments);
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
                } else if (RUNS_SUBAGENT.has(String(item.tool)) && this.host.agents.unknownThreads(item.receiverThreadIds).length) {
                    // One from an earlier turn, set going again (resumed, or messaged): shown as a sub-agent, as a spawn is.
                    const prompt = typeof item.prompt === "string" ? item.prompt : "";
                    const label = this.host.labels.get(this.host.agents.unknownThreads(item.receiverThreadIds)[0]!) ?? subAgentLabel(prompt);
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
                open = { name, input: callInput(item.arguments), title: name, started: Date.now() };
                break;
            }
        }
        if (!open || !id) return;
        open.sub = sub;
        this.items.set(id, open);
        // A change of several files: every one it writes (renames' both ends), for where the turn worked (agent.ts editedBy).
        const e: AgentEvent = { type: "tool_start", call: { type: "tool_call", id, name: open.name, input: open.input }, title: open.title, ...(open.changes && writtenPaths(open.changes).length > 1 ? { files: writtenPaths(open.changes) } : {}) };
        if (sub) this.host.agents.subEmit(sub, e);
        else this.host.sink.emit(e);
        this.host.requests.itemOpened(id, sub);
    }

    onItemCompleted(item: CodexItem, turn: string | undefined, sub?: SubAgent) {
        const id = item.id;
        if (item.type === "agentMessage") {
            if (!sub) this.asyncMessages.delete(id);
            if (!sub && item.delivery === "async" && this.host.askAsync(item, turn)) return;
            const text = String(item.text ?? "");
            if (!text.trim()) return;
            // A sub-agent's answer is its report, when its turn ends; what it says on the way isn't the main agent's.
            noteMessage(sub ? sub.answer : this.host.output().answer, turn, item.phase, text);
            if (sub) return;
            if (!this.streamed.has(id)) this.host.sink.emit({ type: "text", text });
            this.host.output().texts.push(text);
            this.host.sink.emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }], provider: this.host.def.id, model: this.host.t.model.id } });
            return;
        }
        if (item.type === "contextCompaction") {
            if (!sub) this.host.sink.emit({ type: "notice", level: "info", message: "Codex compacted its context.", data: { compacted: true } });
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
                const content = item.status === "declined" ? this.host.requests.takeRefusal(id, "The command was declined.") : `${out}${code !== undefined && code !== 0 ? `${out ? "\n" : ""}Exit code ${code}` : ""}` || "(no output)";
                this.endItem(id, open, content, failed || (code !== undefined && code !== 0), undefined, false, item.status !== "declined");
                break;
            }
            case "fileChange": {
                const changes = open.changes ?? fileChanges(item);
                const content = item.status === "declined" ? this.host.requests.takeRefusal(id, "The change was declined.") : failed ? "The change was not applied." : `Changed ${changes.length} file${changes.length === 1 ? "" : "s"}: ${changes.map((c) => c.path).join(", ")}`;
                const body = changes.map((c) => `${c.kind} ${c.path}\n${c.diff}`).join("\n").slice(0, 20_000);
                this.endItem(id, open, content, failed, failed ? undefined : { summary: `Changed ${changes.length} file${changes.length === 1 ? "" : "s"}`, body }, false, item.status !== "declined");
                if (!failed && !sub) this.diagnose(changes);
                break;
            }
            case "mcpToolCall": {
                const refusal = this.host.requests.takeRefusal(id);
                const refused = refusal !== undefined && (failed || Boolean(item.error));
                const content = refused ? refusal : item.error?.message ? String(item.error.message) : mcpText(item.result);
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
                        this.host.agents.claimThreads(threads, id, String(open.input.description ?? "sub-agent"), sub);
                        if (!sub && this.host.requests.hooked("SubagentStart") && !this.host.requests.nativeHooks) for (const thread of Array.isArray(threads) ? threads : []) void this.host.cliSession.hooks!("SubagentStart", { agent_id: String(thread), agent_type: "codex", description: String(open.input.description ?? "") });
                    }
                    break;
                }
                // What the sub-agents it waited on (or messaged) last said.
                const states = item.agentsStates && typeof item.agentsStates === "object" ? Object.entries(item.agentsStates) : [];
                const said = states.map(([thread, st]) => `${this.host.agents.subs.get(thread)?.label ?? this.host.labels.get(thread) ?? "Sub-agent"}: ${String(st?.status ?? "unknown")}${typeof st?.message === "string" && st.message.trim() ? `\n${st.message}` : ""}`).join("\n\n");
                this.endItem(id, open, said || (failed ? "Failed" : "Done"), failed);
                // A sub-agent of an earlier turn set going again: what it does shows under this call.
                const unknown = RUNS_SUBAGENT.has(String(item.tool)) && !failed ? this.host.agents.unknownThreads(threads) : [];
                for (const thread of unknown) this.host.agents.claimThreads([thread], id, open.name === "Task" ? String(open.input.description ?? "") : (this.host.labels.get(thread) ?? "Codex sub-agent"), sub);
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
    subAgentActivity(item: CodexItem, sub?: SubAgent) {
        const id = item.id;
        const thread = typeof item.agentThreadId === "string" ? item.agentThreadId : "";
        // Started, or one of an earlier turn's messaged again (unknown here).
        if ((item.kind !== "started" && item.kind !== "interacted") || !id || !thread || thread === this.host.threadId || this.host.agents.subs.has(thread)) return;
        const name = typeof item.agentPath === "string" ? (item.agentPath.split("/").filter(Boolean).pop() ?? "") : "";
        const label = this.host.labels.get(thread) ?? subAgentLabel(name.replace(/[_-]+/g, " "));
        const open: OpenItem = { name: "Task", input: { description: label, prompt: "" }, title: `Task(${label})`, started: Date.now(), sub };
        // A change of several files: every one it writes (renames' both ends), for where the turn worked (agent.ts editedBy).
        const e: AgentEvent = { type: "tool_start", call: { type: "tool_call", id, name: open.name, input: open.input }, title: open.title, ...(open.changes && writtenPaths(open.changes).length > 1 ? { files: writtenPaths(open.changes) } : {}) };
        if (sub) this.host.agents.subEmit(sub, e);
        else this.host.sink.emit(e);
        // Over at once, as a spawn call is; then what its sub-agent did shows under it.
        this.endItem(id, open, item.kind === "started" ? "The sub-agent started; what it does shows under it." : "Codex went back to the sub-agent; what it does shows under it.", false);
        this.host.agents.claimThreads([thread], id, label, sub);
    }

    /** An item is over. One whose input was only known at its end (a web search's query) says its title again. */
    endItem(id: string, open: OpenItem, content: string, isError: boolean, display?: { summary?: string; body?: string }, retitled = false, ran = true) {
        this.items.delete(id);
        const e: AgentEvent = { type: "tool_end", call: { type: "tool_call", id, name: open.name, input: open.input }, result: { content, isError, display }, durationMs: Date.now() - open.started, ...(retitled ? { title: open.title } : {}) };
        if (open.sub) return this.host.agents.subEmit(open.sub, e);
        this.host.output().actions.push(open.title);
        this.host.sink.emit(e);
        if (ran) this.host.requests.ran(id, open, content, isError, e.durationMs);
    }

    /**
     * The language servers' new problems in files Codex changed (it has no
     * diagnostics of its own): into the turn that made them while it runs;
     * once it has ended, the user is told (a notice) and no turn starts.
     */
    diagnose(changes: FileChange[]) {
        const paths = changes.filter((c) => c.kind !== "delete").map((c) => resolve(this.host.t.cwd, c.movePath ?? c.path));
        const turnId = this.host.turnId;
        if (!paths.length || !turnId || !this.host.sink.diagnose) return;
        void this.host.sink.diagnose(paths).then(
            (note) => {
                if (note && !this.host.aborted && this.host.turnId === turnId) this.host.steers.steer(`<system-reminder>\n${note}\n</system-reminder>`, false);
            },
            () => {},
        );
    }

    close() {
        for (const [id, it] of this.items) this.endItem(id, it, this.host.aborted ? "Interrupted by user" : it.sub ? "Stopped with the sub-agent." : "Codex stopped before this finished.", true);
    }

    clearAsync() {
        this.asyncMessages.clear();
    }
}
