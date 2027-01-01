// Persisted cache of parsed transcript usage records (~/.cavvy/cache/usage.json),
// keyed by file path and validated against size/mtime/inode/dev on each scan.
// Stores only numeric counters, model/session ids, timestamps and 64-byte tail digests
// (never prompts, messages or tool output), written atomically with mode 0600.

import { randomBytes } from "crypto";
import { rmSync } from "fs";
import { mkdir, readFile, rename, unlink, writeFile } from "fs/promises";
import { dirname } from "path";
import type { Usage } from "../providers/types";
import type { Source, UsageRecord } from "./usage-reader";

export interface CachedFileMeta {
    file: string;
    source: Source;
    account: string;
    accounts?: string[];
    size: number;
    mtimeMs: number;
    ino: number;
    dev: number;
}

export interface CachedRan {
    created: number;
    accounts: Record<string, string>;
    threads: Record<string, true>;
    runs: Record<string, [number, string][]>;
    forked: Record<string, string>;
}

export interface CachedState {
    model: string;
    session: string;
    total?: number[];
    signature?: string;
    undated: number[];
    sawMeta?: boolean;
    forkAnchor?: number;
    serviceTier?: string;
    unmodeled?: number[];
    parent?: string;
    ran?: CachedRan;
}

export interface CachedEntry {
    file: CachedFileMeta;
    offset: number;
    guard: { digest: string; length: number };
    state: CachedState;
    records: UsageRecord[];
}

interface DiskRecord {
    at: number;
    approx?: true;
    model: string;
    usage: Partial<Usage> & { inputTokens: number; outputTokens: number };
    cost?: number;
    unknown?: true;
    session: string;
    dedupe?: string;
    serviceTier?: string;
}

interface DiskEntry {
    file: CachedFileMeta;
    offset: number;
    guard: { digest: string; length: number };
    state: CachedState;
    records: DiskRecord[];
}

interface DiskCache {
    version: 1;
    key: string;
    entries: DiskEntry[];
}

const CACHE_VERSION = 1;
/** Cap persisted records so the cache file stays small and quick to read on cold start. */
const MAX_DISK_RECORDS = 150_000;
const SOURCES = new Set<string>(["claude-code", "codex", "api"]);

function compactRecord(r: UsageRecord): DiskRecord {
    const u = r.usage;
    const usage: DiskRecord["usage"] = { inputTokens: u.inputTokens, outputTokens: u.outputTokens };
    if (u.cacheReadTokens) usage.cacheReadTokens = u.cacheReadTokens;
    if (u.cacheWriteTokens) usage.cacheWriteTokens = u.cacheWriteTokens;
    if (u.cacheWrite1hTokens) usage.cacheWrite1hTokens = u.cacheWrite1hTokens;
    if (u.webSearchRequests) usage.webSearchRequests = u.webSearchRequests;
    if (typeof u.cost === "number") usage.cost = u.cost;
    if (u.fastMode) usage.fastMode = true;
    if (u.billing) usage.billing = u.billing;
    const out: DiskRecord = { at: r.at, model: r.model, usage, session: r.session };
    if (r.approx) out.approx = true;
    if (r.cost) out.cost = r.cost;
    if (r.unknown) out.unknown = true;
    if (r.dedupe !== undefined) out.dedupe = r.dedupe;
    if (r.serviceTier !== undefined) out.serviceTier = r.serviceTier;
    return out;
}

function expandRecord(raw: unknown, source: Source): UsageRecord | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const r = raw as Record<string, unknown>;
    if (typeof r.at !== "number" || typeof r.model !== "string" || typeof r.session !== "string" || !r.usage || typeof r.usage !== "object") return undefined;
    const u = r.usage as Record<string, unknown>;
    if (typeof u.inputTokens !== "number" || typeof u.outputTokens !== "number") return undefined;
    const usage: Usage = {
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cacheReadTokens: typeof u.cacheReadTokens === "number" ? u.cacheReadTokens : 0,
        cacheWriteTokens: typeof u.cacheWriteTokens === "number" ? u.cacheWriteTokens : 0,
    };
    if (typeof u.cacheWrite1hTokens === "number") usage.cacheWrite1hTokens = u.cacheWrite1hTokens;
    else if (source === "api" || source === "claude-code") usage.cacheWrite1hTokens = 0;
    if (typeof u.webSearchRequests === "number") usage.webSearchRequests = u.webSearchRequests;
    else if (source === "api") usage.webSearchRequests = 0;
    if (typeof u.cost === "number") usage.cost = u.cost;
    if (u.fastMode === true) usage.fastMode = true;
    else if (source === "claude-code" || source === "codex") usage.fastMode = false;
    if (u.billing === "plan" || u.billing === "api") usage.billing = u.billing;
    const rec: UsageRecord = {
        at: r.at,
        approx: r.approx === true,
        model: r.model,
        usage,
        cost: typeof r.cost === "number" ? r.cost : 0,
        unknown: r.unknown === true,
        session: r.session,
        ...(typeof r.dedupe === "string" ? { dedupe: r.dedupe } : {}),
        ...(typeof r.serviceTier === "string" ? { serviceTier: r.serviceTier } : {}),
    };
    return rec;
}

function validEntry(raw: unknown): CachedEntry | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const e = raw as Record<string, unknown>;
    const f = e.file as Record<string, unknown> | undefined;
    const g = e.guard as Record<string, unknown> | undefined;
    const s = e.state as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || !g || typeof g !== "object" || !s || typeof s !== "object" || !Array.isArray(e.records)) return undefined;
    if (typeof f.file !== "string" || typeof f.source !== "string" || !SOURCES.has(f.source) || typeof f.account !== "string") return undefined;
    if (typeof f.size !== "number" || typeof f.mtimeMs !== "number" || typeof f.ino !== "number" || typeof f.dev !== "number") return undefined;
    if (typeof e.offset !== "number" || typeof g.digest !== "string" || typeof g.length !== "number") return undefined;
    if (typeof s.model !== "string" || typeof s.session !== "string" || !Array.isArray(s.undated)) return undefined;
    const source = f.source as Source;
    const records: UsageRecord[] = [];
    for (const r of e.records) {
        const exp = expandRecord(r, source);
        if (!exp) return undefined;
        records.push(exp);
    }
    const validIdx = (arr: unknown[]) => arr.every((i) => typeof i === "number" && Number.isInteger(i) && i >= 0 && i < records.length);
    if (!validIdx(s.undated)) return undefined;
    if (s.unmodeled !== undefined && (!Array.isArray(s.unmodeled) || !validIdx(s.unmodeled))) return undefined;
    if (s.total !== undefined && (!Array.isArray(s.total) || !s.total.every((v) => typeof v === "number" && Number.isFinite(v)))) return undefined;
    const file: CachedFileMeta = {
        file: f.file, source, account: f.account, size: f.size, mtimeMs: f.mtimeMs, ino: f.ino, dev: f.dev,
        ...(Array.isArray(f.accounts) ? { accounts: f.accounts.filter((a): a is string => typeof a === "string") } : {}),
    };
    return {
        file,
        offset: e.offset,
        guard: { digest: g.digest, length: g.length },
        state: s as unknown as CachedState,
        records,
    };
}

export async function loadUsageCache(file: string, key: string, maxFiles: number): Promise<Map<string, CachedEntry> | undefined> {
    try {
        const raw = JSON.parse(await readFile(file, "utf8")) as Partial<DiskCache>;
        if (!raw || raw.version !== CACHE_VERSION || raw.key !== key || !Array.isArray(raw.entries)) return undefined;
        const out = new Map<string, CachedEntry>();
        for (const item of raw.entries) {
            if (out.size >= maxFiles) break;
            const entry = validEntry(item);
            if (entry) out.set(entry.file.file, entry);
        }
        return out;
    } catch {
        return undefined;
    }
}

let writeChain: Promise<void> = Promise.resolve();

/** Resolves with the transcripts whose records were written: not those over the cap, and none if it couldn't be. */
export function saveUsageCache(file: string, key: string, cache: Map<string, CachedEntry>, stillValid: () => boolean): Promise<Set<string>> {
    const all = [...cache.values()];
    const entries: DiskEntry[] = [];
    let totalRecords = 0;
    // Iterate from most-recently-used (end of Map) so recent files are never dropped by the record cap.
    for (let i = all.length - 1; i >= 0; i--) {
        const e = all[i]!;
        if (totalRecords + e.records.length > MAX_DISK_RECORDS) continue;
        totalRecords += e.records.length;
        entries.push({ file: e.file, offset: e.offset, guard: e.guard, state: e.state, records: e.records.map(compactRecord) });
    }
    entries.reverse();
    const payload = JSON.stringify({ version: CACHE_VERSION, key, entries } satisfies DiskCache);
    const written = new Set(entries.map((e) => e.file.file)), none = new Set<string>();
    const job = writeChain.then(async () => {
        if (!stillValid()) return none;
        const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        try {
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            if (!stillValid()) return none;
            await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
            if (!stillValid()) { await unlink(tmp).catch(() => undefined); return none; }
            await rename(tmp, file);
            return written;
        } catch {
            await unlink(tmp).catch(() => undefined);
            return none;
        }
    });
    writeChain = job.then(() => undefined, () => undefined);
    return job;
}

export function removeUsageCache(file: string) {
    try { rmSync(file, { force: true }); } catch { /* best-effort */ }
}

export function flushUsageCacheWrites(): Promise<void> {
    return writeChain;
}
