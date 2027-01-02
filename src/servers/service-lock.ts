// One process per service, including across a crash or a reboot.
import { closeSync, openSync, readFileSync, statSync, unlinkSync } from "fs";
import { holdSession, SessionInUseError } from "../agent/session";
import { childEnv } from "../util/env";

/** When a process started, in whatever form the system has: only ever compared with itself. */
export function processStart(pid: number): string | undefined {
    try {
        if (process.platform === "linux") {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
            // "pid (name) state …": the name may hold spaces and brackets, so count from the last ")". Start time is field 22.
            return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || undefined;
        }
        const r = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: childEnv() });
        return (r.exitCode === 0 && r.stdout.toString().trim()) || undefined;
    } catch {
        return undefined;
    }
}

function readState(file: string): { pid: number; start?: string } | undefined {
    try {
        const s = JSON.parse(readFileSync(file, "utf-8")) as { pid: number; start?: string };
        return typeof s.pid === "number" ? s : undefined;
    } catch {
        return undefined;
    }
}

/** The pid is the process the state file describes, not some other program that has its number now. */
function isOwner(file: string, pid: number): boolean {
    const s = readState(file);
    return s?.pid === pid && s.start !== undefined && processStart(pid) === s.start;
}

/**
 * Makes this process the service here, or says which process already is
 * (-1: one that's claiming it this moment and never finished).
 *
 * A lock can name a process that's running and isn't the service: the service
 * died without letting go (the machine lost power, it was killed), and after
 * a reboot some other program has its pid. The session lock this builds on
 * only gives way to a pid that's gone, so that lock is removed here, under the
 * same guard file that keeps two starters from each removing the other's.
 */
export function claimService(target: string, state: string): number | undefined {
    const lock = `${target}.lock`;
    for (let attempt = 0; attempt < 6; attempt++) {
        try {
            holdSession(target);
            return undefined;
        } catch (e) {
            if (!(e instanceof SessionInUseError)) throw e;
            // Another is claiming it this moment.
            if (e.pid < 0) {
                Bun.sleepSync(400);
                continue;
            }
            if (isOwner(state, e.pid)) return e.pid;
            // One that's only just started hasn't written what it is yet.
            if (attempt < 2) {
                Bun.sleepSync(400);
                continue;
            }
            removeForeignLock(lock, state, e.pid);
        }
    }
    return -1;
}

/** Removes the lock if it still names `pid` and that still isn't the service. */
function removeForeignLock(lock: string, state: string, pid: number) {
    const guard = `${lock}.takeover`;
    let fd: number;
    try {
        fd = openSync(guard, "wx", 0o600);
    } catch {
        // Another starter is at it; one that crashed doing so left this behind.
        try {
            if (Date.now() - statSync(guard).mtimeMs > 10_000) unlinkSync(guard);
        } catch {
            // gone meanwhile
        }
        return;
    }
    try {
        const named = Number((JSON.parse(readFileSync(lock, "utf-8")) as { pid?: unknown }).pid);
        if (named === pid && !isOwner(state, pid)) unlinkSync(lock);
    } catch {
        // gone, or not a lock: the next attempt sees what's there
    } finally {
        closeSync(fd);
        try {
            unlinkSync(guard);
        } catch {
            // already gone
        }
    }
}
