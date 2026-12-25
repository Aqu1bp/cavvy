// What the UI log keeps of a turn, including unfinished steps when a session closes.
import { existsSync } from "fs";
import type { Session } from "../agent/session";
import type { Effort } from "../config/settings";
import type { PermissionMode } from "../permissions/modes";
import { AGENT_KEPT, agentHead, agentStep, isPrompt, promptKey, promptPlace, shownStep, UiLog, type AgentHead } from "./history";
import type { SessionOp, Turn, TurnStatus } from "./protocol";
import { findTurn, type SessionView } from "./timeline";

/** A tool call still under way is written to the UI log this often at most (its end at once): ops come every flush. */
const LIVE_STEP_MS = 2000;

interface TurnRecordsHost {
    session: Pick<Session, "path" | "messageCount" | "messageAt" | "usageByModel" | "lastPrompt">;
    ui: UiLog;
    view(): SessionView;
    segment(): number;
    mode(): PermissionMode;
    effort(): Effort | undefined;
    estimatedContext(): number | undefined;
    streaming(id: string): boolean;
    agentText(id: string): string | undefined;
}

export class TurnRecords {
    constructor(private readonly host: TurnRecordsHost) {}

    /** Turns Claude Code or Codex answered, and the transcript segment each is in: the log keeps their steps and sub-agents (the transcript only their text). */
    private backendTurns = new Map<string, number>();
    /** Where in the log each such turn's steps go: its prompt's place, and which prompt it is. */
    private stepsAt = new Map<string, { seg: number; index: number; prompt: string }>();
    /** Their steps changed since they were written (turn id → block ids), and what was written of each (its JSON). */
    private stepsDirty = new Map<string, Set<string>>();
    private stepsLogged = new Map<string, Map<string, string>>();
    /** Their sub-agents, likewise ("" for the sub-agent itself), and what was written of each field and step. */
    private agentsDirty = new Map<string, Set<string>>();
    private agentsLogged = new Map<string, { head: Map<string, string>; blocks: Map<string, string> }>();
    /** The log's record of the turn running now (where it started): its end goes there, a steering message's turn's too. */
    private uiTurn?: { seg: number; index: number; at: number; prompt?: string };

    backendTurn(id: string) {
        return this.backendTurns.has(id);
    }

    noteBackend(id: string) {
        this.backendTurns.set(id, this.host.segment());
    }

    forgetBlocks(id: string) {
        this.agentsLogged.get(id)?.blocks.clear();
    }

    forgetSteps(id: string) {
        this.stepsLogged.delete(id);
    }

    dropUnlogged(turnId: string, id: string) {
        if (!this.stepsLogged.get(turnId)?.has(id)) this.dropStep(turnId, id);
    }

    context(tokens: number) {
        this.contextAt.set(this.host.session.messageCount, tokens);
    }

    compacted() {
        this.contextAt.clear();
    }

    start(index: number, at: number) {
        this.uiTurn = { seg: this.host.segment(), index, at };
        this.host.ui.write({ t: "turn", ...this.uiTurn });
    }

    resume(turn?: { seg: number; index: number; at: number }) {
        this.uiTurn = turn;
    }

    end(end: number, status: TurnStatus) {
        if (this.uiTurn) this.host.ui.write({ t: "turn", ...this.uiTurn, end, status });
    }

    movePrompt(pos: { seg: number; index: number }) {
        if (!this.uiTurn) return;
        const { prompt, ...start } = { ...this.uiTurn, ...pos };
        this.uiTurn = { ...start, ...(prompt ? { prompt } : {}) };
        // Started afresh there (the turn that started last), then which prompt it is, if that's known yet.
        this.host.ui.write({ t: "turn", ...start });
        if (prompt) this.host.ui.write({ t: "turn", ...start, prompt });
    }

    /**
     * How full the context was, by how many messages the session had when it was measured (each reply's usage). A
     * compaction makes those counts mean other messages: they're forgotten then.
     */
    private contextAt = new Map<number, number>();

    /**
     * How full the context is after a rewind to the messages there are now: as measured when the session last had
     * that many (the reply before the prompt rewound to), else as the agent estimates its next request. Not 0, which
     * read as an empty context with turns still showing until the next reply.
     */
    contextRewound(): number {
        const count = this.host.session.messageCount;
        for (const at of [...this.contextAt.keys()]) if (at > count) this.contextAt.delete(at);
        const s = this.host.ui.state;
        return this.contextAt.get(count) ?? (s.messages === count && s.contextTokens ? s.contextTokens : undefined) ?? this.host.estimatedContext() ?? 0;
    }

    /** How full the context was when the session was left, if nothing has happened to it since (in a terminal, say) but a note written after its last turn. */
    lastContext(): number {
        const s = this.host.ui.state;
        if (s.contextTokens === undefined || s.messages === undefined) return 0;
        for (let i = this.host.session.messageCount - 1; i >= s.messages; i--) {
            const m = this.host.session.messageAt(i);
            if (m?.role !== "user" || !m.meta?.ended) return 0;
        }
        return s.messages <= this.host.session.messageCount ? s.contextTokens : 0;
    }

    /** The log's note of the mode, effort and context, for opening the session again. Not before the session is on disk: a new one may never be. */
    recordState(opts: { force?: boolean } = {}) {
        if (!opts.force && !existsSync(this.host.session.path)) return;
        const s = this.host.ui.state;
        const state = { mode: this.host.mode(), effort: this.host.effort(), contextTokens: this.host.view().state.contextTokens, messages: this.host.session.messageCount, at: promptPlace(this.host.segment(), this.host.session) };
        if (s.mode === state.mode && s.effort === state.effort && s.contextTokens === state.contextTokens && s.messages === state.messages && s.at === state.at) return;
        this.host.ui.write({ t: "state", ...state });
    }

    // What the log keeps of turns Claude Code or Codex answered, as they're
    // shown: each step and each sub-agent's, written when it's new or has
    // changed (at most once a flush), so a turn cut off part way keeps what
    // it did. What's still being written (text streaming in, a call's input)
    // waits until it's done, or the turn or session ends.

    /** Which prompt the running turn's record is of, once it's in the history: one sent at its place later isn't taken for it. */
    notePrompt() {
        const t = this.uiTurn;
        const m = t && !t.prompt ? this.host.session.messageAt(t.index) : undefined;
        if (!t || m?.role !== "user") return;
        t.prompt = promptKey(m);
        this.host.ui.write({ t: "turn", ...t });
    }

    /** A view change to note for the log, if it's of such a turn or sub-agent. */
    noteStep(o: SessionOp) {
        const mark = (dirty: Map<string, Set<string>>, key: string, id: string) => {
            let ids = dirty.get(key);
            if (!ids) dirty.set(key, (ids = new Set()));
            ids.add(id);
        };
        const ofBackend = (agentId: string) => {
            const a = this.host.view().agents.find((x) => x.id === agentId);
            return Boolean(a && this.backendTurns.has(a.turnId));
        };
        switch (o.op) {
            // (A block inside another, a sub-agent's call in its row, changes that one.)
            case "block":
                if (this.backendTurns.has(o.turnId)) mark(this.stepsDirty, o.turnId, o.parent ?? o.block.id);
                break;
            case "block.patch":
                if (this.backendTurns.has(o.turnId)) mark(this.stepsDirty, o.turnId, o.parent ?? o.blockId);
                break;
            case "block.remove":
            case "append":
                if (this.backendTurns.has(o.turnId)) mark(this.stepsDirty, o.turnId, o.blockId);
                break;
            case "agent":
                if (!this.backendTurns.has(o.agent.turnId)) break;
                mark(this.agentsDirty, o.agent.id, "");
                for (const b of o.agent.blocks) mark(this.agentsDirty, o.agent.id, b.id);
                break;
            case "agent.patch":
                if (ofBackend(o.id)) mark(this.agentsDirty, o.id, "");
                break;
            case "agent.block":
                if (ofBackend(o.id)) mark(this.agentsDirty, o.id, o.block.id);
                break;
            case "agent.block.patch":
            case "agent.append":
                if (ofBackend(o.id)) mark(this.agentsDirty, o.id, o.blockId);
                break;
        }
    }

    /** What changed since into the log; `all`: what's still being written too (the turn or the session is ending). */
    syncSteps(all = false) {
        for (const turnId of [...this.stepsDirty.keys()]) this.syncTurn(turnId, all);
        for (const id of [...this.agentsDirty.keys()]) this.syncAgent(id, all);
    }

    /** Where a backend's turn's steps go in the log; none until its prompt is in the history. */
    private stepsPlace(turnId: string, turn: Turn): { seg: number; index: number; prompt: string } | undefined {
        const known = this.stepsAt.get(turnId);
        if (known) return known;
        const seg = this.backendTurns.get(turnId);
        // Where its prompt went, a wake's too (it has no index: it isn't one to rewind to).
        const index = turn.pos?.index;
        // Its prompt, unless the history was compacted since (it's out of reach of rewind then).
        const prompt = seg === this.host.segment() && index !== undefined ? this.host.session.messageAt(index) : undefined;
        if (seg === undefined || index === undefined || prompt?.role !== "user" || !isPrompt(prompt)) return undefined;
        const at = { seg, index, prompt: promptKey(prompt) };
        this.stepsAt.set(turnId, at);
        return at;
    }

    /**
     * A block taken out of a turn is dropped from its logged steps too, whether or not they're still being kept (a steer
     * that came after it, or the turn's end, lets them go: syncTurn then writes nothing of it).
     */
    dropStep(turnId: string, blockId: string) {
        const turn = findTurn(this.host.view(), turnId);
        const place = turn && this.backendTurns.has(turnId) ? this.stepsPlace(turnId, turn) : undefined;
        if (place) this.host.ui.write({ t: "step", ...place, drop: blockId });
    }

    /** When each tool call still under way was last written to the UI log (syncTurn). */
    private liveStepAt = new Map<string, number>();

    syncTurn(turnId: string, all = false) {
        const ids = this.stepsDirty.get(turnId);
        if (!ids) return;
        const turn = findTurn(this.host.view(), turnId);
        // Gone (rebuilt after a rewind): nothing of it to write.
        if (!turn) return void this.stepsDirty.delete(turnId);
        const at = this.stepsPlace(turnId, turn);
        if (!at) {
            if (all) this.stepsDirty.delete(turnId);
            return;
        }
        let logged = this.stepsLogged.get(turnId);
        if (!logged) this.stepsLogged.set(turnId, (logged = new Map()));
        for (const id of [...ids]) {
            // From the end: what changed is nearly always the newest, and a long turn has thousands of steps.
            const i = turn.blocks.findLastIndex((b) => b.id === id);
            const b = turn.blocks[i];
            if (b && !all && (this.host.streaming(b.id) || (b.t === "tool" && b.status === "streaming"))) continue;
            // Under way: each flush's progress would be serialized again (and compared); once logged, again only a while
            // later. It stays to write: its end goes at once.
            const live = b?.t === "tool" && (b.status === "queued" || b.status === "running" || b.status === "awaiting");
            const wrote = this.liveStepAt.get(id);
            if (live && !all && wrote !== undefined && Date.now() - wrote < LIVE_STEP_MS) continue;
            if (live) this.liveStepAt.set(id, Date.now());
            else this.liveStepAt.delete(id);
            ids.delete(id);
            if (!b) {
                if (logged.delete(id)) this.host.ui.write({ t: "step", ...at, drop: id });
                continue;
            }
            const step = shownStep(b);
            const json = step && JSON.stringify(step);
            if (!step || logged.get(id) === json) continue;
            logged.set(id, json!);
            let after: string | null = null;
            for (let j = i - 1; j >= 0; j--) {
                if (shownStep(turn.blocks[j]!)) {
                    after = turn.blocks[j]!.id;
                    break;
                }
            }
            this.host.ui.write({ t: "step", ...at, block: step, after });
        }
        if (!ids.size) this.stepsDirty.delete(turnId);
    }

    syncAgent(id: string, all = false) {
        const ids = this.agentsDirty.get(id);
        if (!ids) return;
        const a = this.host.view().agents.find((x) => x.id === id);
        if (!a) {
            this.agentsDirty.delete(id);
            this.agentsLogged.delete(id);
            return;
        }
        let logged = this.agentsLogged.get(id);
        if (!logged) this.agentsLogged.set(id, (logged = { head: new Map(), blocks: new Map() }));
        if (ids.delete("")) {
            const head = agentHead(a);
            const patch: AgentHead = {};
            for (const [k, v] of Object.entries(head)) {
                const json = JSON.stringify(v);
                // Kept to compare against: a long value (its prompt, its report) as a hash of it.
                const seen = json === undefined || json.length <= 256 ? json : `#${json.length}:${Bun.hash(json).toString(36)}`;
                if (seen !== undefined && logged.head.get(k) !== seen) {
                    logged.head.set(k, seen);
                    (patch as Record<string, unknown>)[k] = v;
                }
            }
            // What it no longer has (a report, once it runs again).
            for (const k of [...logged.head.keys()]) {
                if ((head as Record<string, unknown>)[k] !== undefined) continue;
                logged.head.delete(k);
                (patch as Record<string, unknown>)[k] = null;
            }
            if (Object.keys(patch).length) this.host.ui.write({ t: "agent", id, head: patch });
        }
        // The log keeps its latest AGENT_KEPT steps: an older one changing (a long call ending) isn't written.
        const kept = a.blocks.length - AGENT_KEPT;
        for (const bid of [...ids]) {
            const i = a.blocks.findIndex((b) => b.id === bid);
            const b = a.blocks[i];
            if (b && !all && (this.host.agentText(id) === bid || (b.t === "tool" && b.status === "streaming"))) continue;
            ids.delete(bid);
            if (!b || i < kept) continue;
            const step = agentStep(b);
            const json = JSON.stringify(step);
            if (logged.blocks.get(bid) === json) continue;
            logged.blocks.set(bid, json);
            this.host.ui.write({ t: "agent", id, block: step, after: a.blocks[i - 1]?.id ?? null });
        }
        // What was written of steps the log no longer keeps needn't be remembered.
        if (logged.blocks.size > AGENT_KEPT) {
            const tail = new Set(a.blocks.slice(-AGENT_KEPT).map((b) => b.id));
            for (const bid of [...logged.blocks.keys()]) if (!tail.has(bid)) logged.blocks.delete(bid);
        }
        if (!ids.size) this.agentsDirty.delete(id);
    }

    /** A backend's turn is over (or is being cut off): all of it into the log, its sub-agents too, as they are now. */
    syncTurnAll(turnId: string) {
        this.syncTurn(turnId, true);
        for (const a of this.host.view().agents) if (a.turnId === turnId) this.syncAgent(a.id, true);
    }

    tokenTotals() {
        let tokensIn = 0;
        let tokensOut = 0;
        for (const { usage } of this.host.session.usageByModel.values()) {
            tokensIn += usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
            tokensOut += usage.outputTokens;
        }
        return { tokensIn, tokensOut };
    }
}
