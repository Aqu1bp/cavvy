// Applies SessionOps to a session view. The server keeps its own copy of
// every live session this way, and the GUI applies the very same ops (inside
// a Solid store's produce(), so only what changed re-renders). Pure: no Bun,
// Node or DOM imports.

import type { AgentRun, AgentsMore, Block, PlanLimits, SessionOp, SessionState, ToolBlock, ToolStatus, Turn } from "./protocol";

export interface SessionView {
    state: SessionState;
    turns: Turn[];
    agents: AgentRun[];
    /** In a window: turns before `turns` it hasn't been sent yet (SessionSnapshot.earlier). The server's has them all. */
    earlier?: number;
    /** In a window: sub-agents it hasn't been sent (SessionSnapshot.agentsMore). */
    agentsMore?: AgentsMore;
    /**
     * In a window: turns it hasn't been sent after the turn `after` (one of `turns`), before the next it has. A page
     * fetched around a turn far up (a jump to it), not every turn down to those it had (SessionTurnsPage.skipped).
     */
    gap?: { after: string; count: number };
}

/** All arguments are in and the call isn't finished yet. Its target is
 * ready to search, and the step log can record it ahead of its result. */
export const pendingToolResult = (status: ToolStatus) =>
    status === "running" || status === "queued" || status === "awaiting";

/** The live line and interrupted histories also count unfinished arguments. */
export const toolLive = ({ status }: Pick<ToolBlock, "status">) => status === "streaming" || pendingToolResult(status);

/** Keep the steps of a running agent, including while it waits for an answer. */
export const unfinishedAgent = (a: Pick<AgentRun, "status">) => a.status === "running" || a.status === "waiting";

/** A run from the previous session can no longer touch a worktree. */
export const agentLive = (a: Pick<AgentRun, "status" | "replayed">) => !a.replayed && unfinishedAgent(a);

/** What the Agents list keeps until the full turn or agent is opened. */
export function agentListing(a: AgentRun): AgentRun {
    const { blocks: _b, prompt: _p, report: _r, ...listed } = a;
    return { ...listed, blocks: [], partial: true };
}

/** Active agents can still receive steps even after the turn that started them is off screen. */
export function agentsAfterDrop(agents: readonly AgentRun[], gone: ReadonlySet<string>): AgentRun[] {
    return agents.map((a) => !gone.has(a.turnId) || a.partial || unfinishedAgent(a) ? a : agentListing(a));
}

/** A sub-agent's activity keeps this many blocks (the rest are counted in `dropped`). */
export const AGENT_BLOCKS = 300;

function findAgent(view: SessionView, id: string): AgentRun | undefined {
    return view.agents.find((a) => a.id === id);
}

/** Live output kept per running tool (the tail). */
export const PROGRESS_LIMIT = 12_000;
/** Tool output kept for display. */
export const OUTPUT_LIMIT = 24_000;

export function findTurn(view: SessionView, id: string): Turn | undefined {
    for (let i = view.turns.length - 1; i >= 0; i--) if (view.turns[i]!.id === id) return view.turns[i];
    return undefined;
}

function findIn(blocks: Block[], id: string): Block | undefined {
    for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i]!.id === id) return blocks[i];
    return undefined;
}

export function findBlock(turn: Turn, id: string, parent?: string): Block | undefined {
    if (parent) {
        const p = findIn(turn.blocks, parent);
        return p?.t === "tool" && p.sub ? findIn(p.sub.tools, id) : undefined;
    }
    return findIn(turn.blocks, id);
}

/** Keep the end of `s` (live output is read from the bottom). */
export function tail(s: string, max: number): string {
    if (s.length <= max) return s;
    const cut = s.slice(s.length - max);
    const nl = cut.indexOf("\n");
    return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}

/**
 * Object.assign for patches. On the wire an unset field is null (JSON has no
 * undefined), so null means "clear it".
 */
export function assign<T extends object>(target: T, patch: Partial<T>): void {
    const t = target as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) t[k] = v === null ? undefined : v;
}

/** JSON.stringify replacer: an explicitly cleared field travels as null. */
export function wireReplacer(_key: string, value: unknown): unknown {
    return value === undefined ? null : value;
}

/**
 * A session state as it arrives in a snapshot: its unset fields are null on the wire (wireReplacer),
 * and unset (undefined) for everything that reads them, as in `assign`.
 */
export function fromWireState(state: SessionState): SessionState {
    const out = { ...state } as Record<string, unknown>;
    for (const [k, v] of Object.entries(out)) if (v === null) out[k] = undefined;
    return out as unknown as SessionState;
}

/**
 * A plan's limits as they arrive (the "limits" event, limits.get), the same way: unset again, the plan's fields and
 * each window's. (A limit restored after a restart has no percentage: on the wire it was `usedPercent: null`.)
 */
export function fromWireLimits(limits: PlanLimits): PlanLimits {
    const unset = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as T;
    return { ...unset(limits), windows: (limits.windows ?? []).map(unset) };
}

export function applyOp(view: SessionView, op: SessionOp): void {
    switch (op.op) {
        case "state":
            assign(view.state, op.patch);
            return;
        case "turn":
            view.turns.push(op.turn);
            return;
        case "turn.patch": {
            const t = findTurn(view, op.turnId);
            if (t) assign(t, op.patch);
            return;
        }
        case "turn.remove": {
            const i = view.turns.findIndex((t) => t.id === op.turnId);
            if (i >= 0) view.turns.splice(i, 1);
            return;
        }
        case "block": {
            const t = findTurn(view, op.turnId);
            if (!t) return;
            if (op.parent) {
                const p = findIn(t.blocks, op.parent);
                if (p?.t === "tool" && p.sub && op.block.t === "tool") {
                    p.sub.tools.push(op.block);
                    // Only the last few are drawn; the count says how many there were.
                    if (p.sub.tools.length > 8) p.sub.tools.splice(0, p.sub.tools.length - 8);
                }
                return;
            }
            t.blocks.push(op.block);
            return;
        }
        case "block.patch": {
            const t = findTurn(view, op.turnId);
            const b = t && findBlock(t, op.blockId, op.parent);
            if (b) assign(b, op.patch as Partial<Block>);
            return;
        }
        case "block.remove": {
            const t = findTurn(view, op.turnId);
            if (!t) return;
            const i = t.blocks.findIndex((b) => b.id === op.blockId);
            if (i >= 0) t.blocks.splice(i, 1);
            return;
        }
        case "append": {
            const t = findTurn(view, op.turnId);
            const b = t && findBlock(t, op.blockId);
            if (!b) return;
            const rec = b as unknown as Record<string, unknown>;
            const next = String(rec[op.field] ?? "") + op.text;
            rec[op.field] = op.field === "progress" ? tail(next, PROGRESS_LIMIT) : op.field === "output" ? tail(next, OUTPUT_LIMIT) : next;
            return;
        }
        case "reset":
            view.turns = op.turns;
            if (view.gap) view.gap = undefined;
            if (view.earlier || op.earlier) view.earlier = op.earlier ?? 0;
            if (op.agents) view.agents = op.agents;
            if (op.agents && (view.agentsMore || op.agentsMore)) view.agentsMore = op.agentsMore;
            return;
        case "history.counts": {
            if (!view.earlier) return;
            view.earlier = Math.max(0, op.turns - view.turns.length - (view.gap?.count ?? 0));
            const count = op.agents - view.agents.length;
            if (count > 0) {
                let failed = op.failed;
                for (const a of view.agents) if (a.status === "failed") failed--;
                view.agentsMore = { count, failed: Math.max(0, failed) };
            } else if (view.agentsMore) view.agentsMore = undefined;
            return;
        }
        case "agent": {
            const i = view.agents.findIndex((a) => a.id === op.agent.id);
            if (i >= 0) view.agents[i] = op.agent;
            else view.agents.push(op.agent);
            return;
        }
        case "agent.patch": {
            const a = findAgent(view, op.id);
            if (a) assign(a, op.patch);
            return;
        }
        case "agent.block": {
            const a = findAgent(view, op.id);
            if (!a) return;
            const i = a.blocks.findIndex((b) => b.id === op.block.id);
            if (i >= 0) a.blocks[i] = op.block;
            else {
                a.blocks.push(op.block);
                if (a.blocks.length > AGENT_BLOCKS) {
                    const n = a.blocks.length - AGENT_BLOCKS;
                    a.blocks.splice(0, n);
                    a.dropped = (a.dropped ?? 0) + n;
                }
            }
            return;
        }
        case "agent.block.patch": {
            const b = findAgent(view, op.id)?.blocks.find((x) => x.id === op.blockId);
            if (b) assign(b, op.patch as Partial<Block>);
            return;
        }
        case "agent.append": {
            const b = findAgent(view, op.id)?.blocks.find((x) => x.id === op.blockId);
            if (!b) return;
            const rec = b as unknown as Record<string, unknown>;
            const next = String(rec[op.field] ?? "") + op.text;
            rec[op.field] = op.field === "progress" ? tail(next, PROGRESS_LIMIT) : next;
            return;
        }
    }
}

/** The turn blocks an op changes or reads (by id), or "all" for one that may touch any; none for the rest. */
function blocksTouched(op: SessionOp): string[] | "all" {
    switch (op.op) {
        case "state":
        case "history.counts":
        case "agent":
        case "agent.patch":
        case "agent.block":
        case "agent.block.patch":
        case "agent.append":
            return [];
        case "append":
        case "block.remove":
            return [op.blockId];
        case "block.patch":
            return op.parent ? [op.blockId, op.parent] : [op.blockId];
        case "block":
            return op.parent ? [op.block.id, op.parent] : [op.block.id];
        default:
            return "all";
    }
}

/**
 * Merge what a batch can say in fewer ops: consecutive appends to the same
 * field (a burst of tokens), consecutive agent and state patches, and patches
 * to the same block (a tool's input counter as it streams, a delegate's row
 * as its sub-agent works). A block's patch is merged into its earlier one
 * when nothing between touches that block, so the batch builds the same.
 */
export function coalesce(ops: SessionOp[]): SessionOp[] {
    const out: SessionOp[] = [];
    /** Each block's latest patch in `out` that a later one can still be merged into. */
    const patches = new Map<string, number>();
    const key = (turnId: string, blockId: string, parent?: string) => `${turnId}\u0000${blockId}\u0000${parent ?? ""}`;
    for (const op of ops) {
        if (op.op === "block.patch") {
            const k = key(op.turnId, op.blockId, op.parent);
            const at = patches.get(k);
            const into = at !== undefined ? out[at] : undefined;
            if (into?.op === "block.patch") {
                out[at!] = { ...into, patch: { ...into.patch, ...op.patch } as Partial<Block> };
                continue;
            }
        }
        const touched = blocksTouched(op);
        if (touched === "all") patches.clear();
        else if (touched.length)
            for (const [k, i] of patches) {
                const p = out[i] as Extract<SessionOp, { op: "block.patch" }>;
                if (touched.includes(p.blockId) || (p.parent !== undefined && touched.includes(p.parent))) patches.delete(k);
            }
        const last = out[out.length - 1];
        if (op.op === "block.patch") {
            out.push(op);
            patches.set(key(op.turnId, op.blockId, op.parent), out.length - 1);
        } else if (op.op === "append" && last?.op === "append" && last.turnId === op.turnId && last.blockId === op.blockId && last.field === op.field) {
            out[out.length - 1] = { ...last, text: last.text + op.text };
        } else if (op.op === "agent.append" && last?.op === "agent.append" && last.id === op.id && last.blockId === op.blockId && last.field === op.field) {
            out[out.length - 1] = { ...last, text: last.text + op.text };
        } else if (op.op === "agent.patch" && last?.op === "agent.patch" && last.id === op.id) {
            out[out.length - 1] = { ...last, patch: { ...last.patch, ...op.patch } };
        } else if (op.op === "state" && last?.op === "state") {
            out[out.length - 1] = { op: "state", patch: { ...last.patch, ...op.patch } };
        } else out.push(op);
    }
    return out;
}

/** Tool blocks in a turn, including a sub-agent's (for lookups by call id). */
export function isTool(b: Block | undefined): b is ToolBlock {
    return b?.t === "tool";
}

/**
 * A running call's progress as the windows keep it: its last PROGRESS_LIMIT characters (timeline.ts applyOp), the same
 * whatever came before them, so only those are sent. Sent whole, 50 MB of output was 5.6 MB to each window, in pieces
 * of up to 612 KB that took it 22-37 ms each to read (headless). Cut after it's redacted: never through a secret.
 */
export function lastProgress(op: SessionOp): SessionOp {
    // One more than is kept: what it's appended to is then cut where the whole would have been (tail: at a line).
    if ((op.op === "append" || op.op === "agent.append") && op.field === "progress" && op.text.length > PROGRESS_LIMIT + 1) return { ...op, text: op.text.slice(-(PROGRESS_LIMIT + 1)) };
    return op;
}

