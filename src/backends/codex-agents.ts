// Codex's own sub-agent threads, including work that arrives before the spawn names them.

import type { CodexItem, CodexNotification } from "./codex-protocol";
import type { AgentEvent, TurnEndReason } from "../agent/agent";
import { cliNotice } from "./notice-data";
import { answerOf, codexWarning, fileChanges, type FileChange, type SubAgent } from "./codex-items";
import { redact } from "../util/redact";
import { stopTiming } from "./cli";
import { codexPolicyKey, subsStoppedNote } from "./codex-policy";
import { STRICTNESS, type PermissionMode } from "../permissions/modes";
import type { ProviderDef } from "../providers/registry";
import { type Rpc, withTimeout } from "./codex-rpc";
import type { BackendTurn, SessionHost, TurnSink } from "./types";
import type { CodexModes } from "./codex-modes";
import type { CodexRequests } from "./codex-requests";
import type { CodexOutput } from "./codex-output";

/** Notifications from a thread not known yet to be a sub-agent's: what it would show. */
const SHOWN_FROM_SUBAGENTS = new Set(["turn/started", "turn/completed", "item/started", "item/completed", "item/commandExecution/outputDelta", "item/fileChange/patchUpdated", "error", "warning", "configWarning"]);

/** A sub-agent's usage, already counted, kept for its chip until its thread is claimed (not a Codex method). */
const SHOWN_USAGE = "cavvy/subagentUsage";

type SubEvent = CodexNotification | { method: typeof SHOWN_USAGE; params: AgentEvent };

interface AgentsHost {
    readonly cliSession: Pick<SessionHost, "hooks" | "mode">;
    readonly def: Pick<ProviderDef, "id">;
    forgetSub(thread: string): void;
    readonly labels: Map<string, string>;
    readonly modes: Pick<CodexModes, "interruptForMode" | "restarting" | "sendInterrupt" | "subMode">;
    onItemCompleted(item: CodexItem, turn?: string, sub?: SubAgent): void;
    onItemStarted(item: CodexItem, sub?: SubAgent): void;
    readonly requests: Pick<CodexRequests, "hooked" | "nativeHooks">;
    readonly rpc: Pick<Rpc, "request" | "closed">;
    sayStoppedSubs(): void;
    readonly sink: TurnSink;
    readonly stream: Pick<CodexOutput, "endItem" | "items" | "patchUpdated">;
    readonly t: Pick<BackendTurn, "readOnly">;
    readonly threadId: string | undefined;
}

export class CodexAgents {
    constructor(private readonly host: AgentsHost) {}

    /** Codex's own sub-agents, by thread. */
    subs = new Map<string, SubAgent>();
    /**
     * The mode each sub-agent's thread runs under. Codex keeps it as it was when the thread was loaded, in later turns
     * too, whatever the main thread's turns ask for since, and takes no change to it from here (0.177). Undefined: it
     * isn't loaded (reloadSubs), and takes the mode of the turn that messages it.
     */
    subModes = new Map<string, PermissionMode | undefined>();
    /** The labels of sub-agents stopped for the mode while they worked, by thread, until Codex is told (subsNote). */
    subsStopped = new Map<string, string>();
    /** Turns of sub-agents of earlier turns that Codex hasn't named in this one yet, by thread. */
    private unnamedTurns = new Map<string, string>();
    private reloadingSubs: Promise<void> = Promise.resolve();
    /** Events of threads not (yet) known as sub-agents (one just spawned, or Codex's reviewer's): kept in case a spawn names them. */
    private unclaimed = new Map<string, SubEvent[]>();

    /** Whether a sub-agent's thread runs under a policy looser than the mode's (a stricter one is left as it is, as a turn's is). */
    private subStale(thread: string): boolean {
        const was = this.subModes.get(thread);
        const m = this.host.cliSession.mode();
        const ro = Boolean(this.host.t.readOnly);
        return was !== undefined && STRICTNESS[m] > STRICTNESS[was] && codexPolicyKey(m, ro) !== codexPolicyKey(was, ro);
    }

    /** A sub-agent's thread was started or set going from the main thread: it took that one's policy, unless it was loaded already. */
    private noteSubMode(thread: string) {
        const mode = this.host.modes.subMode();
        if (mode !== undefined && this.subModes.get(thread) === undefined) this.subModes.set(thread, mode);
    }

    /** Stop the sub-agents working under a looser policy than the mode's, and tell Codex (subsNote). */
    stopStaleSubs() {
        let stopped = false;
        for (const [thread, sub] of this.subs) {
            if (!sub.turnId || sub.stopping === sub.turnId || !this.subStale(thread)) continue;
            sub.stopping = sub.turnId;
            this.subsStopped.set(thread, sub.label);
            this.host.modes.interruptForMode(sub.turnId, thread);
            stopped = true;
        }
        for (const [thread, turn] of this.unnamedTurns) if (this.subStale(thread)) void this.host.modes.sendInterrupt(thread, turn);
        // The main thread's turn restarting for the mode says it as it starts.
        if (stopped && !this.host.modes.restarting) this.host.sayStoppedSubs();
    }

    /** What Codex should hear of the sub-agents stopped for the mode, once they can go on under it; undefined with none. */
    async subsNote(): Promise<string | undefined> {
        // Those stopped while these are loaded again are the next note's.
        const waiting = [...this.subsStopped.keys()];
        if (!waiting.length) return undefined;
        await this.reloadSubs();
        const labels = new Set(waiting.flatMap((thread) => this.subsStopped.get(thread) ?? []));
        for (const thread of waiting) {
            this.subsStopped.delete(thread);
            if (!this.subs.get(thread)?.turnId) this.host.forgetSub(thread);
        }
        return labels.size ? subsStoppedNote([...labels]) : undefined;
    }

    /**
     * Have Codex load the sub-agents not working now that run under a looser policy than the mode's again, before a
     * turn that may message them: a thread put in the archive is let go, and one loaded afresh takes the policy of the
     * turn that messages it, with its conversation kept (0.177). One Codex keeps loaded is stopped if it's messaged
     * (stopStaleSubs).
     */
    reloadSubs(): Promise<void> {
        const stale = () => [...this.subModes.keys()].filter((thread) => this.subStale(thread));
        if (!stale().length && !this.subsStopped.size) return Promise.resolve();
        const ask = (method: string, params: unknown): Promise<any> => withTimeout(this.host.rpc.request(method, params), 5000, "Codex didn't answer in time");
        return (this.reloadingSubs = this.reloadingSubs.then(async () => {
            // Each ends, or Codex is stopped for it (interruptForMode).
            const deadline = Date.now() + stopTiming.interruptMs + 500;
            while ([...this.subs.values()].some((sub) => sub.turnId && sub.turnId === sub.stopping) && !this.host.rpc.closed && Date.now() < deadline) await Bun.sleep(10);
            const idle = stale().filter((thread) => !this.subs.get(thread)?.turnId);
            if (!idle.length || this.host.rpc.closed) return;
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

    /** What one of Codex's sub-agents' threads (or a thread not known yet) says. */
    onSubThread(event: SubEvent, thread: string) {
        const { method, params: p } = event;
        const sub = this.subs.get(thread);
        if (!sub) {
            // Not known as a sub-agent (yet): kept a while, in case a spawn names it; a reviewer's never shows.
            if (SHOWN_FROM_SUBAGENTS.has(method)) this.keep(thread, event);
            // One of an earlier turn's, set going again under a policy from before the mode got stricter: stopped now, not once it's named.
            if (method === "turn/completed") this.unnamedTurns.delete(thread);
            if (method === "turn/started" && typeof p.turn?.id === "string" && this.subModes.has(thread)) {
                this.noteSubMode(thread);
                this.unnamedTurns.set(thread, p.turn.id);
                if (this.subStale(thread)) void this.host.modes.sendInterrupt(thread, p.turn.id);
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
                this.host.onItemStarted(p.item, sub);
                break;
            case "item/completed":
                this.host.onItemCompleted(p.item, p.turnId, sub);
                break;
            case "item/commandExecution/outputDelta":
                if (p.delta) this.subEmit(sub, { type: "tool_progress", id: String(p.itemId ?? ""), text: p.delta });
                break;
            case "item/fileChange/patchUpdated":
                this.host.stream.patchUpdated(p);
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
                if (msg) this.subEmit(sub, { type: "notice", level: "info", message: `Codex: ${msg}`, data: cliNotice(this.host.def.id, "info", msg) });
                break;
            }
        }
    }

    /** An event of a thread not known as a sub-agent's yet, for when it is. */
    private keep(thread: string, event: SubEvent) {
        const q = this.unclaimed.get(thread) ?? [];
        if (!this.unclaimed.has(thread) && this.unclaimed.size >= 50) return;
        if (q.length < 500) q.push(event);
        this.unclaimed.set(thread, q);
    }

    subEmit(sub: SubAgent, e: AgentEvent) {
        this.host.sink.emit({ type: "subagent", parentId: sub.call, label: sub.label, event: e });
    }

    /** A sub-agent's turn is over: what it answered is its report, and its chip says how it ended. */
    endSubTurn(sub: SubAgent, reason: TurnEndReason, turnId = sub.turnId) {
        for (const [id, it] of this.host.stream.items) if (it.sub === sub) this.host.stream.endItem(id, it, reason === "done" ? "Codex didn't say how this ended." : "Stopped with the sub-agent.", true);
        const said = turnId !== undefined && sub.answer.turn === turnId ? answerOf(sub.answer) : "";
        sub.turnId = undefined;
        if (sub.nested) return;
        if (reason === "done" && this.host.requests.hooked("SubagentStop") && !this.host.requests.nativeHooks) {
            const thread = [...this.subs].find(([, s]) => s === sub)?.[0];
            void this.host.cliSession.hooks!("SubagentStop", { agent_id: thread, agent_type: "codex", description: sub.label, stop_hook_active: false, last_assistant_message: said });
        }
        if (said.trim()) this.subEmit(sub, { type: "text", text: said });
        this.subEmit(sub, { type: "turn_end", reason });
    }

    /** The threads a spawn started are sub-agents, shown under the call (a sub-agent's own, under its): what they did so far shows now. */
    claimThreads(threads: unknown, call: string, label: string, from?: SubAgent) {
        for (const thread of Array.isArray(threads) ? threads : []) {
            if (typeof thread !== "string" || thread === this.host.threadId || this.subs.has(thread)) continue;
            if (!from) {
                this.host.labels.delete(thread);
                this.host.labels.set(thread, label);
                if (this.host.labels.size > 200) this.host.labels.delete(this.host.labels.keys().next().value!);
            }
            this.subs.set(thread, from ? { call: from.call, label: from.label, nested: true, answer: { parts: [], last: "" } } : { call, label, nested: false, answer: { parts: [], last: "" } });
            this.noteSubMode(thread);
            this.unnamedTurns.delete(thread);
            const early = this.unclaimed.get(thread) ?? [];
            this.unclaimed.delete(thread);
            for (const event of early) this.onSubThread(event, thread);
        }
    }

    /** Threads named that aren't known here as sub-agents (nor the main thread). */
    unknownThreads(threads: unknown): string[] {
        return (Array.isArray(threads) ? threads : []).filter((t): t is string => typeof t === "string" && t !== this.host.threadId && !this.subs.has(t));
    }

    /** The changes of a file change announced on a thread not known as a sub-agent's yet. */
    unclaimedChanges(thread: unknown, itemId: unknown): FileChange[] {
        const early = typeof thread === "string" ? (this.unclaimed.get(thread) ?? []) : [];
        let changes: FileChange[] = [];
        for (const { method, params: p } of early) {
            if ((method === "item/started" || method === "item/completed") && p.item.id === itemId) changes = fileChanges(p.item);
            else if (method === "item/fileChange/patchUpdated" && p?.itemId === itemId) changes = fileChanges(p);
        }
        return changes;
    }

    usage(thread: string, shown: AgentEvent) {
        const sub = this.subs.get(thread);
        if (sub) this.subEmit(sub, shown);
        else this.keep(thread, { method: SHOWN_USAGE, params: shown });
    }

    stop() {
        // Sub-agents still working stopped with Codex.
        for (const sub of new Set(this.subs.values())) if (sub.turnId) this.endSubTurn(sub, "aborted");
    }
}
