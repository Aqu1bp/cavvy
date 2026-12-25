// The live CLI sessions of a Cavvy process, one per Cavvy session (or child
// agent) and provider. A session is made on first use and starts its process at
// its first turn, so reopening many sessions starts nothing. Idle processes
// with nothing in the background are stopped after LiveOptions.idleMs, and at
// most `maxIdle` of them are kept (the least recently used go first) once
// they've been idle `keepRecentMs`: a session in use, whose turns come a moment
// apart, isn't restarted between them (with 30 at work, it was, again and
// again). With the machine short of memory, the cap doesn't wait, and one idle
// `shortKeepMs` goes whether or not it's past the cap: each holds 50-90 MB
// (Claude Code, measured), and its next message is 0.7 s slower for it. Only
// where the CLI tells Cavvy of its background work: one with some is never
// stopped here. The sessions stay (dead) until
// released, so their task lists and wake listeners outlive their processes.

import { dlopen, FFIType } from "bun:ffi";
import { readFileSync } from "fs";
import { freemem, totalmem } from "os";
import { LiveCliSession, liveOptions, type LiveOptions } from "./session";
import type { AgentCliAdapter } from "./types";

export interface PoolOptions extends Partial<LiveOptions> {
    /** At most this many idle processes with nothing in the background, of those idle this long (ms). */
    maxIdle?: number;
    keepRecentMs?: number;
    /** With the machine short of memory, any idle this long (ms) is stopped, past the cap or not. */
    shortKeepMs?: number;
    /** The machine is short of memory (memoryShort, by default). */
    memoryShort?: () => boolean;
}

/** macOS's own word on its memory (what Activity Monitor's graph shows): 1 is fine, 2 a warning, 4 critical. */
let pressure: (() => number) | null | undefined;
function macPressure(): number {
    if (pressure === undefined) {
        try {
            const lib = dlopen("libSystem.B.dylib", { sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 } });
            const name = Buffer.from("kern.memorystatus_vm_pressure_level\0");
            const level = new Int32Array(1), size = new BigUint64Array(1);
            pressure = () => {
                size[0] = 4n;
                return lib.symbols.sysctlbyname(name, level, size, null, 0) === 0 ? level[0]! : 0;
            };
        } catch {
            pressure = null;
        }
    }
    return pressure ? pressure() : 0;
}

/**
 * The machine is short of memory: on a Mac, when macOS says so (its free count leaves out what it can reclaim, a few
 * percent with plenty to spare); on Linux, when less than a tenth can be had, as the kernel says (MemAvailable, which
 * counts the cache it can drop).
 */
export function memoryShort(): boolean {
    if (process.platform === "darwin") return macPressure() >= 2;
    if (process.platform !== "linux") return false;
    try {
        const kb = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf-8"))?.[1]);
        return Number.isFinite(kb) && kb * 1024 < totalmem() * 0.1;
    } catch {
        return freemem() < totalmem() * 0.1;
    }
}

export class LiveCliPool {
    /** By Cavvy session key, then provider. */
    private sessions = new Map<string, Map<string, LiveCliSession>>();
    private o: LiveOptions;
    private maxIdle: number;
    private keepRecentMs: number;
    private shortKeepMs: number;
    private memoryShort: () => boolean;
    /** When the idle ones are looked at again: one was idle too short a time to stop, or memory may be short by then. */
    private recheck?: unknown;

    constructor(
        private adapterFor: (provider: string) => AgentCliAdapter,
        o: PoolOptions = {},
    ) {
        const { maxIdle = 6, keepRecentMs = 5 * 60_000, shortKeepMs = 60_000, memoryShort: short = memoryShort, ...rest } = o;
        this.o = liveOptions(rest);
        this.maxIdle = maxIdle;
        this.keepRecentMs = keepRecentMs;
        this.shortKeepMs = shortKeepMs;
        this.memoryShort = short;
    }

    /** The session for this key and provider, made if there's none. Nothing is started until its first turn. */
    session(key: string, provider: string): LiveCliSession {
        let byProvider = this.sessions.get(key);
        if (!byProvider) this.sessions.set(key, (byProvider = new Map()));
        let s = byProvider.get(provider);
        if (!s) {
            s = new LiveCliSession(key, this.adapterFor(provider), { ...this.o, onChange: () => this.enforceCap() });
            byProvider.set(provider, s);
        }
        return s;
    }

    get(key: string, provider: string): LiveCliSession | undefined {
        return this.sessions.get(key)?.get(provider);
    }

    list(): LiveCliSession[] {
        return [...this.sessions.values()].flatMap((m) => [...m.values()]);
    }

    /**
     * Stop and forget a Cavvy session's live sessions: this provider's, or all of them (the session was
     * closed, rewound, or switched accounts). Background work stops with them; callers confirm that first.
     */
    async release(key: string, provider?: string): Promise<void> {
        const byProvider = this.sessions.get(key);
        if (!byProvider) return;
        const gone = provider === undefined ? [...byProvider.values()] : [byProvider.get(provider)].filter((s) => s !== undefined);
        if (provider === undefined) byProvider.clear();
        else byProvider.delete(provider);
        if (!byProvider.size) this.sessions.delete(key);
        await Promise.all(gone.map((s) => s.close()));
    }

    /** Stop every process (Cavvy is quitting). */
    async shutdownAll(): Promise<void> {
        if (this.recheck !== undefined) this.o.clock.clearTimeout(this.recheck);
        this.recheck = undefined;
        const all = this.list();
        this.sessions.clear();
        await Promise.all(all.map((s) => s.close()));
    }

    /**
     * Stop the least recently used idle processes past the cap, those idle `keepRecentMs`; with memory short, all of
     * those past it, and any idle `shortKeepMs`. Looked at again while any are idle.
     */
    private enforceCap() {
        if (this.recheck !== undefined) this.o.clock.clearTimeout(this.recheck);
        this.recheck = undefined;
        const idle = this.list().filter((s) => s.reapable());
        if (!idle.length) return;
        idle.sort((a, b) => a.lastActive - b.lastActive);
        // One that doesn't say what it runs in the background (Grok, the other ACP agents) may still be at it: never sooner.
        const now = this.o.clock.now(), short = idle[0]!.adapter.def.caps.backgroundTasks && this.memoryShort();
        let over = idle.length - this.maxIdle;
        let next = Infinity;
        for (const s of idle) {
            const kept = now - s.lastActive;
            if (over > 0 ? short || kept >= this.keepRecentMs : short && kept >= this.shortKeepMs) {
                void s.stop();
                over--;
                continue;
            }
            // The rest were idle less time still. Looked at when this one could go: memory once a minute from then on.
            const wait = kept < this.shortKeepMs ? this.shortKeepMs - kept : this.shortKeepMs;
            next = over > 0 ? Math.min(wait, this.keepRecentMs - kept) : wait;
            break;
        }
        // Stopping one may have looked again already.
        if (this.recheck !== undefined) this.o.clock.clearTimeout(this.recheck);
        this.recheck = next === Infinity ? undefined : this.o.clock.setTimeout(() => this.enforceCap(), next);
    }
}
