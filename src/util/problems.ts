// The problems log: what Cavvy noticed going wrong, kept on this machine so a failure during real use can be found
// later (docs/problems.md). One line of JSON per problem in <home>/logs/problems.jsonl, written only when something
// fails; `cavvy problems` reads it. Nothing here sends anything anywhere.
//
// Written by the server, by a server's host and by the desktop app's own process (which runs on Node), so only
// node: modules here.

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redact } from "./redact";
import { scrub } from "./scrub";

export type ProblemSource = "server" | "host" | "main" | "window";
const SOURCES: readonly string[] = ["server", "host", "main", "window"];

/** Something that went wrong, as the code that noticed it tells it. */
export interface Problem {
    message: string;
    stack?: string;
    /**
     * The session it happened in, when that's known: only its hash is kept. One named in the message is found too
     * (not one in the stack: the last lines a server printed may be about another).
     */
    session?: string;
    level?: "warning";
    /** Whose it is, when not the recording process's own (the window's, told to the server or to the app). */
    source?: ProblemSource;
}

/** A line of the log. */
export interface ProblemEntry {
    /** When, ISO 8601. */
    t: string;
    /** The app's version, and its build when it knows which it is. */
    v: string;
    build?: string;
    source: ProblemSource;
    level?: "warning";
    message: string;
    stack?: string;
    /** A hash of the session's id (sessionHash). */
    session?: string;
    /** How many times it happened, when more than once: repeats within a minute are counted, not written. */
    n?: number;
}

const MAX_MESSAGE = 2000;
const MAX_STACK = 8000;
/** The log's size: past it, it becomes problems.1.jsonl (replacing the one before) and a new one starts. */
const MAX_BYTES = 1024 * 1024;
/** The same problem again within this long is counted, and written with its count when it next happens (or at exit). */
const REPEAT_MS = 60_000;
/** Lines a process writes a minute, whatever fails: something failing in a loop costs no more than this. */
const PER_MINUTE = 30;
/** Different problems whose repeats are being counted. */
const MAX_COUNTED = 200;
/** Lines kept in memory while there's nowhere to write them (no home folder yet). */
const MAX_WAITING = 20;

const SESSION_ID = /\b\d{8}-\d{6}-[0-9a-f]{6}\b/g;

/** What a session's id is kept as: enough to find a session's problems (`cavvy problems --session`), not its name. */
export function sessionHash(id: string): string {
    return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

export function problemsFile(logsDir: string): string {
    return join(logsDir, "problems.jsonl");
}

const olderFile = (file: string) => file.replace(/\.jsonl$/, "") + ".1.jsonl";
const sizeOf = (file: string) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;

/** An error as a problem: what it says, and where it was thrown. `what`: what was being done, in a few words. */
export function errorProblem(e: unknown, what?: string): Problem {
    const says = (text: string) => (what ? `${what}: ${text}` : text);
    // Whatever was thrown (an object that can't be made into text, an error whose message throws): saying so never fails.
    try {
        if (!(e instanceof Error)) return { message: says(typeof e === "string" ? e : typeof e === "object" && e !== null ? (JSON.stringify(e) ?? String(e)) : String(e)) };
        const head = `${e.name}: ${e.message}`;
        let stack = typeof e.stack === "string" ? e.stack : undefined;
        // V8 and Bun both start the stack with the error's own line.
        if (stack?.startsWith(head)) stack = stack.slice(head.length).replace(/^\n/, "");
        return { message: says(head), stack: stack || undefined };
    } catch {
        return { message: says("something that can't be described") };
    }
}

export interface ProblemLogOptions {
    /** Where the log is; undefined while it can't be written yet (the entries wait, a few of them). */
    file: () => string | undefined;
    source: ProblemSource;
    version: string;
    /** Asked with each problem (the desktop app learns its build from the server, after it may have had one). */
    build?: () => string | undefined;
    now?: () => number;
    maxBytes?: number;
}

export class ProblemLog {
    private counted = new Map<string, { at: number; held: number; entry: ProblemEntry }>();
    private waiting: string[] = [];
    private minute = 0;
    private written = 0;
    private dropped = 0;
    private home = homedir();

    constructor(private o: ProblemLogOptions) {}

    /** Keeps it. Never throws: a log that can't be written is no reason for anything else to fail. */
    record(p: Problem): void {
        try {
            const now = this.o.now?.() ?? Date.now();
            const entry = this.entry(p, now);
            // By session too: what's said of two sessions reads the same once their ids are out of it.
            const key = `${entry.source}\n${entry.level ?? ""}\n${entry.session ?? ""}\n${entry.message}\n${entry.stack?.slice(0, 300) ?? ""}`;
            const was = this.counted.get(key);
            if (was && now - was.at < REPEAT_MS) {
                was.held++;
                was.entry = entry;
                return;
            }
            if (!was && this.counted.size >= MAX_COUNTED) {
                // Too many different ones to go on counting each: what was only counted is in the number left out.
                for (const c of this.counted.values()) this.dropped += c.held;
                this.counted.clear();
            }
            const n = 1 + (was?.held ?? 0);
            this.counted.set(key, { at: now, held: 0, entry });
            this.write(n > 1 ? { ...entry, n } : entry, now);
        } catch {
            // not kept
        }
    }

    /** Writes what's only been counted so far, and what waited for somewhere to be written. For when the process ends, or there's somewhere. */
    flush(): void {
        try {
            for (const c of this.counted.values()) {
                if (!c.held) continue;
                this.append(c.held > 1 ? { ...c.entry, n: c.held } : c.entry);
                c.held = 0;
            }
            if (this.dropped) this.append(this.tooMany(this.o.now?.() ?? Date.now()));
            this.drain();
        } catch {
            // not kept
        }
    }

    /** Writes what waited for somewhere to be written, now that there may be. Nothing else: no file where nothing waited. */
    drain(): void {
        try {
            const file = this.waiting.length ? this.o.file() : undefined;
            if (file) this.put(file, "");
        } catch {
            // not kept
        }
    }

    private entry(p: Problem, now: number): ProblemEntry {
        const build = this.buildNow();
        // Found before anything is taken out, and everything taken out before anything is cut: a secret is matched whole.
        const named = p.session ?? String(p.message ?? "").match(SESSION_ID)?.[0];
        const clean = (text: string) => scrub(this.home.length > 1 ? redact(text).split(this.home).join("~") : text).replace(SESSION_ID, "<session>");
        const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
        let message = clean(String(p.message ?? ""));
        let stack = typeof p.stack === "string" && p.stack.trim() ? clean(p.stack) : undefined;
        // One line says what; the rest is where.
        const lines = message.trim().split("\n");
        if (lines.length > 1) {
            message = lines[0]!;
            // A stack starts with the error's own line (V8, Bun): not said twice.
            const rest = lines.slice(lines[1]!.trim() && message.endsWith(lines[1]!.trim()) ? 2 : 1);
            stack = [rest.join("\n"), stack].filter(Boolean).join("\n");
        }
        const source = p.source && SOURCES.includes(p.source) ? p.source : this.o.source;
        return {
            t: new Date(now).toISOString(),
            v: this.o.version,
            ...(build ? { build } : {}),
            source,
            ...(p.level === "warning" ? { level: "warning" as const } : {}),
            message: cut(message.trim(), MAX_MESSAGE),
            ...(stack ? { stack: cut(stack.replace(/\s+$/, ""), MAX_STACK) } : {}),
            ...(named ? { session: sessionHash(named) } : {}),
        };
    }

    private buildNow(): string | undefined {
        try {
            return this.o.build?.() || undefined;
        } catch {
            return undefined;
        }
    }

    private tooMany(now: number): ProblemEntry {
        const n = this.dropped;
        this.dropped = 0;
        const build = this.buildNow();
        return { t: new Date(now).toISOString(), v: this.o.version, ...(build ? { build } : {}), source: this.o.source, message: `${n} more problem${n === 1 ? " wasn't" : "s weren't"} recorded: too many at once` };
    }

    private write(entry: ProblemEntry, now: number) {
        if (now - this.minute >= 60_000) {
            this.minute = now;
            this.written = 0;
            if (this.dropped) {
                this.written++;
                this.append(this.tooMany(now));
            }
        }
        if (this.written >= PER_MINUTE) {
            this.dropped += entry.n ?? 1;
            return;
        }
        this.written++;
        this.append(entry);
    }

    private append(entry: ProblemEntry) {
        const line = JSON.stringify(entry) + "\n";
        const file = this.o.file();
        if (!file) {
            if (this.waiting.length < MAX_WAITING) this.waiting.push(line);
            return;
        }
        this.put(file, line);
    }

    /** `line`, after what waited, into the file. */
    private put(file: string, line: string) {
        const text = this.waiting.join("") + line;
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const bytes = Buffer.byteLength(text);
        const max = this.o.maxBytes ?? MAX_BYTES;
        const size = sizeOf(file);
        // Two processes at the limit together could each move the file, and the second lose what the first moved: it
        // takes both failing in the same instant, and loses old lines, not new ones.
        if (size && size + bytes > max) {
            try {
                renameSync(file, olderFile(file));
            } catch {
                // Another process moved it just now: this line starts the new one with its. Still there and full, it
                // can't be moved aside at all: this isn't kept.
                if (sizeOf(file) + bytes > max) return;
            }
        }
        appendFileSync(file, text, { mode: 0o600 });
        this.waiting = [];
    }
}

// ---------------------------------------------------------------------------
// Reading it

const short = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);

/** The entries in a log's text, oldest first. Lines that aren't entries (a write cut short, another program's) are skipped. */
export function parseProblems(text: string): ProblemEntry[] {
    const out: ProblemEntry[] = [];
    for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let v: any;
        try {
            v = JSON.parse(line);
        } catch {
            continue;
        }
        if (!v || typeof v !== "object" || typeof v.message !== "string" || typeof v.t !== "string" || !Number.isFinite(Date.parse(v.t)) || !SOURCES.includes(v.source)) continue;
        const n = Number.isSafeInteger(v.n) && v.n > 1 ? (v.n as number) : undefined;
        const stack = typeof v.stack === "string" && v.stack ? v.stack.slice(0, MAX_STACK + 1) : undefined;
        const [build, session] = [short(v.build, 80), short(v.session, 80)];
        out.push({
            t: new Date(Date.parse(v.t)).toISOString(),
            v: short(v.v, 40) ?? "?",
            ...(build ? { build } : {}),
            source: v.source,
            ...(v.level === "warning" ? { level: "warning" as const } : {}),
            message: v.message.slice(0, MAX_MESSAGE + 1),
            ...(stack ? { stack } : {}),
            ...(session ? { session } : {}),
            ...(n ? { n } : {}),
        });
    }
    return out;
}

/** What's in the log on this machine (the file before it first), oldest first. */
export function readProblems(logsDir: string): ProblemEntry[] {
    const file = problemsFile(logsDir);
    let text = "";
    for (const f of [olderFile(file), file]) {
        try {
            const part = readFileSync(f, "utf8");
            text += part.endsWith("\n") ? part : `${part}\n`;
        } catch {
            // none yet
        }
    }
    return parseProblems(text);
}

/** The same problem, however often: what `cavvy problems` lists. */
export interface ProblemGroup {
    count: number;
    source: ProblemSource;
    level?: "warning";
    /** As it was said the last time. */
    message: string;
    stack?: string;
    first: string;
    last: string;
    /** The versions (and builds) it happened in, the latest first. */
    versions: string[];
    /** Hashes of the sessions it happened in. */
    sessions: string[];
}

/** Grouped by what they say (numbers aside: a pid, a port, which try it was), the latest first. */
export function groupProblems(entries: ProblemEntry[]): ProblemGroup[] {
    const groups = new Map<string, ProblemGroup>();
    for (const e of [...entries].sort((a, b) => a.t.localeCompare(b.t))) {
        const key = `${e.source}\n${e.level ?? ""}\n${e.message.replace(/\d+/g, "#")}`;
        const version = e.build ? `${e.v} ${e.build}` : e.v;
        const g = groups.get(key);
        if (!g) {
            groups.set(key, { count: e.n ?? 1, source: e.source, ...(e.level ? { level: e.level } : {}), message: e.message, ...(e.stack ? { stack: e.stack } : {}), first: e.t, last: e.t, versions: [version], sessions: e.session ? [e.session] : [] });
            continue;
        }
        g.count += e.n ?? 1;
        g.last = e.t;
        g.message = e.message;
        if (e.stack) g.stack = e.stack;
        g.versions = [version, ...g.versions.filter((v) => v !== version)];
        if (e.session && !g.sessions.includes(e.session)) g.sessions.push(e.session);
    }
    return [...groups.values()].sort((a, b) => b.last.localeCompare(a.last));
}

/** Lines of a stack shown under a problem: the rest is in --json. */
const STACK_LINES = 8;

/** One line of it for a terminal: nothing that could restyle the terminal or move its cursor (a server's log is the server's to write). */
const plain = (line: string) => line.replace(/[\p{Cc}\p{Zl}\p{Zp}؜​‎‏‪-‮⁠-⁤⁦-⁩﻿]/gu, " ");

function when(iso: string): string {
    const d = new Date(iso);
    const two = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** What `cavvy problems` prints. */
export function formatProblems(groups: ProblemGroup[]): string {
    if (!groups.length) return "No problems recorded.";
    const total = groups.reduce((n, g) => n + g.count, 0);
    const out = [`${total} problem${total === 1 ? "" : "s"}${groups.length === total ? "" : ` of ${groups.length} kind${groups.length === 1 ? "" : "s"}`}, newest first.`];
    const width = String(Math.max(...groups.map((g) => g.count))).length;
    const pad = " ".repeat(width + 3);
    for (const g of groups) {
        out.push("");
        out.push(`${String(g.count).padStart(width)}×  ${g.source}${g.level ? " warning" : ""}  ${plain(g.message)}`);
        out.push(`${pad}${g.count > 1 ? `last ${when(g.last)} · first ${when(g.first)}` : when(g.last)} · ${plain(g.versions.join(", "))}`);
        const lines = (g.stack ?? "").split("\n").filter((l) => l.trim());
        for (const l of lines.slice(0, STACK_LINES)) out.push(`${pad}    ${plain(l.trim())}`);
        if (lines.length > STACK_LINES) out.push(`${pad}    … ${lines.length - STACK_LINES} more line${lines.length - STACK_LINES === 1 ? "" : "s"}`);
    }
    return out.join("\n");
}
