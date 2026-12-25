// Claude Code's /goal, as its session transcript records it. In -p mode Claude Code reports
// its goal as it goes (active_goal) only in its own remote sessions (CLAUDE_CODE_REMOTE, checked
// with 2.1.305), so Cavvy reads the goal_status entries Claude Code writes to the
// transcript instead, the ones its own --resume restores the goal from:
//   set        { sentinel: true, met: false, condition }
//   not met    { met: false, condition, reason }
//   met        { met: true, condition, reason, iterations, durationMs, tokens }
//   impossible { met: false, failed: true, condition, reason, iterations, ... }
//   cleared    { sentinel: true, met: true, condition }
// Read-only, like src/server/cli-sessions.ts: the file is only ever opened for reading.

import { closeSync, fstatSync, openSync, readdirSync, readSync, realpathSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import type { NativeGoal } from "../agent/goal";
import { redact } from "../util/redact";

/** At most this much of a transcript is read when it's first found (a long resumed session): its newest part. */
const FIRST_READ = 16 * 1024 * 1024;
const MARK = Buffer.from('"goal_status"');

/** How far each transcript has been read, and where its goal stood there: the next turn goes on from it. */
const readSoFar = new Map<string, { offset: number; goal: NativeGoal | null }>();

/** <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<folder>/<session>.jsonl, if it's there yet. */
export function claudeTranscriptFile(configDir: string | undefined, cwd: string, sessionId: string): string | undefined {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return undefined;
    const projects = join(configDir ? resolve(configDir) : join(homedir(), ".claude"), "projects");
    const names = new Set([folderName(resolve(cwd))]);
    try {
        names.add(folderName(realpathSync(cwd)));
    } catch {
        // gone: its given path only
    }
    let all: string[];
    try {
        all = readdirSync(projects);
    } catch {
        return undefined;
    }
    for (const dir of all) {
        // Cut to 200 characters plus a hash when longer.
        if (![...names].some((n) => dir === n || (n.length > 200 && dir.startsWith(n.slice(0, 200))))) continue;
        const file = join(projects, dir, `${sessionId}.jsonl`);
        try {
            const fd = openSync(file, "r");
            closeSync(fd);
            return file;
        } catch {
            // not in this one
        }
    }
    return undefined;
}

const folderName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

/**
 * Follows one turn's transcript. What was there before the turn began (a resumed session's) is where the goal
 * stood, reported once if it's still set (Claude Code carries it on), or if the last turn's watch knew one and it
 * has ended or been cleared since (#4: /goal clear writes its entry in the moment before the turn's init is read, so
 * it predates the watch); what's written since is reported as it comes.
 */
export class ClaudeGoalWatch {
    private file?: string;
    private offset = 0;
    private goal: NativeGoal | null = null;
    /** What was before the turn changed the goal, and hasn't been reported yet. */
    private unreported = false;
    /** The goal as the last entry read left it, ended or not (`goal` drops one that ended). */
    private last: NativeGoal | null = null;
    /** What the last turn's watch reported for this transcript: a goal it knew that is gone now is news. */
    private known: NativeGoal | null = null;

    constructor(
        private locate: () => string | undefined,
        /** When the turn began, ms: entries older than this are where it stood. */
        private since: number,
        private report: (g: NativeGoal | null) => void,
    ) {}

    /** Whether the transcript has been found (until it is, Claude Code's own active_goal reports are used). */
    get found(): boolean {
        return this.file !== undefined;
    }

    poll() {
        if (!this.file) {
            this.file = this.locate();
            if (!this.file) return;
            // Read before (an earlier turn): on from there, with where the goal stood then.
            const known = readSoFar.get(this.file);
            if (known) {
                this.offset = known.offset;
                this.goal = known.goal;
                this.known = known.goal;
                this.unreported = Boolean(known.goal);
            }
        }
        // Never fatal: the transcript is Claude Code's, and the goal tab can do without it.
        let lines: string[];
        try {
            lines = this.read(this.file);
        } catch {
            return;
        }
        for (const line of lines) this.entry(line);
        readSoFar.set(this.file, { offset: this.offset, goal: this.goal });
        this.flush();
    }

    /** The goal entries written since the last read, whole lines only (a line still being written waits for the next). */
    private read(file: string): string[] {
        const fd = openSync(file, "r");
        try {
            const size = fstatSync(fd).size;
            if (size < this.offset) {
                // Rewritten: read again from the start.
                this.offset = 0;
                this.goal = null;
            }
            if (this.offset === 0 && size > FIRST_READ) this.offset = size - FIRST_READ;
            const buf = Buffer.alloc(size - this.offset);
            let read = 0;
            while (read < buf.length) {
                const n = readSync(fd, buf, read, buf.length - read, this.offset + read);
                if (n <= 0) break;
                read += n;
            }
            const end = buf.subarray(0, read).lastIndexOf(0x0a);
            if (end < 0) return [];
            this.offset += end + 1;
            // Only the lines with a goal entry are decoded (a resumed session's backlog can be megabytes).
            const out: string[] = [];
            for (let at = buf.indexOf(MARK); at >= 0 && at < end; at = buf.indexOf(MARK, at + 1)) {
                const from = buf.lastIndexOf(0x0a, at) + 1;
                const to = buf.indexOf(0x0a, at);
                out.push(buf.subarray(from, to).toString("utf8"));
                at = to;
            }
            return out;
        } finally {
            closeSync(fd);
        }
    }

    private entry(line: string) {
        let e: any;
        try {
            e = JSON.parse(line);
        } catch {
            return;
        }
        const a = e?.type === "attachment" ? e.attachment : undefined;
        if (a?.type !== "goal_status" || typeof a.condition !== "string" || !a.condition.trim()) return;
        const at = Date.parse(e.timestamp);
        const live = !(at < this.since);
        if (live) this.flush();
        const reason = typeof a.reason === "string" && a.reason.trim() ? redact(a.reason) : undefined;
        const turns = typeof a.iterations === "number" ? a.iterations : undefined;
        const same = this.goal?.condition === a.condition ? this.goal : undefined;
        const base = { provider: "claude-code" as const, condition: a.condition, since: same?.since ?? (Number.isFinite(at) ? at : Date.now()) };
        // Anything but its own true says nothing ended.
        const [sentinel, failed, met] = [a.sentinel === true, a.failed === true, a.met === true];
        let next: NativeGoal | null;
        if (sentinel) next = met ? null : { ...base, status: "active", turns: 0 };
        else if (failed) next = { ...base, status: "failed", turns: turns ?? (same?.turns ?? 0) + 1, ...(reason ? { lastReason: reason } : {}) };
        else if (met) next = { ...base, status: "complete", turns: turns ?? (same?.turns ?? 0) + 1, ...(reason ? { lastReason: reason } : {}) };
        else next = { ...base, status: "active", turns: (same?.turns ?? 0) + 1, ...(reason ? { lastReason: reason } : {}) };
        if (live) this.report(next);
        else this.unreported = true;
        this.last = next;
        // Met or judged impossible: Claude Code has dropped it.
        this.goal = next && (next.status === "complete" || next.status === "failed") ? null : next;
    }

    /** Where the goal stood before the turn, once: a goal still set is news, and so is how one the last turn knew ended. */
    private flush() {
        if (!this.unreported) return;
        this.unreported = false;
        if (this.goal) this.report(this.goal);
        else if (this.known) this.report(this.last);
        this.known = this.goal;
    }
}

/** Claude Code's `active_goal` value (its /goal, set or with a new verdict; null once it's cleared or met). */
export function claudeGoal(v: unknown): NativeGoal | null {
    if (!v || typeof v !== "object") return null;
    const g = v as { condition?: unknown; iterations?: unknown; set_at?: unknown; last_reason?: unknown };
    if (typeof g.condition !== "string" || !g.condition.trim()) return null;
    const at = typeof g.set_at === "number" && g.set_at > 0 ? (g.set_at < 1e12 ? g.set_at * 1000 : g.set_at) : Date.now();
    return {
        provider: "claude-code",
        condition: g.condition,
        status: "active",
        since: at,
        ...(typeof g.iterations === "number" ? { turns: g.iterations } : {}),
        ...(typeof g.last_reason === "string" && g.last_reason.trim() ? { lastReason: redact(g.last_reason) } : {}),
    };
}
