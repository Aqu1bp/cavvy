// Rebuilding a session's timeline from disk, so an opened session looks the
// way it did live: the saved transcript (all of it, including what came
// before a compaction) plus the GUI's own log of what the transcript doesn't
// keep (diffs, summaries, timings, and the steps of turns Claude Code or Codex
// answered, which the transcript keeps as text), in ui/<session>.jsonl next to it.

import { imageKey } from "./tool-images";
import { createHash } from "crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { chmod, mkdir, open, rename, unlink } from "fs/promises";
import { dirname, join } from "path";
import { isEffort } from "../config/settings";
import type { AssistantMessage, Message, ToolCallPart, ToolResultPart, UserMessage } from "../providers/types";
import { textOf, toolCallsOf } from "../providers/types";
import { redact, redactedJson } from "../util/redact";
import { attachedPrompt } from "./attachments";
import { fileDiff, trimInput, truncateText } from "../git/diffs";
import type { AgentRun, Block, EffortLevel, FileDiff, NoticeBlock, NoticeData, PermissionModeId, ToolBlock, ToolCategoryId, Turn, TurnStatus } from "./protocol";
import { DELEGATE_TOOL } from "../agent/delegation";
import { shownCompactSummary } from "../agent/compact";
import { STEERING } from "../agent/history-digest";
import { savingRetry, type Session } from "../agent/session";
import { addNotice, noticesUpTo, savedLine, turnNotice, type Line, type TurnNotice } from "../agent/session-lines";
import { BLOCK, fits, isObject, type Shape, type ShapeOf } from "./shape";
import { eachLine, linesFromEnd } from "../util/lines";
import { nextSlice } from "../util/slices";
import { allProviders, getProvider } from "../providers/registry";
import { agentCli } from "../backends/defs";

/** Tool output sent inline; longer output is fetched when the row is opened. */
export const INLINE_OUTPUT = 4000;

export { STEERING };

const REMINDERS = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/** Tells one prompt from another, the same words sent again too (each has its own checkpoint), without keeping its text again. */
export function promptKey(m: UserMessage): string {
    return createHash("sha256").update(JSON.stringify([m.content, m.meta?.checkpoint ?? null])).digest("hex").slice(0, 16);
}

export function promptText(m: UserMessage): string {
    const first = m.content.find((p) => p.type === "text" && !/^<system-reminder>/.test(p.text));
    return (m.meta?.display ?? (first?.type === "text" ? first.text : textOf(m))).replace(REMINDERS, "").trim();
}

// ---------------------------------------------------------------------------
// The transcript, all segments

export interface Segment {
    /** The summary that started this segment (none for the first). */
    summary?: string;
    /** That summary was written while the conversation was idle, before its prompt cache expired. */
    idle?: boolean;
    /** Its message after the summary is the last one before it (a prompt waiting for its answer), moved here. */
    kept?: boolean;
    messages: Message[];
    /** How its turns ended, where the messages don't say (errors, limits). */
    notices?: TurnNotice[];
    /** Where its first messages were imported from (a Claude Code or Codex session). */
    imported?: { source: string; startedAt?: number; omitted: number };
}

/**
 * Every segment of a session file: a compaction starts a new one, a rewind cuts the current one. `session`: the
 * session just loaded from it, whose lines are used when it still has them (Session.takeLoadedLines), so the file
 * isn't read and parsed a second time.
 */
export function readSegments(file: string, session?: Pick<Session, "takeLoadedLines">): Segment[] {
    const loaded = session?.takeLoadedLines();
    if (loaded) return segmentsOf(loaded);
    const lines: Line[] = [];
    try {
        // A line at a time: a session of any size, never all of it as one string.
        eachLine(file, (raw) => {
            const l = savedLine(raw);
            if (l) lines.push(l);
        });
    } catch {
        return [{ messages: [] }];
    }
    return segmentsOf(lines);
}

type MessageLine = Extract<Line, { t: "msg" }>;

/**
 * A segment whose messages are taken from their lines when they're first read: a long session's lines are parsed as
 * they're needed (Session.read), and a first open builds its last segment's turns first (Runtime), the rest after.
 */
function lazySegment(): Segment & { lines: MessageLine[] } {
    let messages: Message[] | undefined;
    /** Lines not read into its messages yet: those since it was last read included (a rewind reads it, then more come). */
    let pending: MessageLine[] = [];
    const seg = {
        get messages(): Message[] {
            messages ??= [];
            if (pending.length) {
                // A line whose message isn't to be had (torn) isn't one.
                for (const l of pending) if (l.m) messages.push(l.m);
                pending = [];
            }
            return messages;
        },
        set messages(m: Message[]) {
            messages = m;
            pending = [];
        },
    } as Segment & { lines: MessageLine[] };
    // Not one of its fields: a segment read from lines is the same as one built whole (compared, serialized).
    Object.defineProperty(seg, "lines", { get: () => pending, enumerable: false });
    return seg;
}

function segmentsOf(lines: readonly Line[]): Segment[] {
    const segments: (Segment & { lines: MessageLine[] })[] = [lazySegment()];
    for (const l of lines) {
        const cur = segments[segments.length - 1]!;
        // Not read yet (its message parsed only if it is: lazySegment).
        if (l.t === "msg") cur.lines.push(l);
        else if (l.t === "compact") segments.push(Object.assign(lazySegment(), { summary: l.summary, ...(l.idle === true ? { idle: true } : {}), ...(l.kept === true ? { kept: true } : {}) }));
        else if (l.t === "rewind") {
            cur.messages = cur.messages.slice(0, l.count);
            if (cur.notices) cur.notices = noticesUpTo(cur.notices, l.count);
        } else if (l.t === "withdraw" && l.index < cur.messages.length) {
            // As Session.withdraw: the message goes, the notices after it move back one.
            const at = l.index;
            cur.messages.splice(at, 1);
            if (cur.notices) cur.notices = cur.notices.map((n) => (n.index > at ? { ...n, index: n.index - 1 } : n));
        } else if (l.t === "notice") {
            const n = turnNotice(l);
            if (n) addNotice((cur.notices ??= []), n);
        }
        else if (l.t === "import") cur.imported = { source: l.source, startedAt: l.startedAt, omitted: l.omitted };
    }
    return segments;
}

// ---------------------------------------------------------------------------
// The GUI's log

/** The session as the GUI last left it: its permission mode and effort (one chosen for it), and its context after `messages` messages. */
export interface UiState {
    mode?: PermissionModeId;
    effort?: EffortLevel;
    contextTokens?: number;
    messages?: number;
    /** The prompt it was left at (promptPlace). Empty: it was opened in another mode since, and `mode` is only what its model last heard. */
    at?: string;
}

/** What changed of a sub-agent, its steps aside: null for what it no longer has (a report, once it runs again). */
export type AgentHead = { [K in keyof Omit<AgentRun, "blocks">]?: AgentRun[K] | null };

export type UiRecord =
    | { t: "tool"; id: string; summary?: string; diff?: FileDiff; diagnostics?: ToolBlock["diagnostics"]; answers?: ToolBlock["answers"]; durationMs?: number; approval?: string; sandboxed?: boolean; images?: number; imageKeys?: string[]; job?: ToolBlock["job"]; at?: number }
    /** A turn's start (no `end`) begins its record afresh; its end adds to it, and so does its prompt's promptKey once that's in the history. */
    | { t: "turn"; seg: number; index: number; at: number; end?: number; status?: TurnStatus; prompt?: string }
    | { t: "pending-turn"; text: string; at: number }
    /**
     * A step of a turn Claude Code or Codex answered, as it was shown
     * (shownStep), written when it's new and again when it changes, so a
     * turn cut off part way (the server stopped or died) keeps what it did.
     * The transcript keeps only the turn's text and a note of what was done,
     * which is what other models are given; this is what the GUI shows
     * again. `after`: the step it follows (null: it's the first). `drop`: a
     * step taken back.
     */
    | { t: "step"; seg: number; index: number; /** promptKey of the prompt it answers. */ prompt?: string; block?: Block; after?: string | null; drop?: string }
    /** A sub-agent of such a turn, likewise: what changed of it (`head`), or one of its steps (agentStep), new or changed. */
    | { t: "agent"; id: string; head?: AgentHead; block?: Block; after?: string | null }
    | ({ t: "state" } & UiState)
    /** Earlier forms of these (a turn's steps all at once; a sub-agent whole), still read. */
    | { t: "blocks"; seg: number; index: number; blocks: Block[]; prompt?: string }
    | { t: "agent"; agent: AgentRun; id?: undefined };

const TURN_AT: Shape = { seg: "number", index: "number" };
/** What a record can't be taken up without. */
const RECORDS: { [T in UiRecord["t"]]: Shape } = {
    tool: { id: "string" },
    turn: { ...TURN_AT, at: "number", "end~": "number", "status~": "string" },
    "pending-turn": { text: "string", at: "number" },
    step: { ...TURN_AT, "block~": BLOCK },
    agent: (r) => fits(r, { id: "string", "head~": "object", "block~": BLOCK }) || fits(r, { agent: { id: "string", blocks: [BLOCK] } }),
    state: { "mode~": "string", "effort~": "string", "contextTokens~": "number", "messages~": "number", "at~": "string" } satisfies ShapeOf<UiState>,
    blocks: { ...TURN_AT, blocks: [BLOCK] },
};

/** A line of the log as read from disk; undefined for a torn one, and one that isn't what it says: a window is sent what's read here. */
export function uiRecord(raw: string): UiRecord | undefined {
    let r: unknown;
    try {
        r = JSON.parse(raw);
    } catch {
        return undefined;
    }
    return isObject(r) && typeof r.t === "string" && Object.hasOwn(RECORDS, r.t) && fits(r, RECORDS[r.t as UiRecord["t"]]) ? (r as UiRecord) : undefined;
}

/**
 * A step put where it goes: in place of itself, else after the one it follows (at the end if that one isn't there).
 * Looked for from the end: what's written is nearly always the newest step, and a long turn has thousands.
 */
function place(blocks: Block[], b: Block, after: string | null | undefined) {
    const i = blocks.findLastIndex((x) => x.id === b.id);
    if (i >= 0) {
        blocks[i] = b;
        return;
    }
    const j = after === null ? 0 : after === undefined ? -1 : blocks.findLastIndex((x) => x.id === after) + 1;
    blocks.splice(after === null || j > 0 ? j : blocks.length, 0, b);
}

/** The GUI's log of the session in `sessionFile` (UiLog). */
export function uiLogFile(sessionFile: string, id: string): string {
    return join(dirname(sessionFile), "ui", `${id}.jsonl`);
}

/** A light UiLog, as kept with a turn store: its state, and the turn that started last (what cutOffPrompt reads). */
export interface UiLight {
    state: UiState;
    lastStarted?: string;
    last?: Extract<UiRecord, { t: "turn" }>;
    created: boolean;
}

export class UiLog {
    tools = new Map<string, Extract<UiRecord, { t: "tool" }>>();
    turns = new Map<string, Extract<UiRecord, { t: "turn" }>>();
    /** Steps of backends' turns, by where their prompt is ("seg:index"). */
    steps = new Map<string, { blocks: Block[]; prompt?: string }>();
    agents = new Map<string, AgentRun>();
    /** Steps the log no longer keeps of each sub-agent (beyond its latest AGENT_KEPT): a late change to one doesn't bring it back. */
    private evicted = new Map<string, Set<string>>();
    state: UiState = {};
    /** The turn that started last ("seg:index"): it may never have ended. */
    lastStarted?: string;
    private file: string;
    private created = false;
    /** Its session was let go of: another process may be keeping this log now. */
    private closed = false;
    /** Records a write failed for (a full disk), in order: written before the next, tried again meanwhile. */
    private waiting: UiRecord[] = [];
    /** An append failed, maybe half way: the next starts on a line of its own (a torn line is skipped when read). */
    private torn = false;
    private retry?: ReturnType<typeof setTimeout>;

    /**
     * `light`: only what the session needs while it runs (its turns' records and its state), not every step, tool
     * record and sub-agent it ever logged, which only building its turns again needs (full()): opened from its turn
     * store (turn-store.ts), a session doesn't build them, and a long one's log is hundreds of megabytes of them.
     */
    constructor(sessionFile: string, id: string, readExisting = true, private light = false) {
        this.file = uiLogFile(sessionFile, id);
        if (readExisting) this.read();
    }

    /** The file this log is in. */
    get path(): string {
        return this.file;
    }

    /** Only what the session runs on from now (its turns built and stored: turn-store.ts), the rest let go of. */
    lighten() {
        if (this.light) return;
        this.light = true;
        this.tools.clear();
        this.steps.clear();
        this.agents.clear();
        this.evicted.clear();
        // Of its turns' records, the one that started last (lightState, cutOffPrompt).
        const last = this.lastStarted === undefined ? undefined : this.turns.get(this.lastStarted);
        this.turns.clear();
        if (last) this.turns.set(this.lastStarted!, last);
    }

    /** What a light log is (lightState): kept with a turn store, to open from without reading the log again. */
    lightState(): UiLight {
        const last = this.lastStarted === undefined ? undefined : this.turns.get(this.lastStarted);
        return { state: this.state, ...(this.lastStarted !== undefined && last ? { lastStarted: this.lastStarted, last } : {}), created: this.created };
    }

    /** Light, as `l` says it was: the log unchanged since (turn-store.ts checks), so it isn't read. */
    restore(l: UiLight) {
        this.light = true;
        this.state = { ...l.state };
        this.turns.clear();
        if (l.lastStarted !== undefined && l.last) {
            this.lastStarted = l.lastStarted;
            this.turns.set(l.lastStarted, l.last);
        }
        this.created = l.created;
    }

    /** All of it, steps and all (light, it had only its turns' records): to build the session's turns again. */
    full(): this {
        if (!this.light) return this;
        this.light = false;
        this.tools.clear();
        this.turns.clear();
        this.steps.clear();
        this.agents.clear();
        this.evicted.clear();
        this.state = {};
        this.lastStarted = undefined;
        this.read();
        return this;
    }

    /**
     * Only its end: back to where the turn at `key` ("seg:index") last started, and its latest state. What building
     * that turn and the ones after needs (their steps, tool records and sub-agents are logged as they happen, so after
     * it): a long session's log is hundreds of megabytes (171 for 100,000 items). False when that turn isn't in it.
     */
    readTail(key: string): boolean {
        const lines: string[] = [];
        let found = false;
        let stated = false;
        try {
            linesFromEnd(this.file, (raw) => {
                if (!raw) return true;
                const isState = raw.startsWith('{"t":"state"');
                // Past the turn: only its latest state, if it's not been read yet.
                if (found) {
                    if (!isState) return true;
                    lines.push(raw);
                    return false;
                }
                lines.push(raw);
                if (isState) stated = true;
                if (raw.startsWith('{"t":"turn"')) {
                    const r = uiRecord(raw);
                    found = r?.t === "turn" && `${r.seg}:${r.index}` === key && r.end === undefined && r.status === undefined && r.prompt === undefined;
                }
                return !(found && stated);
            });
        } catch {
            return false;
        }
        if (!found) return false;
        for (let i = lines.length - 1; i >= 0; i--) {
            const r = uiRecord(lines[i]!);
            if (r) this.apply(r);
        }
        this.created = true;
        return true;
    }

    /** All of it, now (after readTail found too little). */
    readAll() {
        this.light = false;
        this.tools.clear();
        this.turns.clear();
        this.steps.clear();
        this.agents.clear();
        this.evicted.clear();
        this.state = {};
        this.lastStarted = undefined;
        this.read();
    }

    /**
     * All of it read again (after readTail), a slice at a time, into a log of its own, then taken for this one's: what's
     * written meanwhile is in the file, read with the rest (the last of it read and taken in the same task).
     */
    async readAllSoon(): Promise<void> {
        // (Not read now: it's read here, a slice at a time.)
        const all = new UiLog(this.file, "", false);
        all.file = this.file;
        let fd: number;
        try {
            fd = openSync(this.file, "r");
        } catch {
            return;
        }
        try {
            const chunk = Buffer.allocUnsafe(1024 * 1024);
            let rest: Buffer = Buffer.alloc(0);
            let pos = 0;
            let since = performance.now();
            for (;;) {
                const n = readSync(fd, chunk, 0, chunk.length, pos);
                if (n <= 0) break;
                pos += n;
                const buf = rest.length ? Buffer.concat([rest, chunk.subarray(0, n)]) : chunk.subarray(0, n);
                const nl = buf.lastIndexOf(10);
                if (nl < 0) {
                    rest = Buffer.from(buf);
                    continue;
                }
                for (const raw of buf.subarray(0, nl).toString("utf-8").split("\n")) {
                    if (!raw) continue;
                    const r = uiRecord(raw);
                    if (r) all.apply(r);
                }
                rest = Buffer.from(buf.subarray(nl + 1));
                // More to read: the rest of the server gets on meanwhile. (At the end, none: it's taken now.)
                if (performance.now() - since > 8 && pos < fstatSync(fd).size) {
                    await nextSlice();
                    since = performance.now();
                    // Let go of meanwhile (its session closed): read no more of it.
                    if (this.closed) return;
                }
            }
        } finally {
            closeSync(fd);
        }
        if (this.closed) return;
        this.tools = all.tools;
        this.turns = all.turns;
        this.steps = all.steps;
        this.agents = all.agents;
        this.evicted = all.evicted;
        this.state = all.state;
        this.lastStarted = all.lastStarted;
        this.light = false;
    }

    private read() {
        try {
            // A line at a time: a log of any size (one past 2 GiB, read as one string, failed: the session showed none of
            // its steps). Light, a step's or a sub-agent's line isn't parsed at all.
            eachLine(this.file, (raw) => {
                if (!raw) return;
                if (this.light && (raw.startsWith('{"t":"step"') || raw.startsWith('{"t":"tool"') || raw.startsWith('{"t":"agent"') || raw.startsWith('{"t":"blocks"'))) return;
                const r = uiRecord(raw);
                if (r) this.apply(r);
            });
            this.created = true;
        } catch {
            // None yet.
        }
    }

    private apply(r: UiRecord) {
        // Light: what's written of steps, tools and sub-agents goes to the file, not into memory (full() reads it back).
        if (this.light && (r.t === "step" || r.t === "tool" || r.t === "agent" || r.t === "blocks")) return;
        if (r.t === "tool") this.tools.set(r.id, { ...this.tools.get(r.id), ...r });
        else if (r.t === "turn") {
            const k = `${r.seg}:${r.index}`;
            // A turn starting where another was (that one was rewound) owes it nothing.
            const start = r.end === undefined && r.status === undefined && r.prompt === undefined;
            if (start) {
                this.steps.delete(k);
                this.lastStarted = k;
                // Light, only the turn that started last is read (lighten).
                if (this.light) this.turns.clear();
            }
            this.turns.set(k, start ? r : { ...this.turns.get(k), ...r });
        } else if (r.t === "step") {
            const k = `${r.seg}:${r.index}`;
            let s = this.steps.get(k);
            // Another prompt's (one sent there where this log wasn't kept) start afresh.
            if (!s || s.prompt !== r.prompt) this.steps.set(k, (s = { blocks: [], prompt: r.prompt }));
            if (typeof r.drop === "string") s.blocks = s.blocks.filter((b) => b.id !== r.drop);
            else if (typeof r.block?.id === "string") place(s.blocks, r.block, r.after);
        } else if (r.t === "agent" && r.id === undefined) {
            if (typeof r.agent?.id === "string") this.agents.set(r.agent.id, r.agent);
        } else if (r.t === "agent" && typeof r.id === "string") {
            let a = this.agents.get(r.id);
            if (r.head) {
                const next: Record<string, unknown> = { ...(a ?? { status: "stopped", startedAt: 0, toolCount: 0, tokens: 0, description: "", agentType: "", turnId: "" }) };
                for (const [key, v] of Object.entries(r.head)) {
                    if (v === null) delete next[key];
                    else next[key] = v;
                }
                a = { ...(next as unknown as AgentRun), id: r.id, blocks: a?.blocks ?? [] };
                this.agents.set(r.id, a);
            }
            if (a && typeof r.block?.id === "string" && !this.evicted.get(r.id)?.has(r.block.id)) {
                place(a.blocks, r.block, r.after);
                if (a.blocks.length > AGENT_KEPT) {
                    const gone = a.blocks.splice(0, a.blocks.length - AGENT_KEPT);
                    a.dropped = (a.dropped ?? 0) + gone.length;
                    let ids = this.evicted.get(r.id);
                    if (!ids) this.evicted.set(r.id, (ids = new Set()));
                    for (const b of gone) ids.add(b.id);
                }
            }
        } else if (r.t === "blocks" && Array.isArray(r.blocks)) {
            // Written by this change's first versions: a turn's steps all at once, at its end.
            this.steps.set(`${r.seg}:${r.index}`, { blocks: r.blocks, prompt: r.prompt });
        } else if (r.t === "state") {
            const { t: _, ...state } = r;
            this.state = { ...this.state, ...state };
        }
    }

    turn(seg: number, index: number) {
        return this.turns.get(`${seg}:${index}`);
    }

    /**
     * The steps of the turn at that prompt, when a backend answered it. Not
     * if the prompt there is another one (put there where this log wasn't
     * kept: in a terminal, after a rewind).
     */
    shown(seg: number, index: number, prompt: UserMessage): Block[] | undefined {
        const r = this.steps.get(`${seg}:${index}`);
        return r?.blocks.length && (r.prompt === undefined || r.prompt === promptKey(prompt)) ? r.blocks : undefined;
    }

    /** Nothing more is written (the session is being let go of, like Session.release): what waited, if it can be now. */
    close() {
        if (this.waiting.length) this.write();
        if (this.retry) clearTimeout(this.retry);
        this.retry = undefined;
        this.closed = true;
    }

    /**
     * Redacted like everything written to disk. Where it fails (a full disk), the session keeps working: what wasn't
     * written goes before the next record, in order and none twice, and is tried again meanwhile (Session.write too).
     */
    write(r?: UiRecord) {
        if (this.closed) return;
        if (r) {
            this.apply(r);
            this.waiting.push(r);
        }
        if (!this.waiting.length) return;
        let saved = 0;
        try {
            if (!this.created) {
                mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
                if (!existsSync(this.file)) {
                    appendFileSync(this.file, "", { mode: 0o600 });
                    chmodSync(this.file, 0o600);
                }
                this.created = true;
            }
            for (; saved < this.waiting.length; saved++) {
                appendFileSync(this.file, (this.torn ? "\n" : "") + redactedJson(this.waiting[saved]!) + "\n");
                this.torn = false;
            }
            this.waiting = [];
            if (this.retry) clearTimeout(this.retry);
            this.retry = undefined;
        } catch {
            this.waiting.splice(0, saved);
            this.torn = true;
            if (this.retry) clearTimeout(this.retry);
            this.retry = setTimeout(() => {
                this.retry = undefined;
                this.write();
            }, savingRetry.ms);
            this.retry.unref?.();
        }
    }
}

/**
 * A session's log read whole, a slice at a time (readAllSoon): the server gets on meanwhile. Undefined when it has
 * none. For a fork (forkUiLog), read before it's made: a 100,000-item Claude Code session's is 189 MB, 1.2 s to read.
 */
export async function readUiLogSoon(sessionFile: string, id: string): Promise<UiLog | undefined> {
    const log = new UiLog(sessionFile, id, false);
    if (!existsSync(log.path)) return undefined;
    await log.readAllSoon();
    return log;
}

/**
 * A fork's log, from the original's: what its copied turns need (tool rows'
 * summaries and diffs, turn times). The fork's segments are the original's up
 * to the cut, so records keep their keys. Written in one go, before the fork
 * is opened. `o.source`: the original's log, read already (readUiLogSoon);
 * `o.segments`: the fork's, read already.
 *
 * Laid out as a log written as the turns ran: each turn's start, its steps and
 * tools, then its end, and a state last. Opening the fork reads it from its
 * end, back to its last turns' starts (UiLog.readTail): with each turn's
 * record whole and every tool at the end, it read all of it (0.6 s for a
 * 100,000-item Claude Code session's fork, each time it was opened).
 */
export function forkUiLog(from: { file: string; id: string }, to: { file: string; id: string }, o: { source?: UiLog | null; segments?: Segment[] } = {}) {
    const source = o.source === undefined ? new UiLog(from.file, from.id) : o.source;
    // None to fork (an original that never had one, or lost it).
    if (!source) return;
    const out = [...forkUiLines(source, o.segments ?? readSegments(to.file))];
    if (!out.length) return;
    const file = uiLogFile(to.file, to.id);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(tmp, out.join("\n") + "\n", { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, file);
    } catch {
        // The timeline is rebuilt without it (derived summaries, no timings).
        try {
            unlinkSync(tmp);
        } catch {
            // never made
        }
    }
}

/**
 * forkUiLog, a slice at a time, and written while the server gets on: a 100,000-item Claude Code session's fork has
 * 189 MB of it, which held the server 1.4 s made and written at once.
 */
export async function forkUiLogSoon(to: { file: string; id: string }, source: UiLog, segments: Segment[]): Promise<void> {
    const file = uiLogFile(to.file, to.id);
    const tmp = `${file}.${process.pid}.tmp`;
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
        let chunk: string[] = [];
        let size = 0;
        let since = performance.now();
        for (const line of forkUiLines(source, segments)) {
            chunk.push(line);
            size += line.length;
            if (size < 4 * 1024 * 1024 && performance.now() - since < 8) continue;
            if (!fh) {
                await mkdir(dirname(file), { recursive: true, mode: 0o700 });
                fh = await open(tmp, "w", 0o600);
            }
            await fh.write(chunk.join("\n") + "\n");
            chunk = [];
            size = 0;
            await nextSlice();
            since = performance.now();
        }
        if (!fh && !chunk.length) return;
        if (!fh) {
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            fh = await open(tmp, "w", 0o600);
        }
        if (chunk.length) await fh.write(chunk.join("\n") + "\n");
        await fh.close();
        fh = undefined;
        await chmod(tmp, 0o600);
        await rename(tmp, file);
    } catch {
        // The timeline is rebuilt without it (derived summaries, no timings).
        await fh?.close().catch(() => undefined);
        await unlink(tmp).catch(() => undefined);
    }
}

/**
 * A fork's log, line by line (forkUiLog): those of its turns' records in `source` (keyed by segment and index, the
 * original's up to the cut), each redacted again as it's written.
 *
 * Laid out as a log written as the turns ran: each turn's start, its steps and tools, then its end, and a state last.
 * Opening the fork reads it from its end, back to its last turns' starts (UiLog.readTail): with each turn's record
 * whole and every tool at the end, it read all of it (0.6 s for a 100,000-item Claude Code session's fork, each time
 * it was opened).
 */
function* forkUiLines(source: UiLog, segments: Segment[]): Generator<string> {
    let calls = new Set<string>();
    /** The turn whose steps and tools are being written: its end goes after them. */
    let current: Extract<UiRecord, { t: "turn" }> | undefined;
    let any = false;
    function* close() {
        for (const id of calls) {
            const tool = source.tools.get(id);
            if (tool) yield redactedJson(tool);
        }
        calls = new Set();
        if (current && (current.end !== undefined || current.status !== undefined || current.prompt !== undefined)) yield redactedJson(current);
        current = undefined;
    }
    for (const [si, seg] of segments.entries()) {
        for (const [index, m] of seg.messages.entries()) {
            const turn = source.turn(si, index);
            // The same index can belong to a different prompt after a rewind.
            if (turn && (turn.prompt === undefined || (m.role === "user" && turn.prompt === promptKey(m)))) {
                yield* close();
                // Its start, as it was written: what reading from the end stops at.
                yield redactedJson({ t: "turn", seg: turn.seg, index: turn.index, at: turn.at });
                current = turn;
                any = true;
            }
            if (m.role === "assistant") for (const p of m.content) if (p.type === "tool_call") calls.add(p.id);
            if (m.role !== "user") continue;
            const blocks = source.shown(si, index, m);
            if (!blocks) continue;
            yield redactedJson({ t: "blocks", seg: si, index, prompt: promptKey(m), blocks });
            any = true;
            for (const b of blocks) if (b.t === "tool") calls.add(b.id);
        }
    }
    for (const id of calls) if (source.tools.has(id)) any = true;
    yield* close();
    // State, pending turns and delegated runs belong to the original. Only
    // its completed timeline is inherited; the fork gets its own live state.
    // (One with nothing in it: reading from the end stops at the first state it finds.)
    if (any) yield redactedJson({ t: "state" });
}

// ---------------------------------------------------------------------------
// Tool results as blocks

export interface ToolMeta {
    title: string;
    category?: ToolCategoryId;
}

/** A diff for an edit from its input, when the log doesn't have the real one. */
function diffFromInput(call: ToolCallPart): FileDiff | undefined {
    const i = call.input ?? {};
    const path = String(i.file_path ?? i.notebook_path ?? i.path ?? "");
    if (!path) return undefined;
    if (call.name === "Edit" && typeof i.old_string === "string" && typeof i.new_string === "string") return fileDiff(path, i.old_string, i.new_string, { context: 2 });
    if (call.name === "MultiEdit" && Array.isArray(i.edits)) {
        const edits = i.edits as { old_string?: string; new_string?: string }[];
        return fileDiff(path, edits.map((e) => e.old_string ?? "").join("\n"), edits.map((e) => e.new_string ?? "").join("\n"), { context: 2 });
    }
    if (call.name === "Write" && typeof i.content === "string") return fileDiff(path, null, i.content);
    return undefined;
}

/** `agent`: a sub-agent's call, whose report can end with a backend's actions note (for models, not the reader), dropped before it's clipped. */
export function resultPatch(text: string, isError: boolean | undefined, agent = false): Partial<ToolBlock> {
    const denied = /^The user declined/.test(text);
    const out = truncateText(agent ? withoutActionsNote(text) : text, INLINE_OUTPUT);
    return {
        status: denied ? "denied" : isError ? "error" : "ok",
        output: out.text,
        ...(out.truncated ? { outputTruncated: true } : {}),
    };
}

export function toolBlockFromCall(call: ToolCallPart, meta: ToolMeta): ToolBlock {
    return { t: "tool", id: call.id, name: call.name, title: meta.title, category: meta.category, input: trimInput(call.input), status: "running", ...(runsAgent(call.name) ? { agent: true } : {}) };
}

/** A call that runs a sub-agent: Task, or Claude Code's or Codex's delegate. */
export function runsAgent(toolName: string): boolean {
    return toolName === "Task" || toolName === DELEGATE_TOOL;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

/** A sub-agent as its call shows it, before any of its activity is known. */
export function agentFromCall(b: ToolBlock, turnId: string, ownModel?: string): AgentRun {
    const i = b.input ?? {};
    const model = text(i.model);
    return {
        id: b.id,
        turnId,
        // A skill that runs as its own agent is named by the skill ("code-review"), not its call ("Skill(code-review)").
        description: text(i.description) ?? (b.name === "Skill" ? text(i.skill) : undefined) ?? b.title,
        agentType: text(i.subagent_type) ?? text(i.agent) ?? "general-purpose",
        model: model && model !== ownModel ? model : undefined,
        effort: isEffort(i.effort) ? i.effort : undefined,
        prompt: text(i.prompt) ?? text(i.task),
        status: "running",
        startedAt: b.startedAt ?? Date.now(),
        toolCount: 0,
        tokens: 0,
        blocks: [],
    };
}

let actionsNote: RegExp | undefined;

/**
 * Text without the note Claude Code or Codex leave after their reply in history,
 * "[Claude Code used: Bash(…), Edit(…)]" (Agent.recordBackendTurn). It's there so
 * other models know what was done; the transcript shows the steps themselves.
 */
export function withoutActionsNote(text: string): string {
    return text.replace(actionsNoteRe(), "").trim();
}

function actionsNoteRe(): RegExp {
    if (!actionsNote) {
        // A CLI's named instances (added later, or removed since) are "<its name> · <theirs>".
        const names = allProviders()
            .filter((p) => p.kind === "agent" && !p.instanceOf)
            .map((p) => `${p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: · [^\\]\\n]+?)?`);
        actionsNote = new RegExp(`(^|\\n\\n)\\[(?:${names.join("|")}) used: ([\\s\\S]*?)\\](?=\\n\\n|$)`, "g");
    }
    actionsNote.lastIndex = 0;
    return actionsNote;
}

/** What the note lists ("Bash(npm test), Edit(src/x.ts)"), for turns whose steps weren't seen (imported ones). */
export function actionsInNote(text: string): string[] {
    return [...text.matchAll(actionsNoteRe())].map((m) => m[2]!.trim()).filter(Boolean);
}

/**
 * A reopened session's sub-agents. One of a backend's turn comes back as the
 * log last saw it (`recorded`); any other from its call and result (what it
 * did along the way isn't kept).
 */
export function agentsFromTurns(turns: Turn[], ownModel?: string, recorded?: Map<string, AgentRun>): AgentRun[] {
    const out: AgentRun[] = [];
    for (const t of turns) {
        for (const b of t.blocks) {
            if (b.t !== "tool") continue;
            const rec = recorded?.get(b.id);
            if (rec) {
                out.push(restoredAgent(rec, t));
                continue;
            }
            if (!b.agent) continue;
            const status = b.status === "ok" ? "done" : b.status === "error" || b.status === "denied" ? "failed" : "stopped";
            const startedAt = b.startedAt ?? t.startedAt ?? 0;
            out.push({ ...agentFromCall(b, t.id, ownModel), status, startedAt, ...(b.durationMs !== undefined && startedAt ? { endedAt: startedAt + b.durationMs } : {}), report: b.output && withoutActionsNote(b.output), replayed: true });
        }
    }
    // A sub-agent's own (a delegated Codex task's) has its call in that one's steps, not in a turn: it comes back with it.
    for (let i = 0; i < out.length && recorded; i++) {
        const up = out[i]!;
        const turn = turns.find((t) => t.id === up.turnId)!;
        for (const rec of recorded.values()) if (rec.parentId === up.id && !out.some((a) => a.id === rec.id)) out.push(restoredAgent(rec, turn));
    }
    return out;
}

/** A logged sub-agent as it comes back: nothing of it runs any more, and there's no task to stop. */
function restoredAgent(rec: AgentRun, t: Turn): AgentRun {
    const live = rec.status === "running" || rec.status === "waiting";
    return { ...rec, turnId: t.id, taskId: undefined, activity: undefined, replayed: true, blocks: rec.blocks.map(ended), ...(live ? { status: "stopped", endedAt: rec.endedAt ?? t.endedAt } : {}) };
}

// ---------------------------------------------------------------------------
// A turn cut off

/** How an interrupted turn ends in the history (as Agent writes it when a turn is stopped). */
export const INTERRUPTED = "[Request interrupted by user]";

/** A message the user sent that starts a turn of its own: a prompt, a command, a wake. */
export const isPrompt = (m: Message) => m.role === "user" && (m.meta?.kind === undefined || m.meta.kind === "prompt" || m.meta.kind === "command" || m.meta.kind === "wake");
/** Where a turn starts: a prompt, or tool results a message sent meanwhile rides along with. */
const startsTurn = (m: Message) => isPrompt(m) || (m.role === "user" && m.meta?.kind === "tool_results" && m.content.some((p) => p.type === "text" && p.text.startsWith(STEERING)));

/**
 * The prompt of the session's last turn (its index), if that turn was cut
 * off: the log saw it start and never end, and nothing in the history after
 * its prompt says how it ended (a reply, an interrupt). The server stopped
 * or died before the turn could say. Not when the history went on after it
 * (in a terminal, which keeps no log), was rewound past it, or compacted.
 */
export function cutOffPrompt(ui: UiLog, seg: number, messages: readonly Message[], notices: TurnNotice[] = [], base = 0): number | undefined {
    const rec = ui.lastStarted ? ui.turns.get(ui.lastStarted) : undefined;
    if (!rec || rec.seg !== seg || rec.end !== undefined || rec.status !== undefined || rec.index < base) return undefined;
    const prompt = messages[rec.index - base];
    if (!prompt || !startsTurn(prompt) || messages.slice(rec.index - base + 1).some(startsTurn)) return undefined;
    // Another prompt there (that one was rewound in a terminal, this one sent there).
    if (rec.prompt !== undefined && rec.prompt !== promptKey(prompt as UserMessage)) return undefined;
    // A note of how it ended (an error), unless it went on after that (a Stop hook kept it going after a warning).
    const wentOn = (from: number) => messages.slice(from - base).some((m) => m.role === "assistant" || m.meta?.kind === "reminder" || m.meta?.kind === "continuation");
    if (notices.some((n) => n.index > rec.index && !wentOn(n.index))) return undefined;
    const last = messages[messages.length - 1]!;
    if (last.role === "assistant" && !toolCallsOf(last).length) return undefined;
    // Interrupted already (as a stop writes it, for tools too).
    if (last.role === "user" && (last.meta?.kind === "interrupt" || last.content.some((p) => p.type === "text" && p.text.startsWith("[Request interrupted")))) return undefined;
    return rec.index;
}

/** What's read of a session to know where it was left, without reading its messages. */
type LeftAt = Pick<Session, "lastPrompt" | "messageAt">;

/** Keys of prompts, which are worked out from all they hold (their images too). */
const keys = new WeakMap<Message, string>();

/** The prompt a session is at: where its last one is, and which. */
export function promptPlace(seg: number, session: LeftAt): string {
    const last = session.lastPrompt;
    if (!last) return `${seg}`;
    let key = keys.get(last.message);
    if (!key) keys.set(last.message, (key = promptKey(last.message as UserMessage)));
    return `${seg}:${last.index}:${key}`;
}

/**
 * Is the session where the GUI left it? A terminal may have gone on with it since, in a mode of its own that this
 * log doesn't have. By the state's note, or, for a turn cut off before that was written, by the turn's own (a
 * steering message's comes after the last prompt).
 */
export function leftAsLogged(ui: UiLog, seg: number, session: LeftAt): boolean {
    if (ui.state.at === "") return false;
    if (ui.state.at === promptPlace(seg, session)) return true;
    const rec = ui.lastStarted ? ui.turns.get(ui.lastStarted) : undefined;
    if (!rec?.prompt || rec.seg !== seg || rec.index < (session.lastPrompt?.index ?? 0)) return false;
    const prompt = session.messageAt(rec.index);
    return prompt?.role === "user" && promptKey(prompt) === rec.prompt;
}

// ---------------------------------------------------------------------------
// What the log keeps of a backend's turn

/** A sub-agent's steps kept in the log, and how much of each one's output. */
export const AGENT_KEPT = 100;
const AGENT_OUTPUT = 1000;

/** A step as it's kept: live-only fields go, and so does a diff (a call's own record has it); output is cut to `output`, if given. */
function keptBlock(b: Block, output?: number): Block {
    if (b.t !== "tool") return { ...b };
    const { progress: _p, receiving: _r, diff: _d, ...rest } = b;
    if (output === undefined || rest.output === undefined || rest.output.length <= output) return rest;
    return { ...rest, output: truncateText(rest.output, output).text, outputTruncated: true };
}

/**
 * A step of a turn a backend answered, as it's written to the log: text,
 * thinking and tool calls (notices, compactions and shell commands have
 * records of their own, or none: undefined). Outputs are as shown, already
 * cut to INLINE_OUTPUT.
 */
export function shownStep(b: Block): Block | undefined {
    // A message from another session that joined the turn: kept as it was shown (and dropped if it was taken back).
    if (b.t === "peer") return b;
    // What happened to the work while it ran (a compaction, a wake that joined it): kept in its place.
    if (b.t === "notice" && (b.compacted || b.wake || b.answered)) return b;
    return b.t === "text" || b.t === "thinking" || b.t === "tool" ? keptBlock(b) : undefined;
}

/** A sub-agent's step as it's written to the log: its output cut, without a diff. The log keeps its latest AGENT_KEPT. */
export function agentStep(b: Block): Block {
    return keptBlock(b, AGENT_OUTPUT);
}

/** A sub-agent as it's written to the log, its steps aside (they're written one by one), and what it's doing now (nothing is, once it's reopened). */
export function agentHead(a: AgentRun): AgentHead {
    const { blocks: _b, activity: _a, dropped: _d, ...head } = a;
    return head;
}

// ---------------------------------------------------------------------------
// Replay

export interface ReplayInput {
    segments: Segment[];
    /** The current segment as the live session has it (repaired tail included). */
    current: Message[];
    /** The live session's notices for the current segment (the file's when not given). */
    currentNotices?: TurnNotice[];
    ui: UiLog;
    meta: (call: ToolCallPart) => ToolMeta;
    newId: () => string;
    /**
     * The segment `segments[0]` is (they're the last ones: those before are built already), and that its compaction's
     * turn is among those (it isn't made again). A segment a compaction kept a prompt in can't be the first given.
     */
    from?: { segment: number; marked: boolean };
    /**
     * Only the current segment's messages from `start` (a prompt: its turn starts there) to before `end` (another),
     * with the notices they end: a part of its turns, as building them all makes them (Runtime: a long session's
     * latest built first, the rest after, a part at a time). Starting past its first message, its compaction's and
     * import's turns aren't among them.
     */
    range?: { start: number; end?: number };
}

/** A kept notice as the transcript shows it (a live one is built the same way: Runtime.notice). */
export function noticeBlock(n: Omit<TurnNotice, "index" | "at">, id: string): NoticeBlock {
    const { level, text, details, source, title, link, account, stopped, limit, compacted, wake } = n;
    return { t: "notice", id, level, text, ...(n.answered ? { answered: n.answered } : {}), ...(details ? { details } : {}), ...(source ? { source } : {}), ...(title ? { title } : {}), ...(link ? { link } : {}), ...(account ? { account } : {}), ...(stopped ? { stopped } : {}), ...(limit ? { limit } : {}), ...(compacted ? { compacted } : {}), ...(wake ? { wake } : {}) };
}

/** A notice as it happens (an agent's event): its text the data's, if it has one, else the message; redacted. */
export function liveNotice(id: string, level: NoticeBlock["level"], message: string, data: NoticeData = {}): NoticeBlock {
    const { text, title, link, ...rest } = data;
    return noticeBlock({ level, text: redact(text ?? message), ...rest, ...(title ? { title: redact(title) } : {}), ...(link ? { link: redact(link) } : {}) }, id);
}

/** Replays one transcript segment into `turns` while keeping per-segment state without per-message closures. */
class SegmentReplayer {
    private readonly seg: Segment;
    private readonly si: number;
    private readonly archived: boolean;
    private readonly part: ReplayInput["range"];
    private readonly midway: boolean;
    private readonly notices: TurnNotice[];
    private readonly moved: number;
    private readonly before: number;
    private readonly tools = new Map<string, ToolBlock>();
    // Turns whose steps came from the log: the transcript's text of them isn't shown again.
    private readonly shown = new Set<Turn>();
    private turn: Turn | undefined;
    private answerBlock: Extract<Block, { t: "text" }> | undefined;

    constructor(
        private readonly o: ReplayInput,
        private readonly turns: Turn[],
        private readonly backends: Map<string, boolean>,
        segs: Segment[],
        private readonly i: number,
        first: number,
    ) {
        this.seg = segs[i]!;
        this.si = first + i;
        this.archived = i < segs.length - 1;
        // A part of the current segment (range): its messages from `start` to `end`, and the notices of those turns.
        this.part = i === segs.length - 1 ? o.range : undefined;
        this.midway = (this.part?.start ?? 0) > 0;
        // Notices go to the turn they ended: the one before the message that came next.
        // (One at a message's index ends the turn before that message: the part before's.)
        this.notices = [...(this.seg.notices ?? [])].filter((n) => !this.part || ((!this.midway || n.index > this.part.start) && (this.part.end === undefined || n.index <= this.part.end))).sort((a, b) => a.index - b.index);
        // A prompt the next compaction kept is shown once, where it went on (after the summary).
        this.moved = segs[i + 1]?.kept ? this.seg.messages.length - 1 : -1;
        this.before = i > 0 && this.seg.kept ? segs[i - 1]!.messages.length - 1 : -1;
    }

    run() {
        this.addBoundaryTurns();
        const messages = this.seg.messages;
        for (let index = 0; index < messages.length; index++) {
            if (this.part && (index < this.part.start || (this.part.end !== undefined && index >= this.part.end))) continue;
            const m = messages[index]!;
            this.flushNoticesBefore(index);
            if (index === this.moved && m.role === "user") continue;
            if (m.role === "user") this.replayUser(m, index);
            else this.replayAssistant(m, index);
        }
        this.flushNoticesBefore(Infinity);
    }

    private isBackend(provider: string): boolean {
        let b = this.backends.get(provider);
        // A named instance removed since is still its CLI's (agentCli takes its CLI's id).
        if (b === undefined) this.backends.set(provider, (b = getProvider(provider)?.kind === "agent" || Boolean(agentCli(provider))));
        return b;
    }

    private startTurn(prompt: Turn["prompt"], at?: number, index?: number): Turn {
        if (this.turn && this.turn.status === "running") this.turn.status = "done";
        this.turn = { id: this.o.newId(), prompt, blocks: [], status: "done", startedAt: at, ...(this.archived ? { archived: this.archived } : {}), ...(index !== undefined ? { pos: { seg: this.si, index } } : {}) };
        this.turns.push(this.turn);
        return this.turn;
    }

    // A turn no prompt started (a reply carrying on after a compaction) still has its place.
    private ensureTurn(index: number): Turn {
        return this.turn ?? this.startTurn(undefined, undefined, index);
    }

    private addBoundaryTurns() {
        if (this.si > 0 && !(this.i === 0 && this.o.from?.marked) && !this.midway) {
            // Before any prompt of its segment: what a search finds there leads here.
            const t = this.startTurn(undefined, undefined, -1);
            t.blocks.push({ t: "compact", id: this.o.newId(), summary: shownCompactSummary(this.seg.summary), auto: false, ...(this.seg.idle ? { idle: true } : {}) });
            this.turn = undefined;
        }
        if (this.seg.imported && !this.midway) {
            const t = this.startTurn(undefined);
            t.imported = true;
            t.blocks.push({ t: "imported", id: this.o.newId(), source: getProvider(this.seg.imported.source)?.name ?? this.seg.imported.source, startedAt: this.seg.imported.startedAt, omitted: this.seg.imported.omitted });
            this.turn = undefined;
        }
    }

    private flushNoticesBefore(index: number) {
        while (this.notices.length && this.notices[0]!.index <= index) {
            const n = this.notices.shift()!;
            // An account switch is between turns: a turn of its own with no prompt, as the live session shows it
            // (Runtime.currentTurn), never the end of the turn before.
            if (n.account) {
                if (!this.turn || this.turn.prompt || this.turn.blocks.some((b) => b.t !== "notice")) this.startTurn(undefined, n.at || undefined);
                this.turn!.blocks.push(noticeBlock(n, this.o.newId()));
                continue;
            }
            // A notice can be the first block after compaction; it still needs a
            // position for search, even when flushed after the last message.
            const t = this.ensureTurn(n.index);
            t.blocks.push(noticeBlock(n, this.o.newId()));
            if (n.level === "error" && t.status === "done") t.status = "error";
        }
    }

    // Messages from other sessions that joined the turn here, as they were shown (a backend's turn has them
    // among its logged steps already).
    private addPeers(m: UserMessage, index: number) {
        const t = m.meta?.peers?.length ? this.ensureTurn(index) : undefined;
        if (t && !this.shown.has(t)) for (const p of m.meta!.peers!) t.blocks.push({ t: "peer", id: this.o.newId(), from: p.from, text: p.text });
    }

    private replayUser(m: UserMessage, index: number) {
        const kind = m.meta?.kind ?? "prompt";
        if (kind === "reminder") return this.addPeers(m, index);
        if (kind === "summary" || kind === "continuation") return;
        if (kind === "interrupt") return this.replayInterrupt(index);
        if (kind === "tool_results") return this.replayToolResults(m, index);
        this.replayPrompt(m, index, kind);
    }

    private replayInterrupt(index: number) {
        const t = this.ensureTurn(index);
        t.status = "aborted";
        for (const b of t.blocks)
            if (b.t === "tool" && b.status === "running") {
                b.status = "error";
                // Stopped before it ran: no edit happened, whatever its input said.
                if (!this.o.ui.tools.get(b.id)?.diff) delete b.diff;
            }
    }

    private replayToolResults(m: UserMessage, index: number) {
        for (const p of m.content) {
            if (p.type === "tool_result") applyResult(this.tools.get(p.toolCallId), p, this.o.ui);
            else if (p.type === "text" && p.text.startsWith(STEERING)) {
                const rec = this.o.ui.turn(this.si, index);
                // With what was attached to it (beside the results, not inside one).
                const t = this.startTurn({ text: p.text.slice(STEERING.length).trim(), ...attachedPrompt(m.content), steered: true }, rec?.at, index);
                t.snapshotId = m.meta?.checkpoint;
                if (rec?.end) t.endedAt = rec.end;
                if (rec?.status && rec.status !== "running") t.status = rec.status;
            }
        }
        // After the steps whose results these are.
        this.addPeers(m, index);
    }

    private replayPrompt(m: UserMessage, index: number, kind: string) {
        // Its record from where it was sent, if the log has none here (written before it was moved).
        const rec = this.o.ui.turn(this.si, index) ?? (index === 1 && this.before >= 0 ? this.o.ui.turn(this.si - 1, this.before) : undefined);
        const imported = Boolean(m.meta?.imported);
        // A wake (a watched PR, a monitor) isn't a prompt to rewind to.
        const t = this.startTurn({ text: promptText(m), ...attachedPrompt(m.content), ...(kind === "command" || m.meta?.cliCommand ? { command: true } : {}), ...(m.meta?.steered ? { steered: true } : {}), ...(kind === "wake" ? { wake: true, ...(m.meta?.from ? { from: m.meta.from } : {}), ...(m.meta?.background ? { background: true as const } : {}) } : this.archived || imported ? {} : { index }) }, rec?.at, index);
        t.snapshotId = m.meta?.checkpoint;
        if (imported) t.imported = true;
        if (rec?.end) t.endedAt = rec.end;
        if (rec?.status && rec.status !== "running") t.status = rec.status;
        const steps = this.o.ui.shown(this.si, index, m);
        if (steps) {
            t.blocks.push(...steps.map((b) => restoredBlock(b, this.o)));
            this.shown.add(t);
        }
    }

    private replayAssistant(m: AssistantMessage, index: number) {
        const t = this.ensureTurn(index);
        const backend = this.isBackend(m.provider ?? "");
        if (backend && this.shown.has(t)) return;
        const previous = this.seg.messages[index - 1];
        const continuing = previous?.role === "user" && previous.meta?.kind === "continuation";
        if (!continuing) this.answerBlock = undefined;
        const joinText = continuing || (m.stopReason === "max_tokens" && !toolCallsOf(m).length);
        for (const p of m.content) {
            if (p.type === "thinking") {
                if (p.text.trim()) {
                    t.blocks.push({ t: "thinking", id: this.o.newId(), text: p.text });
                    if (this.answerBlock && joinText) {
                        t.blocks.splice(t.blocks.indexOf(this.answerBlock), 1);
                        t.blocks.push(this.answerBlock);
                    }
                }
            } else if (p.type === "text") {
                const text = backend ? withoutActionsNote(p.text) : p.text;
                if (this.answerBlock && joinText) this.answerBlock.text += text;
                else if (text.trim() || (text && joinText)) {
                    this.answerBlock = { t: "text", id: this.o.newId(), text };
                    t.blocks.push(this.answerBlock);
                }
                // An imported turn has no steps to show: its note says what was used.
                else if (backend && t.imported) for (const used of actionsInNote(p.text)) t.blocks.push({ t: "notice", id: this.o.newId(), level: "info", text: `Used: ${used}` });
            } else if (p.type === "tool_call") {
                const b = toolBlockFromCall(p, this.o.meta(p));
                const rec = this.o.ui.tools.get(p.id);
                b.diff = rec?.diff ?? (b.category === "edit" ? diffFromInput(p) : undefined);
                this.tools.set(p.id, b);
                t.blocks.push(b);
            }
        }
    }
}

export function replay(o: ReplayInput): Turn[] {
    const turns: Turn[] = [];
    // Asked of every reply: once per provider, not a look at the providers file each time (a third of opening a long
    // session went there).
    const backends = new Map<string, boolean>();
    const last = o.segments[o.segments.length - 1];
    const segs: Segment[] = [...o.segments.slice(0, -1), { summary: last?.summary, idle: last?.idle, kept: last?.kept, imported: last?.imported, messages: o.current, notices: o.currentNotices ?? last?.notices }];
    const first = o.from?.segment ?? 0;
    for (let i = 0; i < segs.length; i++) new SegmentReplayer(o, turns, backends, segs, i, first).run();
    // A tool call never answered (only the very end of a live session).
    return turns;
}

/** A step from the log, in this run: its own ids for text, the diff from the call's record, nothing left running. */
function restoredBlock(b: Block, o: ReplayInput): Block {
    if (b.t !== "tool") return { ...b, id: o.newId() } as Block;
    const diff = o.ui.tools.get(b.id)?.diff;
    return { ...ended(b), ...(diff ? { diff } : {}), ...(b.sub ? { sub: { ...b.sub, tools: b.sub.tools.map(ended) } } : {}) };
}

/** A call that was still open when the log last saw it: nothing runs after a reopen. */
function ended<B extends Block>(b: B): B {
    return b.t === "tool" && (b.status === "running" || b.status === "streaming" || b.status === "queued" || b.status === "awaiting") ? { ...b, status: "error" } : b;
}

function applyResult(b: ToolBlock | undefined, p: ToolResultPart, ui: UiLog) {
    if (!b) return;
    const rec = ui.tools.get(p.toolCallId);
    Object.assign(b, resultPatch(p.content, p.isError, b.agent));
    // A diff built from the call's input is of an edit that never happened when the call failed.
    // A declined one keeps it: that's what the user was shown and said no to.
    if (b.status === "error" && !rec?.diff) delete b.diff;
    if (rec?.summary) b.summary = rec.summary;
    else if (b.status === "ok") b.summary = derivedSummary(b, p.content);
    if (rec?.durationMs !== undefined) b.durationMs = rec.durationMs;
    if (rec?.approval) b.approval = rec.approval;
    if (rec?.sandboxed !== undefined) b.sandboxed = rec.sandboxed;
    if (p.images?.length || rec?.images) b.images = p.images?.length ?? rec?.images;
    const keys = rec?.imageKeys ?? p.images?.flatMap((i) => imageKey(i) ?? []);
    if (keys?.length) b.imageKeys = keys;
    if (rec?.job) b.job = rec.job;
    if (rec?.diagnostics) b.diagnostics = rec.diagnostics;
    if (rec?.answers) b.answers = rec.answers;
}

/** A one-line summary for a result the GUI didn't see happen (sessions from the terminal). */
function derivedSummary(b: ToolBlock, content: string): string | undefined {
    const lines = content.split("\n").length;
    switch (b.name) {
        case "Read":
            return `Read ${content.match(/^\s*\d+\t/gm)?.length ?? lines} lines`;
        case "Grep":
        case "Glob":
            return /^No (files|matches)/.test(content) ? "No matches" : `${lines} result${lines === 1 ? "" : "s"}`;
        case "Edit":
        case "MultiEdit":
        case "Write":
            return b.diff ? `+${b.diff.added} −${b.diff.removed}` : undefined;
        default:
            return undefined;
    }
}

export function lastBlock(t: Turn): Block | undefined {
    return t.blocks[t.blocks.length - 1];
}
