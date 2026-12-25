import { open, opendir, realpath, stat } from "fs/promises";
import { createHash } from "crypto";
import { join, resolve } from "path";
import { paths } from "../config/paths";
import { listAccounts } from "../providers/accounts";
import type { Usage } from "../providers/types";
import { UsageJson } from "./usage-json";
import { loadUsageCache, removeUsageCache, saveUsageCache, type CachedEntry, type CachedFileMeta, type CachedRan, type CachedState } from "./usage-cache";

/** Per scan (maxMs, maxBytes: a paused scan resumes on the next); `totalMs`: how long a summary keeps scanning. */
export const usageBounds = { maxFiles: 5000, maxBytes: 512 * 1024 * 1024, maxMs: 4000, totalMs: 120_000 };
export type Source = "claude-code" | "codex" | "api";
export interface UsageRecord {
    at: number; approx: boolean; model: string; usage: Usage; cost: number; unknown: boolean;
    session: string; dedupe?: string; serviceTier?: string;
}
type File = CachedFileMeta;
type State = CachedState;
type Ran = CachedRan;
type Cached = CachedEntry;

const READ_CHUNK = 256 * 1024;
/** Lines up to this size that pass the byte prefilter parse via native JSON.parse; larger lines stream via UsageJson. */
const FAST_LINE_MAX = 256 * 1024;
const READ_CONCURRENCY = 8;
const STAT_BATCH_MAX = 32;
const CLAUDE_SKIP_DIRS = new Set(["tool-results", "memory"]);

const B_USAGE = Buffer.from('"usage"');
const B_ASSISTANT = Buffer.from('"assistant"');
const B_TOKEN_COUNT = Buffer.from('"token_count"');
const B_TURN_CONTEXT = Buffer.from('"turn_context"');
const B_SESSION_META = Buffer.from('"session_meta"');
const B_THREAD_SETTINGS = Buffer.from('"thread_settings_applied"');
const B_KEY_T = Buffer.from('"t"');

const cache = new Map<string, Cached>();
let cacheKey: string | undefined;
let diskPath: string | undefined;
let cacheGen = 0;
let cacheDirty = false;
let lastUnread = new Set<string>();
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const n = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
const str = (v: unknown) => typeof v === "string" ? v.slice(0, 300) : "";
function timestamp(v: unknown): number { return typeof v === "number" ? n(v) : typeof v === "string" ? n(Date.parse(v)) : 0; }

/**
 * Fast prefix check for Cavvy session JSONL lines (`{"t":"<tag>",...}`).
 * Returns 1 if the tag is one usage/attribution reads, -1 if it's another unescaped tag (e.g. "msg"),
 * or 0 if the line doesn't start with `{"t":"` (fall back to substring/parser check).
 */
function apiPrefixKeep(buf: Buffer): 1 | -1 | 0 {
    if (buf.length < 7) return 0;
    // {"t":"
    if (buf[0] !== 123 || buf[1] !== 34 || buf[2] !== 116 || buf[3] !== 34 || buf[4] !== 58 || buf[5] !== 34) return 0;
    const limit = Math.min(buf.length, 32);
    for (let j = 6; j < limit; j++) {
        const c = buf[j]!;
        if (c === 92) return 0;
        if (c === 34) {
            const len = j - 6;
            if (len === 4 && buf[6] === 109 && buf[7] === 101 && buf[8] === 116 && buf[9] === 97) return 1; // meta
            if (len === 5 && buf[6] === 117 && buf[7] === 115 && buf[8] === 97 && buf[9] === 103 && buf[10] === 101) return 1; // usage
            if (len === 6 && buf[6] === 112 && buf[7] === 97 && buf[8] === 114 && buf[9] === 107 && buf[10] === 101 && buf[11] === 100) return 1; // parked
            if (len === 7 && buf[6] === 97 && buf[7] === 99 && buf[8] === 99 && buf[9] === 111 && buf[10] === 117 && buf[11] === 110 && buf[12] === 116) return 1; // account
            if (len === 7 && buf[6] === 98 && buf[7] === 97 && buf[8] === 99 && buf[9] === 107 && buf[10] === 101 && buf[11] === 110 && buf[12] === 100) return 1; // backend
            if (len === 8 && buf[6] === 115 && buf[7] === 117 && buf[8] === 98 && buf[9] === 97 && buf[10] === 103 && buf[11] === 101 && buf[12] === 110 && buf[13] === 116) return 1; // subagent
            return -1;
        }
    }
    return buf.length < 32 ? 0 : -1;
}

function mightMatter(source: Source, line: Buffer): boolean {
    if (!line.length) return false;
    if (source === "api") {
        const p = apiPrefixKeep(line);
        return p !== 0 ? p === 1 : line.includes(B_KEY_T);
    }
    if (source === "claude-code") return line.includes(B_USAGE) && line.includes(B_ASSISTANT);
    return line.includes(B_TOKEN_COUNT) || line.includes(B_TURN_CONTEXT) || line.includes(B_SESSION_META) || line.includes(B_THREAD_SETTINGS);
}

function ran(l: any, at: number, s: State) {
    if (l.t === "meta") { (s.ran ??= { created: 0, accounts: {}, threads: {}, runs: {}, forked: {} }).created = n(l.createdAt); return; }
    const provider = l.t === "usage" ? str(l.model).split(":")[0]! : str(l.provider);
    if (provider !== "claude-code" && provider !== "codex") return;
    const r = s.ran ??= { created: 0, accounts: {}, threads: {}, runs: {}, forked: {} };
    if (l.t === "account" && str(l.id)) r.accounts[provider] = str(l.id);
    else if ((l.t === "backend" || l.t === "parked" || l.t === "subagent") && str(l.id)) {
        if (l.fork !== true) r.threads[`${provider} ${str(l.id)}`] = true;
        else if (l.t === "backend") r.forked[provider] = str(l.id);
    } else if (l.t === "usage" && at) {
        const account = r.accounts[provider] ?? "default", runs = r.runs[provider] ??= [], last = runs.at(-1);
        if (last?.[1] === account) last[0] = Math.max(last[0], at);
        else runs.push([at, account]);
    }
}
// A transcript line is written before Cavvy records the reply it carries; allow for the two clocks' reads.
const RAN_SLACK_MS = 5000;
/** A Cavvy session's Ran, and whether its file was read to its end (only then is its account now known). */
type Owner = { ran: Ran; whole: boolean };
/**
 * The account a Cavvy session ran `thread` under at `at`: the one of the first run that ends then or later (an
 * account switch comes between turns, so the turn that run ends is the one `at` is in). Failing that, the last run's
 * if `at` is within the slack of its end. Later still (a turn still going), the account the session is on now, if its
 * file was read to its end. `copy`: from before the session was made, so history a native fork copied (Claude Code's
 * --fork-session keeps the original timestamps): it's the account of the thread forked, if that's known.
 * Undefined when no Cavvy session ran the thread.
 */
function ranUnder(owners: Map<string, Owner[]>, f: File, thread: string | undefined, at: number, depth = 0): { account?: string; copy: boolean } | undefined {
    let best: [number, string] | undefined, copied: { account?: string } | undefined;
    for (const { ran: r, whole } of thread && depth < 8 ? owners.get(`${f.source} ${thread}`) ?? [] : []) {
        if (at < r.created) {
            const from = r.forked[f.source];
            copied ??= { account: from && from !== thread ? ranUnder(owners, f, from, at, depth + 1)?.account : undefined };
            continue;
        }
        const runs = r.runs[f.source] ?? [], last = runs.at(-1);
        const run = runs.find(([end]) => end >= at) ?? (last && last[0] + RAN_SLACK_MS >= at ? last : whole ? [Infinity, r.accounts[f.source] ?? "default"] as [number, string] : undefined);
        if (run && (!best || run[0] < best[0])) best = run;
    }
    return best ? { account: best[1], copy: false } : copied ? { ...copied, copy: true } : undefined;
}
function parse(l: any, f: File, s: State, records: UsageRecord[]): UsageRecord | undefined {
    if (!l || typeof l !== "object") return;
    let at = timestamp(l.at ?? l.timestamp), model = "", usage: Usage, dedupe: string | undefined;
    let cost = 0, unknown = false;
    if (f.source === "api") {
        ran(l, at, s);
        if (l.t !== "usage" || !l.usage || typeof l.model !== "string") return;
        // CLI transcripts are authoritative, including for Cavvy-run sessions.
        if (/^(claude-code|codex):/.test(l.model)) return;
        model = str(l.model);
        const u = l.usage;
        usage = { inputTokens: n(u.inputTokens), outputTokens: n(u.outputTokens), cacheReadTokens: n(u.cacheReadTokens), cacheWriteTokens: n(u.cacheWriteTokens), cacheWrite1hTokens: n(u.cacheWrite1hTokens), webSearchRequests: n(u.webSearchRequests) };
        if (typeof u.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0) usage.cost = u.cost;
        if (u.fastMode === true) usage.fastMode = true;
        if (typeof u.resolvedModel === "string" && u.resolvedModel.startsWith(model.split(":")[0] + ":")) model = str(u.resolvedModel);
        cost = n(l.cost); unknown = l.unknown === true;
    } else if (f.source === "claude-code") {
        if (l.type !== "assistant" || !l.message?.usage || !str(l.message.model)) return;
        // Claude Code's own notes (an API error, a limit reached, "No response requested."): no model, no tokens.
        if (l.message.model === "<synthetic>") return;
        const u = l.message.usage;
        model = `claude-code:${str(l.message.model)}`;
        s.session = str(l.sessionId) || s.session;
        if (str(l.message.id) || str(l.requestId)) dedupe = JSON.stringify([str(l.message.id), str(l.requestId)]);
        const writes = n(u.cache_creation_input_tokens) || n(u.cache_creation?.ephemeral_5m_input_tokens) + n(u.cache_creation?.ephemeral_1h_input_tokens);
        usage = { inputTokens: n(u.input_tokens), outputTokens: n(u.output_tokens), cacheReadTokens: n(u.cache_read_input_tokens), cacheWriteTokens: writes, cacheWrite1hTokens: Math.min(writes, n(u.cache_creation?.ephemeral_1h_input_tokens)), fastMode: u.speed === "fast", billing: "plan" };
    } else {
        const p = l.payload ?? l;
        if (l.type === "session_meta") {
            // A fork may copy ancestor metadata after its own first header.
            if (!s.sawMeta) {
                s.sawMeta = true; s.session = str(p.id ?? p.session_id);
                s.parent = str(p.forked_from_id) || str(p.source?.subagent?.thread_spawn?.parent_thread_id) || undefined;
                if (at && (str(p.forked_from_id) || str(p.source?.subagent?.thread_spawn?.parent_thread_id))) s.forkAnchor = at;
            }
            return;
        }
        if (l.type === "turn_context" || p.type === "token_count") {
            s.model = str(p.model) || s.model;
            if (s.model && s.unmodeled) {
                for (const i of s.unmodeled) records[i]!.model = `codex:${s.model}`;
                s.unmodeled = undefined;
            }
        }
        if (l.type === "turn_context") return;
        if (p.type === "thread_settings_applied") { s.serviceTier = str(p.thread_settings?.service_tier); return; }
        if (p.type !== "token_count" || !p.info) return;
        const info = p.info;
        const counts = (v: any) => [n(v.input_tokens), n(v.cached_input_tokens ?? v.cache_read_input_tokens), n(v.cache_write_input_tokens), n(v.output_tokens)];
        let delta: number[];
        if (info.total_token_usage && typeof info.total_token_usage === "object") {
            const total = counts(info.total_token_usage);
            const reset = s.total && total.some((v, i) => v < s.total![i]!);
            delta = reset ? (info.last_token_usage ? counts(info.last_token_usage) : total) : total.map((v, i) => v - (s.total?.[i] ?? 0));
            s.total = total;
            dedupe = JSON.stringify([at, total]);
        } else if (info.last_token_usage && typeof info.last_token_usage === "object") {
            delta = counts(info.last_token_usage);
            // Without a cumulative counter, only an identical event at the same
            // timestamp is provably a repeat. Equal-sized distinct turns count.
            dedupe = JSON.stringify([at, delta]);
            if (s.signature === dedupe) return;
            // Keep a baseline when older last-only events are interleaved with
            // cumulative events, otherwise the next total bills them again.
            s.total = delta.map((v, i) => v + (s.total?.[i] ?? 0));
        } else return;
        s.signature = dedupe;
        // Fork/subagent history is copied in an initial burst, re-stamped to
        // the fork instant. Advance cumulative state, but do not bill it again.
        // A separated event starts the child's own work (same 1s gap as ccusage).
        if (s.forkAnchor !== undefined) {
            if (at - s.forkAnchor < 1000) { s.forkAnchor = Math.max(at, s.forkAnchor); return; }
            s.forkAnchor = undefined;
        }
        if (!delta.some(v => v > 0)) return;
        const [input = 0, read = 0, write = 0, output = 0] = delta;
        usage = { inputTokens: Math.max(0, input - read - write), cacheReadTokens: read, cacheWriteTokens: write, outputTokens: output, fastMode: ["fast", "priority"].includes(s.serviceTier ?? ""), billing: "plan" };
        model = `codex:${s.model || "unknown"}`;
        unknown = s.serviceTier === "ultrafast";
    }
    const record = { at: at || f.mtimeMs, approx: !at, model, usage, cost, unknown, session: s.session || f.file, dedupe,
        ...(f.source === "codex" ? { serviceTier: s.serviceTier } : {}) };
    return record;
}

type Root = { root: string; source: Source; account: string };
type DiscoveryItem = File | File[] | string | undefined;
type DiscoveryBudget = { deadline: number; found: number };
let discovery: { key: string; since: number; budget: DiscoveryBudget; walker: AsyncGenerator<DiscoveryItem>; files: Map<string, File>; missing: Set<string>; done: boolean } | undefined;
async function* discover(roots: Root[], budget: DiscoveryBudget): AsyncGenerator<DiscoveryItem> {
    // A folder is walked once, for the first account it's found for; the others sharing it are recorded with its files.
    const seenRoots = new Map<string, { source: Source; accounts: string[] }>();
    const seenFiles = new Set<string>();
    let batchSize = 1;
    async function* walk(dir: string, source: Source, account: string, accounts: string[], depth = 0): AsyncGenerator<DiscoveryItem> {
        if (depth > 32) { yield "Some transcript folders exceeded the scan depth limit."; return; }
        try {
            const entries = await opendir(dir);
            let pending: string[] = [];
            let stepStart = Date.now();
            let skipped = 0;
            const flush = async (): Promise<{ files: File[]; err?: string }> => {
                const list = pending;
                pending = [];
                const t0 = Date.now();
                const res = await Promise.all(list.map(async (file) => {
                    try {
                        const st = await stat(file);
                        return { file: { file, source, account, ...(accounts.length > 1 ? { accounts } : {}), size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev } as File };
                    } catch (e: any) {
                        return { err: e.code !== "ENOENT" ? "Some transcript files or folders could not be read." : undefined };
                    }
                }));
                const now = Date.now();
                const dt = Math.max(now - t0, now - stepStart);
                if (dt <= 2 && list.length >= batchSize && now <= budget.deadline && batchSize < STAT_BATCH_MAX) batchSize = Math.min(STAT_BATCH_MAX, batchSize * 4);
                else if (dt >= 5 || now > budget.deadline) batchSize = 1;
                stepStart = now;
                const files: File[] = [];
                let err: string | undefined;
                for (const r of res) {
                    if ("file" in r && r.file) files.push(r.file);
                    else if ("err" in r && r.err) err ??= r.err;
                }
                return { files, err };
            };
            for await (const e of entries) {
                const file = join(dir, e.name);
                if (e.isDirectory()) {
                    // Cavvy session transcripts only live at projects/<slug>/<id>.jsonl (and projects/<id>.jsonl in tests),
                    // never inside per-project subdirectories (browser/, file-history/, ui/, turns/, state/, tool-images/, queue/).
                    if (source === "api" && depth >= 1) continue;
                    // Claude Code stores tool outputs and project memory in subdirectories without session transcripts.
                    if (source === "claude-code" && CLAUDE_SKIP_DIRS.has(e.name)) continue;
                    if (pending.length) {
                        const { files, err } = await flush();
                        if (err) yield err;
                        if (files.length) yield files;
                    }
                    yield undefined;
                    stepStart = Date.now();
                    yield* walk(file, source, account, accounts, depth + 1);
                    stepStart = Date.now();
                } else if (e.isFile() && e.name.endsWith(".jsonl") && (source !== "codex" || e.name.startsWith("rollout-"))) {
                    if (seenFiles.has(file)) { if (Date.now() > budget.deadline) yield undefined; continue; }
                    seenFiles.add(file);
                    pending.push(file);
                    const cap = Math.min(batchSize, Math.max(1, usageBounds.maxFiles - budget.found + 1));
                    if (pending.length >= cap || Date.now() > budget.deadline) {
                        const { files, err } = await flush();
                        if (err) yield err;
                        if (files.length) yield files;
                    }
                } else if (++skipped % 64 === 0 || Date.now() > budget.deadline) {
                    if (pending.length) {
                        const { files, err } = await flush();
                        if (err) yield err;
                        if (files.length) yield files;
                    }
                    yield undefined;
                    stepStart = Date.now();
                }
            }
            if (pending.length) {
                const { files, err } = await flush();
                if (err) yield err;
                if (files.length) yield files;
            }
        } catch (e: any) { if (e.code !== "ENOENT") yield "Some transcript files or folders could not be read."; }
    }
    const walkers: AsyncGenerator<DiscoveryItem>[] = [];
    try {
        for (const r of roots) {
            try {
                const root = await realpath(resolve(r.root));
                const seen = seenRoots.get(root);
                if (!seen) { const accounts = [r.account]; seenRoots.set(root, { source: r.source, accounts }); walkers.push(walk(root, r.source, r.account, accounts)); }
                else if (seen.source === r.source && !seen.accounts.includes(r.account)) seen.accounts.push(r.account);
            } catch (e: any) { if (e.code !== "ENOENT") yield "Some transcript folders could not be read."; }
            yield undefined;
        }
        // Interleave roots so each CLI gets a turn. Every root is resolved by now, so
        // each walker's accounts are complete before it yields a file.
        while (walkers.length) {
            for (let i = 0; i < walkers.length;) {
                const next = await walkers[i]!.next();
                if (next.done) { walkers.splice(i, 1); continue; }
                i++;
                yield next.value;
            }
        }
    } finally { for (const walker of walkers) await walker.return(undefined); }
}

/** Scans are serialized: two refreshes cannot mutate one file's reducer at once. */
let pending: Promise<unknown> = Promise.resolve();
export function scanUsage(since = 0, opts?: { deferFiles?: boolean }) {
    const next = pending.then(() => scan(since, opts?.deferFiles === true));
    pending = next.catch(() => undefined);
    return next;
}
type OpenFile = Awaited<ReturnType<typeof open>>;
type FileResult = { kind: "ok"; file: File; entry: Cached; full: boolean } | { kind: "drop"; file: string } | { kind: "err" };

/** Parses newline-delimited transcript chunks into a cached file entry, tracking its resume guard. */
class FileLineReader {
    private parts: Buffer[] = [];
    private partsLen = 0;
    private streaming: UsageJson | undefined;
    private skipping = false;
    private tail: Buffer = Buffer.alloc(0);
    private readonly guardBuf: Buffer = Buffer.allocUnsafe(64);
    private guardLen = 0;

    constructor(private readonly file: File, private readonly entry: Cached) {}

    private handleParsed(projected: any) {
        // A skipped CLI record can still date preceding legacy
        // API usage in the same Cavvy transcript.
        const dated = this.file.source === "api" && projected?.t === "usage" ? timestamp(projected.at) : 0;
        if (dated) { for (const i of this.entry.state.undated) this.entry.records[i]!.at = dated; this.entry.state.undated = []; }
        const r = parse(projected, this.file, this.entry.state, this.entry.records);
        if (r) {
            // Keep unknown usage visible, and resolve it even if context arrives on a later append.
            if (this.file.source === "codex" && !this.entry.state.model) (this.entry.state.unmodeled ??= []).push(this.entry.records.length);
            if (!r.approx) { for (const i of this.entry.state.undated) this.entry.records[i]!.at = r.at; this.entry.state.undated = []; }
            else this.entry.state.undated.push(this.entry.records.length);
            this.entry.records.push(r);
        }
    }

    private parseFast(line: Buffer) {
        if (!mightMatter(this.file.source, line)) return;
        let projected: any;
        try { projected = JSON.parse(line.toString("utf8")); } catch { return; }
        this.handleParsed(projected);
    }

    private completeLine(seg: Buffer) {
        if (this.skipping) {
            this.skipping = false;
        } else if (this.streaming) {
            this.streaming.feed(seg);
            this.handleParsed(this.streaming.finish());
            this.streaming = undefined;
        } else if (this.partsLen > 0) {
            const total = this.partsLen + seg.length;
            if (total <= FAST_LINE_MAX) {
                this.parts.push(seg);
                this.parseFast(Buffer.concat(this.parts, total));
            } else {
                const p = new UsageJson();
                for (const prev of this.parts) p.feed(prev);
                p.feed(seg);
                this.handleParsed(p.finish());
            }
            this.parts = [];
            this.partsLen = 0;
        } else if (seg.length <= FAST_LINE_MAX) {
            this.parseFast(seg);
        } else if (mightMatter(this.file.source, seg)) {
            const p = new UsageJson();
            p.feed(seg);
            this.handleParsed(p.finish());
        }
    }

    /** Captures up to the last 64 bytes ending at the chunk's final newline for resume verification. */
    private recordGuard(chunk: Buffer, from: number) {
        if (from >= 64) {
            chunk.copy(this.guardBuf, 0, from - 64, from);
            this.guardLen = 64;
        } else {
            const need = Math.min(this.tail.length, 64 - from);
            if (need > 0) this.tail.copy(this.guardBuf, 0, this.tail.length - need, this.tail.length);
            chunk.copy(this.guardBuf, need, 0, from);
            this.guardLen = need + from;
        }
    }

    /** Buffers an incomplete trailing line across chunk boundaries, promoting oversized ones to UsageJson. */
    private bufferRemainder(rem: Buffer) {
        if (this.skipping) {
            // Unselected multi-chunk Cavvy line: skip until newline.
        } else if (this.streaming) {
            this.streaming.feed(rem);
        } else if (this.partsLen === 0 && this.file.source === "api" && apiPrefixKeep(rem) === -1) {
            this.skipping = true;
        } else if (this.partsLen + rem.length <= FAST_LINE_MAX) {
            this.parts.push(Buffer.from(rem));
            this.partsLen += rem.length;
            if (this.file.source === "api" && this.partsLen >= 32 && apiPrefixKeep(this.parts[0]!.length >= 32 ? this.parts[0]! : Buffer.concat(this.parts, this.partsLen)) === -1) {
                this.parts = []; this.partsLen = 0; this.skipping = true;
            }
        } else {
            this.streaming = new UsageJson();
            for (const prev of this.parts) this.streaming.feed(prev);
            this.streaming.feed(rem);
            this.parts = []; this.partsLen = 0;
        }
    }

    private updateTail(chunk: Buffer) {
        if (chunk.length >= 64) this.tail = Buffer.from(chunk.subarray(chunk.length - 64));
        else {
            const combined = Buffer.concat([this.tail, chunk]);
            this.tail = combined.length > 64 ? Buffer.from(combined.subarray(combined.length - 64)) : combined;
        }
    }

    /** Consumes one read chunk starting at file offset `pos` and returns how many complete lines finished. */
    feedChunk(chunk: Buffer, pos: number): number {
        let from = 0;
        let lines = 0;
        for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
            this.completeLine(chunk.subarray(from, nl));
            const end = nl + 1;
            this.entry.offset = pos + end;
            lines++;
            from = end;
        }
        if (from > 0) this.recordGuard(chunk, from);
        if (from < chunk.length) this.bufferRemainder(chunk.subarray(from));
        this.updateTail(chunk);
        return lines;
    }

    /** Persists the resume guard, fills undated timestamps, and records how far the file was read. */
    finalize(pos: number) {
        if (this.guardLen > 0) this.entry.guard = { digest: digest(this.guardBuf.subarray(0, this.guardLen)), length: this.guardLen };
        for (const i of this.entry.state.undated) this.entry.records[i]!.at = this.file.mtimeMs;
        this.entry.file = { ...this.file, size: pos < this.file.size ? this.entry.offset : this.file.size };
    }
}

/** State and steps for a single budgeted usage scan across Cavvy and CLI transcript folders. */
class UsageScan {
    private readonly start = Date.now();
    // `paused`: stopped by this scan's time or bytes, so the next one goes on. `capped`: by the file count, so it won't.
    // `note`: what's left out whatever the next scan does.
    private bytes = 0;
    private reserved = 0;
    private truncated: string | undefined;
    private note: string | undefined;
    private paused = false;
    private capped = false;
    private readonly fresh = new Set<string>();
    private walked = 0;
    private consumed = 0;
    private unread = new Set<string>();

    constructor(private readonly since: number, private readonly deferFiles: boolean) {}

    private lasting(why: string) {
        this.note ??= why;
        this.truncated ??= why;
    }

    private spent() {
        if (Date.now() - this.start > usageBounds.maxMs) { this.paused = true; return this.truncated ??= "Reading the sessions took too long; earlier ones are left out."; }
        if (this.bytes >= usageBounds.maxBytes) { this.paused = true; return this.truncated ??= "There was too much to read; earlier sessions are left out."; }
    }

    /** Resolves roots, loads the disk cache if needed, and starts or refreshes the discovery iterator. */
    async prepareCacheAndDiscovery(): Promise<{ key: string; cacheFile: string | undefined }> {
        const roots = [{ root: paths.projectsDir(), source: "api" as Source, account: "default" }, ...(["claude-code", "codex"] as const).flatMap(source => listAccounts(source).filter(a => !a.invalid).flatMap(a => (source === "codex" ? ["sessions", "archived_sessions"] : ["projects"]).map(sub => ({ root: join(a.folder, sub), source, account: a.id }))))];
        const key = JSON.stringify(roots);
        if (cacheKey !== key) { if (cache.size) cacheDirty = true; cache.clear(); cacheKey = key; }
        const cacheFile = typeof paths.usageCache === "function" ? paths.usageCache() : undefined;
        if (cacheFile && diskPath !== cacheFile) {
            diskPath = cacheFile;
            if (!cache.size && typeof loadUsageCache === "function") {
                const loaded = await loadUsageCache(cacheFile, key, Math.max(0, usageBounds.maxFiles));
                if (loaded) for (const [p, e] of loaded) cache.set(p, e);
            }
        }
        if (!discovery || discovery.key !== key || this.since !== discovery.since) {
            if (discovery) await discovery.walker.return(undefined);
            const budget: DiscoveryBudget = { deadline: this.start + usageBounds.maxMs / 2, found: 0 };
            discovery = { key, since: this.since, budget, walker: discover(roots, budget), files: new Map(), missing: new Set(cache.keys()), done: false };
        } else {
            discovery.budget.deadline = this.start + usageBounds.maxMs / 2;
            discovery.budget.found = discovery.files.size;
        }
        return { key, cacheFile };
    }

    private acceptFile(f: File) {
        discovery!.missing.delete(f.file);
        this.fresh.add(f.file);
        // Old history must not consume the current range's file budget.
        if (f.mtimeMs >= this.since) {
            discovery!.files.set(f.file, f);
            discovery!.budget.found = discovery!.files.size;
        }
    }

    /** Walks transcript roots for up to half the scan budget, pruning deleted files once a walk completes. */
    async advanceDiscovery() {
        // Reserve half the time for reading. A paused iterator resumes next refresh.
        while (!discovery!.done && Date.now() - this.start <= usageBounds.maxMs / 2) {
            const next = await discovery!.walker.next();
            if (next.done) { discovery!.done = true; break; }
            this.walked++;
            const v = next.value;
            if (typeof v === "string") this.lasting(v);
            else if (Array.isArray(v)) {
                for (const f of v) {
                    this.acceptFile(f);
                    if (discovery!.files.size > usageBounds.maxFiles) { this.capped = true; this.lasting(`Only ${usageBounds.maxFiles} transcript files could be scanned; some sessions are left out.`); break; }
                }
                if (this.capped) break;
            } else if (v) {
                this.acceptFile(v);
                if (discovery!.files.size > usageBounds.maxFiles) { this.capped = true; this.lasting(`Only ${usageBounds.maxFiles} transcript files could be scanned; some sessions are left out.`); break; }
            }
        }
        if (!discovery!.done) { this.paused = true; this.truncated ??= "Reading the sessions took too long; earlier ones are left out."; }
        else if (discovery!.missing.size) {
            for (const file of discovery!.missing) if (cache.delete(file)) cacheDirty = true;
        }
    }

    /** Orders newly discovered files ahead of cached entries and caps the batch to `usageBounds.maxFiles`. */
    selectFiles(): File[] {
        // Read pending discoveries first, using metadata already obtained this
        // refresh. Then rotate through cached files in LRU order. Stat and read each
        // file together so a slow metadata pass cannot starve all transcript reads.
        const files = [...discovery!.files.values()].sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
        for (const [path, entry] of cache) if (entry.file.mtimeMs >= this.since && !discovery!.files.has(path)) files.push(entry.file);
        if (files.length > usageBounds.maxFiles) { this.capped = true; this.lasting(`Only ${usageBounds.maxFiles} transcript files could be scanned; some sessions are left out.`); }
        // Files not known to be read to their end this refresh. Cavvy's session files go first: they say which account
        // ran each CLI thread (attribute()), so a transcript isn't read ahead of the record of who ran it.
        this.unread = new Set(files.map(f => f.file));
        return files.slice(0, Math.max(0, usageBounds.maxFiles));
    }

    /** Verifies whether a grown file still matches its cached resume guard without exceeding the byte budget. */
    private async checkResumeGuard(fh: OpenFile, f: File, entry: Cached | undefined): Promise<"resume" | "restart" | "short"> {
        let resume = !!entry && f.size > entry.file.size && f.ino === entry.file.ino && f.dev === entry.file.dev;
        if (resume && entry!.guard.length) {
            if (usageBounds.maxBytes - this.reserved < entry!.guard.length) {
                this.paused = true; this.truncated ??= "There was too much to read; earlier sessions are left out.";
                return "short";
            }
            const guard = Buffer.alloc(entry!.guard.length);
            this.reserved += guard.length;
            const read = await fh.read(guard, 0, guard.length, entry!.offset - guard.length);
            this.reserved -= (guard.length - read.bytesRead);
            this.bytes += read.bytesRead;
            resume = read.bytesRead === guard.length && digest(guard) === entry!.guard.digest;
        }
        return resume ? "resume" : "restart";
    }

    /** Reads an opened transcript file from its resume offset or start until EOF or budget exhaustion. */
    private async readTranscriptFile(fh: OpenFile, f: File, existing: Cached | undefined, buf: Buffer): Promise<Cached> {
        const mode = await this.checkResumeGuard(fh, f, existing);
        if (mode === "short") return existing!;
        const entry: Cached = mode === "resume"
            ? existing!
            : { file: f, offset: 0, guard: { digest: "", length: 0 }, records: [], state: { model: "", session: "", undated: [] } };
        cacheDirty = true;
        // Do not mark partially read files complete; another request resumes them.
        let pos = entry.offset;
        const reader = new FileLineReader(f, entry);
        while (pos < f.size && !this.spent()) {
            const want = Math.min(buf.length, f.size - pos, usageBounds.maxBytes - this.reserved);
            if (want <= 0) { this.paused = true; this.truncated ??= "There was too much to read; earlier sessions are left out."; break; }
            this.reserved += want;
            const { bytesRead } = await fh.read(buf, 0, want, pos);
            this.reserved -= (want - bytesRead);
            if (!bytesRead) break;
            this.bytes += bytesRead;
            this.consumed += reader.feedChunk(buf.subarray(0, bytesRead), pos);
            pos += bytesRead;
        }
        reader.finalize(pos);
        return entry;
    }

    private async processFile(orig: File, buf: Buffer): Promise<FileResult> {
        let f = orig;
        let entry = cache.get(f.file);
        try {
            if (!this.fresh.has(f.file)) {
                const st = await stat(f.file);
                f = { ...f, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev };
            }
            if (f.mtimeMs < this.since) return { kind: "drop", file: f.file };
            if (!entry || entry.file.size !== f.size || entry.file.mtimeMs !== f.mtimeMs || entry.file.ino !== f.ino || entry.file.dev !== f.dev) {
                const fh = await open(f.file, "r");
                try {
                    entry = await this.readTranscriptFile(fh, f, entry, buf);
                } finally { await fh.close(); }
            }
            return { kind: "ok", file: f, entry: entry!, full: entry!.file.size === f.size };
        } catch (e: any) {
            if (e.code === "ENOENT") return { kind: "drop", file: f.file };
            this.lasting("Some transcript files or folders could not be read.");
            return { kind: "err" };
        }
    }

    /** Processes one source group (parallel I/O when budget allows) and commits cache updates in group order. */
    async runGroup(group: File[]) {
        if (!group.length || this.spent()) return;
        const results: (FileResult | undefined)[] = new Array(group.length);
        const needIo: number[] = [];
        for (let i = 0; i < group.length; i++) {
            const f = group[i]!;
            if (this.fresh.has(f.file)) {
                if (f.mtimeMs < this.since) { results[i] = { kind: "drop", file: f.file }; continue; }
                const entry = cache.get(f.file);
                if (entry && entry.file.size === f.size && entry.file.mtimeMs === f.mtimeMs && entry.file.ino === f.ino && entry.file.dev === f.dev) {
                    results[i] = { kind: "ok", file: f, entry, full: true };
                    continue;
                }
            }
            needIo.push(i);
        }
        if (needIo.length && !this.spent()) {
            const parallel = usageBounds.maxBytes - this.reserved >= READ_CONCURRENCY * READ_CHUNK && usageBounds.maxMs >= 500;
            const workers = parallel ? Math.min(READ_CONCURRENCY, needIo.length) : 1;
            let cursor = 0;
            const worker = async () => {
                const buf = Buffer.allocUnsafe(READ_CHUNK);
                while (cursor < needIo.length && !this.spent()) {
                    const i = needIo[cursor++]!;
                    results[i] = await this.processFile(group[i]!, buf);
                }
            };
            if (workers === 1) await worker();
            else await Promise.all(Array.from({ length: workers }, worker));
        }
        // Commit in deterministic group order so LRU eviction and aggregation order match sequential scans.
        for (const r of results) {
            if (!r) continue;
            if (r.kind === "drop") {
                if (cache.delete(r.file)) cacheDirty = true;
                discovery!.files.delete(r.file);
            } else if (r.kind === "ok") {
                cache.delete(r.file.file); cache.set(r.file.file, r.entry);
                if (r.full) this.unread.delete(r.file.file);
                while (cache.size > Math.max(0, usageBounds.maxFiles)) { cache.delete(cache.keys().next().value!); cacheDirty = true; }
                discovery!.files.delete(r.file.file);
            }
        }
    }

    /** Trims leftover discovery state, schedules disk cache persistence when complete, and attributes usage. */
    finish(key: string, cacheFile: string | undefined) {
        // Unprocessed cached entries remain useful even after either budget expires.
        while (discovery!.files.size > Math.max(0, usageBounds.maxFiles)) discovery!.files.delete(discovery!.files.keys().next().value!);
        // Another scan goes on only from where this one got to: one that finished no line and walked nothing (a line
        // longer than a scan's bytes, say) would do the same again.
        const more = this.paused && !this.capped && (this.consumed > 0 || (this.walked > 0 && !discovery!.done));
        if (discovery!.done && !discovery!.files.size) discovery = undefined;
        lastUnread = this.unread;
        if (cacheDirty && !more && cacheFile && typeof saveUsageCache === "function") {
            cacheDirty = false;
            const gen = cacheGen;
            void saveUsageCache(cacheFile, key, cache, () => gen === cacheGen);
        }
        return { files: this.deferFiles && more ? [] : attribute(this.since, this.unread), truncated: this.truncated, note: this.note, more, bytesRead: this.bytes };
    }
}

async function scan(since: number, deferFiles = false) {
    const s = new UsageScan(since, deferFiles);
    const { key, cacheFile } = await s.prepareCacheAndDiscovery();
    await s.advanceDiscovery();
    const batch = s.selectFiles();
    await s.runGroup(batch.filter(f => f.source === "api"));
    await s.runGroup(batch.filter(f => f.source !== "api"));
    return s.finish(key, cacheFile);
}
export function attributeUsage(since = 0) {
    return attribute(since, lastUnread);
}
/**
 * The cached files' records by account. `scope`: the account whose folder the file was read from, the same for every
 * account sharing it; a reply is counted once there, whichever account it's under. Copies a native fork made come
 * after everything else, so the original's account is the one a reply is counted under, whichever is read first.
 *
 * A folder shared by several accounts (#428) can't say which one a transcript is: Cavvy's own session files, read
 * by this scan as the "api" source anyway, say which account ran each native thread when (Ran). A thread no Cavvy
 * session ran (a plain terminal `claude` or `codex` in the shared folder, or a session whose file wasn't read yet) is
 * the folder's first account's: Default's, for Cavvy-made accounts linking its history.
 */
function attribute(since: number, unread: Set<string>) {
    let hasShared = false;
    for (const e of cache.values()) {
        if (e.file.mtimeMs >= since && e.file.accounts && e.file.source !== "api") { hasShared = true; break; }
    }
    const files: { source: Source; account: string; scope: string; records: UsageRecord[] }[] = [];
    if (!hasShared) {
        for (const e of cache.values()) {
            if (e.file.mtimeMs < since) continue;
            const f = e.file;
            files.push({ source: f.source, account: f.account, scope: f.account, records: e.records });
        }
        return files;
    }
    const owners = new Map<string, Owner[]>(), parents = new Map<string, string>();
    for (const [path, e] of cache) {
        const r = e.file.source === "api" ? e.state.ran : undefined;
        if (r) for (const thread of Object.keys(r.threads)) {
            let list = owners.get(thread);
            if (!list) owners.set(thread, list = []);
            list.push({ ran: r, whole: !unread.has(path) });
        }
        if (e.file.source === "codex" && e.state.session && e.state.parent) parents.set(e.state.session, e.state.parent);
    }
    const copies: typeof files = [];
    for (const e of cache.values()) {
        if (e.file.mtimeMs < since) continue;
        const f = e.file, scope = f.account;
        if (!f.accounts || f.source === "api") { files.push({ source: f.source, account: f.account, scope, records: e.records }); continue; }
        const split = new Map<string, { account: string; copy: boolean; records: UsageRecord[] }>();
        for (const r of e.records) {
            // A Codex sub-agent's or fork's thread Cavvy didn't record goes with the nearest one it came from that it did.
            let found: ReturnType<typeof ranUnder>;
            for (let thread: string | undefined = r.session, i = 0; !found && thread && i < 8; thread = parents.get(thread) ?? (i ? undefined : e.state.parent), i++) found = ranUnder(owners, f, thread, r.at);
            const account = found?.account && f.accounts.includes(found.account) ? found.account : f.account, copy = found?.copy === true;
            const key = `${copy} ${account}`;
            let group = split.get(key);
            if (!group) split.set(key, group = { account, copy, records: [] });
            group.records.push(r);
        }
        for (const g of split.values()) (g.copy ? copies : files).push({ source: f.source, account: g.account, scope, records: g.records });
    }
    return [...files, ...copies];
}
/** Clears only the in-memory cache (simulates a restart while keeping the persisted disk cache). */
export function resetUsageMemoryCache() {
    cache.clear();
    cacheKey = undefined;
    diskPath = undefined;
    cacheDirty = false;
    lastUnread = new Set();
    if (discovery) void discovery.walker.return(undefined);
    discovery = undefined;
}
export function clearUsageCache() {
    cacheGen++;
    resetUsageMemoryCache();
    const cacheFile = typeof paths.usageCache === "function" ? paths.usageCache() : undefined;
    if (cacheFile && typeof removeUsageCache === "function") removeUsageCache(cacheFile);
}
