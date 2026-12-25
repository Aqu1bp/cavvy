// What the session lists need of each file (title, first prompt, last message), read once and kept while the file doesn't change.

import { writeFileSync, renameSync, readSync, readFileSync, openSync, fstatSync, closeSync } from "fs";
import { randomBytes } from "crypto";
import { join } from "path";
import { textOf, type Message } from "../providers/types";
import { savedLine } from "./session-lines";
import { paths, ensureDir } from "../config/paths";
import { ownCopy } from "../util/strings";

export const CHUNK_BYTES = 256 * 1024;

export const MAX_LINE_BYTES = 64 * 1024 * 1024;

/** Enough of a line to see its record type, and a message's role and that its content follows. */
export const PREFIX_BYTES = 48;

export const MSG_PREFIX = '{"t":"msg"';

/** A message's role, from its line's start ("u" or "a"). */
const ROLE_AT = '{"t":"msg","m":{"role":"'.length;
/** How a message is written: one that starts so is one (savedMessage), and is counted without being parsed. */
const MSG_WHOLE = /^\{"t":"msg","m":\{"role":"(user|assistant)","content":\[/;

/** How much of a message line's end is kept: enough for the markers a stop writes (INTERRUPT_ENDS). */
const LINE_END_BYTES = 128;

/** How a message a stop writes ends its line: the marker alone, or after the tools' results. */
const INTERRUPT_ENDS = [/"text":"\[Request interrupted by user\]"\}\],"meta":\{"kind":"interrupt"\}\}\}$/, /"text":"\[Request interrupted by user for tool use\]"\}\],"meta":\{"kind":"tool_results"\}\}\}$/];

export const TOOL_CALL = Buffer.from('"type":"tool_call"');

/** A note Cavvy adds as a turn ends, after the reply (stopped background tasks, messages to send again): its line's end. */
const ENDED_NOTE_END = /,"ended":true\}\}\}$/;

/** How a message leaves its turn (SessionHead.last); `before`, the one before's. */
function lastOf(m: Message, before?: SessionHead["last"]): SessionHead["last"] {
    // Written after the reply, as the turn ends: the turn is as the reply left it. (A reminder that continues the
    // turn, a hook's "keep going" or a wake, leaves it open.) So is a CLI's own turn this session's model couldn't take over.
    if (m.role === "user" && m.meta?.ended) return before;
    if (m.role === "assistant") return m.content.some((p) => p.type === "tool_call") ? "open" : "done";
    if (m.meta?.kind === "interrupt" || m.content.some((p) => p.type === "text" && p.text.startsWith("[Request interrupted by user"))) return "stopped";
    return "open";
}

export interface SessionHead {
    cwd?: string;
    from?: string;
    title?: string;
    /** The model it last used ("provider:id"). */
    model?: string;
    first?: string;
    /** The index of the message `first` came from; -1 once a compaction keeps it as the title. */
    firstAt?: number;
    /** Messages after rewinds and compactions, as load() would have them. */
    count: number;
    /** When it last worked (worked lines). */
    workedAt?: number;
    /**
     * How its last message leaves its last turn: "done" (a reply), "stopped" (the marker a stop writes), "open" (a
     * prompt or tool calls with nothing after: the turn was cut off, unless it's working now). Unknown after a rewind.
     */
    last?: "done" | "stopped" | "open";
    /** `last` was looked for (heads kept before it was, cache/session-heads.json, have it found from the file's end). */
    lastRead?: true;
}

/**
 * The session's cwd, title, first prompt and message count, without loading
 * it (sessions can be large). Every line is scanned, so later renames,
 * rewinds and compactions count, but only those records, the meta line and
 * messages up to the first prompt are parsed; other messages are only counted.
 */
/**
 * Which lines count as messages (savedLine), as a number: up it when that changes. A head read by other rules stands
 * while its file is as it was, and is read anew when it grows rather than taken on: not every file at once, after an update.
 */
const RULES = 2;

/** What sessionHead found, by file: kept while the file is the same one, and taken on from where it left off when it's grown. */
export const heads = new Map<string, { ino: number; size: number; mtimeMs: number; scanned: number; rules?: number; tail: Buffer; head: SessionHead }>();

export const TAIL_BYTES = 64;

/**
 * A first prompt as a head keeps it: a title comes from its start, so a long one is kept as that much, here and on
 * disk (a reminder block first, which a title leaves out, taken out before it's cut). A thousand pasted logs aren't
 * each kept whole for as long as the server runs.
 */
const FIRST_CHARS = 2000;

function shortFirst(t: string | undefined): string | undefined {
    if (!t || t.length <= FIRST_CHARS) return t;
    // Nothing but a reminder: its start, as before, not nothing (a head with no first prompt looks on for one).
    // A copy: a slice would keep the whole prompt.
    return ownCopy(t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trimStart().slice(0, FIRST_CHARS) || t.slice(0, FIRST_CHARS));
}

/**
 * The same, on disk (cache/session-heads.json): a list of a thousand sessions after a restart reads one file and stats
 * each session's, rather than reading every one. Read once; written when it changed, after a list (saveSessionHeads).
 */
const headsFile = () => join(paths.home(), "cache", "session-heads.json");

let headsLoaded = false;

let headsDirty = false;

function loadHeads() {
    if (headsLoaded) return;
    headsLoaded = true;
    try {
        const saved = JSON.parse(readFileSync(headsFile(), "utf-8")) as { version?: number; heads?: Record<string, { ino: number; size: number; mtimeMs: number; scanned: number; rules?: number; tail: string; head: SessionHead }> };
        if (saved.version !== 1 || !saved.heads) return;
        for (const [file, h] of Object.entries(saved.heads)) {
            if (heads.size >= 4096) break;
            if (typeof h?.size !== "number" || typeof h.scanned !== "number" || typeof h.head?.count !== "number" || ["title", "model", "first", "cwd", "from"].some((k) => !["string", "undefined"].includes(typeof h.head[k as keyof SessionHead]))) continue;
            if (!heads.has(file)) heads.set(file, { ...h, tail: Buffer.from(String(h.tail), "base64") });
        }
    } catch {
        // None yet, or unreadable: each session's file is read, as without it.
    }
}

/** sessionHead's findings, written if they changed (a cache: not synced, and lost harmlessly). */
export function saveSessionHeads() {
    if (!headsDirty) return;
    headsDirty = false;
    try {
        const out: Record<string, unknown> = {};
        for (const [file, h] of heads) out[file] = { ...h, tail: h.tail.toString("base64"), head: { ...h.head, first: shortFirst(h.head.first) } };
        const file = headsFile();
        ensureDir(join(paths.home(), "cache"));
        const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
        writeFileSync(tmp, JSON.stringify({ version: 1, heads: out }), { mode: 0o600 });
        renameSync(tmp, file);
    } catch {
        // Next time.
    }
}

export function sessionHead(file: string): SessionHead {
    loadHeads();
    const fd = openSync(file, "r");
    try {
        const st = fstatSync(fd);
        const had = heads.get(file);
        if (had && had.ino === st.ino && had.size === st.size && had.mtimeMs === st.mtimeMs) {
            if (!had.head.lastRead) {
                had.head = { ...had.head, last: lastFromEnd(fd, had.scanned), lastRead: true };
                headsDirty = true;
            }
            return { ...had.head };
        }
        // Sessions are appended to: one that's only grown since is read from the end of its last whole line. One
        // replaced, cut or rewritten (the bytes before that point aren't the same) is read again from the start.
        let from = 0;
        let head: SessionHead = { count: 0 };
        if (had && had.rules === RULES && had.ino === st.ino && st.size >= had.scanned) {
            const tail = Buffer.alloc(had.tail.length);
            if (readSync(fd, tail, 0, tail.length, had.scanned - tail.length) === tail.length && tail.equals(had.tail)) {
                from = had.scanned;
                head = { ...had.head };
            }
        }
        const scanned = scanHead(fd, from, head);
        // Taken on from a head kept before `last` was, with no message since: found from the file's end.
        if (!head.lastRead) {
            if (from > 0 && head.last === undefined) head.last = lastFromEnd(fd, scanned);
            head.lastRead = true;
        }
        const tail = Buffer.alloc(Math.min(TAIL_BYTES, scanned));
        readSync(fd, tail, 0, tail.length, scanned - tail.length);
        if (heads.size >= 4096 && !heads.has(file)) heads.delete(heads.keys().next().value!);
        heads.set(file, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, scanned, rules: RULES, tail, head: { ...head } });
        headsDirty = true;
        return head;
    } finally {
        closeSync(fd);
    }
}

/** sessionHead's scan from `from` (the start of a line) into `head`: where its last whole line ends. */
function scanHead(fd: number, from: number, head: SessionHead): number {
    let scanned = from;
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let parts: Buffer[] = [];
    let len = 0;
    // The line's last bytes: a whole message record ends with "}}", and a stop's marker is seen there (SessionHead.last).
    let end = "";
    // Whether the current line is parsed; undefined until its record type is visible.
    let wanted: boolean | undefined;
    // A message line not parsed: its role, and (a reply's) whether it calls tools, looked for as it streams past.
    let role = "";
    let calls = false;
    // Where the last message is, when it's a reply that seems to call tools: read at the end, as only its parts say.
    let calling: { at: number; end: number } | undefined;
    let carry = Buffer.alloc(0);
    const look = (b: Buffer) => {
        if (calls || role !== "a") return;
        const at = carry.length ? Buffer.concat([carry, b]) : b;
        calls = at.includes(TOOL_CALL);
        carry = Buffer.from(at.subarray(Math.max(0, at.length - TOOL_CALL.length + 1)));
    };
    const decide = () => {
        const whole = Buffer.concat(parts);
        const prefix = whole.subarray(0, PREFIX_BYTES).toString("latin1");
        wanted = prefix.startsWith(MSG_PREFIX) ? !head.first || !MSG_WHOLE.test(prefix) : !/^\{"t":"(usage|backend|notice|import|subagent|plan|planLink|suggestion)"/.test(prefix);
        if (!wanted && prefix.startsWith(MSG_PREFIX)) {
            role = prefix[ROLE_AT] ?? "";
            look(whole);
        }
        if (!wanted) parts = [Buffer.from(prefix, "latin1")];
    };
    for (let pos = from, n: number; (n = readSync(fd, chunk, 0, chunk.length, pos)) > 0; pos += n) {
        const c = chunk.subarray(0, n);
        for (let start = 0; start < n; ) {
            const nl = c.indexOf(10, start);
            const piece = c.subarray(start, nl < 0 ? n : nl);
            end = (end + piece.subarray(Math.max(0, piece.length - LINE_END_BYTES)).toString("latin1")).slice(-LINE_END_BYTES);
            if (wanted === false) look(piece);
            if (wanted !== false) {
                parts.push(Buffer.from(piece)); // chunk is reused
                len += piece.length;
            }
            if (wanted === undefined && len >= PREFIX_BYTES) decide();
            // Too big to parse: still counted if it's a message.
            if (wanted && len > MAX_LINE_BYTES) {
                parts = [Buffer.concat(parts).subarray(0, PREFIX_BYTES)];
                wanted = false;
            }
            if (nl < 0) break;
            if (wanted === undefined) decide();
            if (wanted) {
                if (readHeadLine(Buffer.concat(parts).toString("utf-8"), head)) calling = undefined;
            }
            // A torn line, which load() skipped (and ended), isn't counted.
            else if ((end = end.trimEnd()).endsWith("}}") && Buffer.concat(parts).toString("latin1").startsWith(MSG_PREFIX)) {
                head.count++;
                // (A note that leaves the turn as the reply did leaves the reply to be read, too.)
                if (role === "a" || !ENDED_NOTE_END.test(end)) {
                    calling = calls ? { at: scanned, end: pos + nl } : undefined;
                    head.last = role === "a" ? (calls ? "open" : "done") : INTERRUPT_ENDS.some((r) => r.test(end)) ? "stopped" : "open";
                }
            }
            parts = [];
            len = 0;
            end = "";
            wanted = undefined;
            role = "";
            calls = false;
            carry = Buffer.alloc(0);
            start = nl + 1;
            scanned = pos + start;
        }
    }
    // What's after the last newline: a line all there but for its newline is one, as load() reads it. A torn one is
    // ignored, as load() does, and read again once it's whole.
    // (`len` is only as much of it as was looked at: how long it is, the file says.)
    const left = len ? fstatSync(fd).size - scanned : 0;
    if (left > 0 && left <= MAX_LINE_BYTES) {
        const rest = Buffer.alloc(left);
        const n = readSync(fd, rest, 0, rest.length, scanned);
        const raw = rest.toString("utf-8", 0, n);
        // (Written on since it was read just now: the next look has it.)
        if (!raw.includes("\n") && savedLine(raw)) {
            if (readHeadLine(raw, head)) calling = undefined;
            scanned += n;
        }
    }
    // Not when something since took it away (a rewind), or another message came after it.
    if (calling && calling.end - calling.at <= MAX_LINE_BYTES && head.last === "open") {
        const line = Buffer.alloc(calling.end - calling.at);
        readSync(fd, line, 0, line.length, calling.at);
        const l = savedLine(line.toString("utf-8"));
        if (l?.t === "msg") head.last = lastOf(l.m);
    }
    return scanned;
}

/** How far back from a file's end its last message is looked for when a kept head doesn't say (SessionHead.lastRead). */
const LAST_FROM_END_BYTES = 256 * 1024;

/** SessionHead.last, from the whole lines in the file's last LAST_FROM_END_BYTES before `end`: undefined if none says. */
function lastFromEnd(fd: number, end: number): SessionHead["last"] {
    const from = Math.max(0, end - LAST_FROM_END_BYTES);
    const buf = Buffer.alloc(end - from);
    const n = readSync(fd, buf, 0, buf.length, from);
    const lines = buf.subarray(0, n).toString("utf-8").split("\n");
    // The first piece may be the end of a line that started before.
    if (from > 0) lines.shift();
    let last: SessionHead["last"];
    for (const raw of lines) {
        if (raw.startsWith(MSG_PREFIX)) {
            const l = savedLine(raw);
            if (l?.t === "msg") last = lastOf(l.m, last);
        } else if (/^\{"t":"(rewind|withdraw|compact)"/.test(raw)) last = undefined;
    }
    return last;
}

/** One line into `head`. Whether it's a message that says how its turn stands: the one before no longer does. */
function readHeadLine(raw: string, head: SessionHead): boolean {
    const l = savedLine(raw);
    if (!l) return false;
    if (l.t === "meta") {
        head.cwd = l.cwd;
        if (typeof l.from === "string") head.from = l.from;
    }
    else if (l.t === "title") head.title = l.title;
    else if (l.t === "model") head.model = l.model;
    else if (l.t === "worked" && typeof l.at === "number" && Number.isFinite(l.at)) head.workedAt = Math.max(head.workedAt ?? -Infinity, l.at);
    else if (l.t === "msg") {
        if (!head.first && l.m.role === "user" && (l.m.meta?.kind ?? "prompt") === "prompt") {
            head.first = shortFirst(l.m.meta?.display ?? textOf(l.m));
            head.firstAt = head.count;
        }
        head.count++;
        head.last = lastOf(l.m, head.last);
        return !(l.m.role === "user" && l.m.meta?.ended);
    } else if (l.t === "rewind") {
        // Its last message is now an earlier one, not seen here.
        if (l.count < head.count) head.last = undefined;
        head.count = Math.min(head.count, l.count);
        if (head.firstAt !== undefined && head.firstAt >= l.count) head.first = head.firstAt = undefined;
    } else if (l.t === "withdraw" && l.index < head.count) {
        if (l.index === head.count - 1) head.last = undefined;
        head.count--;
        if (head.firstAt === l.index) head.first = head.firstAt = undefined;
        else if (head.firstAt !== undefined && head.firstAt > l.index) head.firstAt--;
    } else if (l.t === "compact") {
        head.count = 0;
        head.last = undefined;
        // The conversation's opening prompt still names it after a compaction.
        if (head.first !== undefined) head.firstAt = -1;
    }
    return false;
}
