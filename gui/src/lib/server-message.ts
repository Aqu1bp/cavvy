// What the server sends, checked before anything here acts on it: its events here, its answers in server-answer.ts.
import type { AgentRun, AppUpdateInfo, BrowserState, LentSession, MachineOverview, PhonesState, PlanLimits, ServerEvent, ServerMessage, ServedModel, SessionOp, SessionResumed, SessionSnapshot, SessionState, SessionSummary, SimulatorState, Turn, TurnPrompt } from "@shared/protocol";
import { ASK, BLOCK, fits, isObject, some, TEXT, texts, whole, type Fields, type Needed, type Shape, type ShapeOf, type Test } from "@shared/shape";

export const THINGS: ["object"] = ["object"];
export const WORDS: [typeof TEXT] = [TEXT];
const PROMPT = { text: TEXT, "imageSizes?": "array", "files?": THINGS, "scheduled?": TEXT, "from?": { id: TEXT, title: TEXT } } satisfies ShapeOf<TurnPrompt>;
export const TURN = { id: TEXT, blocks: [BLOCK], "prompt?": PROMPT } satisfies ShapeOf<Turn>;
const AGENT_TEXTS = texts("description", "agentType", "model", "prompt", "activity", "report");
export const AGENT = { id: TEXT, blocks: [BLOCK], ...AGENT_TEXTS } satisfies ShapeOf<AgentRun>;
const LISTED = { interactions: [ASK], todos: [{ content: TEXT, status: TEXT }], queued: WORDS, queueIds: ["number"], mcp: THINGS, shells: THINGS, secrets: WORDS, schedules: THINGS,
    "queuedAttached?": WORDS, "queuedModes?": WORDS, "queuedWhy?": WORDS, "watches?": THINGS, "backgroundTasks?": THINGS, "planLinks?": THINGS, "suggestions?": THINGS } satisfies ShapeOf<SessionState>;
// Its lists, where one is left out, are empty (fromWireState).
const STATE_SHAPE = { id: TEXT, cwd: TEXT, ...some(LISTED, "?") } as Shape;
const STATE: Test = (v) => fits(v, STATE_SHAPE);
export const ROW = { id: TEXT, cwd: TEXT } satisfies ShapeOf<SessionSummary>;
export const SNAPSHOT = { state: STATE, turns: [TURN], "agents?": [AGENT], seq: "number" } satisfies ShapeOf<SessionSnapshot>;
export const LIMITS = { provider: TEXT, "windows?": [{ id: TEXT, label: TEXT }] } satisfies ShapeOf<PlanLimits>;
export const SERVED = { provider: TEXT, model: TEXT, served: TEXT } satisfies ShapeOf<ServedModel>;
export const BROWSER = { status: TEXT, tabs: THINGS } satisfies ShapeOf<BrowserState>;
export const SIMULATOR = { status: TEXT, devices: THINGS, "inputCut?": WORDS } satisfies ShapeOf<SimulatorState>;
export const LENT = { asks: [ASK], "state?": SIMULATOR, "browserState?": BROWSER } satisfies ShapeOf<LentSession>;
export const MACHINE = { name: TEXT, state: TEXT, sessions: [ROW] } satisfies ShapeOf<MachineOverview>;
export const PHONES = { phones: THINGS } satisfies ShapeOf<PhonesState>;
export const UPDATE = { "changes?": THINGS } satisfies ShapeOf<AppUpdateInfo>;
export const RESUMED = { seq: "number", ops: "array" } satisfies ShapeOf<SessionResumed>;

/** A change to something shown: never to what it's found by, or to what other steps change (`kept`). */
const patch = (kept: string[], fields: Record<string, Shape>): Test => {
    const shape = some(fields, "~");
    return (v) => isObject(v) && !kept.some((k) => k in v) && fits(v, shape);
};
const BLOCK_PATCH = patch(["id", "t"], { text: TEXT, name: TEXT, title: TEXT, status: TEXT, command: TEXT, "output?": TEXT, "summary?": TEXT, "progress?": TEXT, "approval?": TEXT, "sub?": { tools: [BLOCK] }, "answers?": THINGS, "imageKeys?": WORDS, "details?": WORDS, source: TEXT, from: { id: TEXT, title: TEXT } });
const TURN_PATCH = patch(["id", "blocks"], { status: TEXT, "prompt?": PROMPT });
const AGENT_PATCH = patch(["id", "blocks"], { status: TEXT, ...AGENT_TEXTS });

const IN_SESSION = { sessionId: TEXT } as const;
const NOTICE = { ...IN_SESSION, kind: TEXT, title: TEXT, body: TEXT } as const;
const FRAME = { ...IN_SESSION, frameId: TEXT } as const;
const IN_TURN = { turnId: TEXT } as const;
const IN_BLOCK = { ...IN_TURN, blockId: TEXT } as const;
const IN_AGENT = { id: TEXT, blockId: TEXT } as const;

/** What each event can't be acted on without. Nothing more: a server can be older or newer than this window. */
const EVENTS: { [T in ServerEvent["type"]]: Needed<Extract<ServerEvent, { type: T }>, "type"> } = {
    "session.ops": { ...IN_SESSION, seq: "number", ops: "array" },
    "session.reload": IN_SESSION,
    "sessions.upsert": { session: ROW },
    "sessions.remove": { id: TEXT },
    "servers.progress": { name: TEXT, text: TEXT },
    "servers.link": { name: TEXT, state: TEXT },
    "servers.overview": { machine: MACHINE },
    "servers.session": { name: TEXT },
    "servers.notify": NOTICE,
    "servers.changed": { count: "number" },
    "offers.session": { name: TEXT, sessionId: TEXT, lent: LENT },
    "offers.call": { callId: TEXT, tool: TEXT, input: "object", session: "object" },
    "offers.cancel": { callId: TEXT },
    "peers.call": { callId: TEXT, op: TEXT, params: "object" },
    "browser.state": { ...IN_SESSION, state: BROWSER },
    "browser.frame": FRAME,
    "simulator.state": { ...IN_SESSION, state: SIMULATOR },
    "simulator.frame": FRAME,
    "phones.changed": { state: PHONES },
    "terminal.data": { id: TEXT, data: TEXT, pos: "number" },
    "terminal.exit": { id: TEXT, exitCode: "number" },
    "terminal.moved": { id: TEXT },
    notify: NOTICE,
    toast: { message: TEXT },
    draft: { ...IN_SESSION, text: TEXT, "images?": THINGS, "files?": THINGS },
    "models.changed": {},
    "providers.signIn": {},
    "scripts.changed": { project: TEXT },
    "suggestions.changed": {},
    limits: { limits: LIMITS },
    served: { served: SERVED },
    "keybindings.changed": { keybindings: "object" },
    "themes.changed": { themes: THINGS },
    "theme.apply": { request: TEXT },
    "app.update": { info: UPDATE },
};

/** The same for each step of a session. */
const OPS: { [T in SessionOp["op"]]: Needed<Extract<SessionOp, { op: T }>, "op"> } = {
    state: { patch: patch(["id"], { ...LISTED, cwd: TEXT }) },
    turn: { turn: TURN },
    "turn.patch": { ...IN_TURN, patch: TURN_PATCH },
    "turn.remove": IN_TURN,
    block: { ...IN_TURN, block: BLOCK },
    "block.patch": { ...IN_BLOCK, patch: BLOCK_PATCH },
    "block.remove": IN_BLOCK,
    append: { ...IN_BLOCK, field: TEXT, text: TEXT },
    reset: { turns: [TURN], "agents?": [AGENT] },
    agent: { agent: AGENT },
    "agent.patch": { id: TEXT, patch: AGENT_PATCH },
    "agent.block": { id: TEXT, block: BLOCK },
    "agent.block.patch": { ...IN_AGENT, patch: BLOCK_PATCH },
    "agent.append": { ...IN_AGENT, field: TEXT, text: TEXT },
};

export const steps = (ops: unknown[]) => ops.every((o) => isObject(o) && whole(o, o.op, OPS));

function serverEvent(e: unknown): ServerEvent | undefined {
    if (!isObject(e)) return undefined;
    if (whole(e, e.type, EVENTS) && (e.type !== "session.ops" || steps(e.ops as unknown[]))) return e as ServerEvent;
    // Steps of a session that can't be read leave what's shown behind: it's read again.
    return e.type === "session.ops" && typeof e.sessionId === "string" ? { type: "session.reload", sessionId: e.sessionId } : undefined;
}

/** What the server sent, or nothing. An answer to a call that says neither what it's answered with nor what went wrong ends it, as an error. */
export function serverMessage(raw: string): ServerMessage | undefined {
    let m: unknown;
    try {
        m = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (!isObject(m)) return undefined;
    if ("event" in m) {
        const event = serverEvent(m.event);
        return event && { event };
    }
    if (typeof m.id !== "number") return undefined;
    if ("result" in m && !("error" in m)) return { id: m.id, result: m.result };
    const e = isObject(m.error) ? m.error : {};
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    return { id: m.id, error: { message: text(e.message) ?? "Something went wrong.", code: text(e.code), folder: text(e.folder) } };
}
