// One writer per session. Each process keeps its own copy of the history and
// appends to the file, so two processes on one session (the GUI and a
// terminal) would interleave their turns, and the one opening it second would
// answer the other's running tool calls as interrupted. `<file>.lock` names
// the process that has it open; one that has exited doesn't count.

import { writeSync, writeFileSync, unlinkSync, statSync, readFileSync, openSync, linkSync, closeSync } from "fs";
import { randomBytes } from "crypto";
import { APP_TITLE } from "../config/paths";

export class SessionInUseError extends Error {
    readonly code = "in_use";
    /** -1: a process that's claiming it right now. */
    constructor(
        readonly pid: number,
        lock: string,
    ) {
        // After a crash and a restart, an unrelated process can have the pid it names.
        super(`This session is open in another ${APP_TITLE} process${pid > 0 ? ` (pid ${pid})` : ""}, in the app or a terminal. Close it there first.${pid > 0 ? ` If none is running, delete ${lock}.` : ""}`);
    }
}

/** Files this process has claimed, with how many Session objects hold each (an unloading one can overlap the next). */
export const held = new Map<string, number>();

let releaseOnExit = false;

const lockOf = (file: string) => `${file}.lock`;

function lockPid(file: string): number | undefined {
    return pidIn(lockOf(file));
}

function pidIn(lock: string): number | undefined {
    try {
        return pidOf(readFileSync(lock, "utf-8"));
    } catch {
        return undefined;
    }
}

export function pidOf(body: string): number | undefined {
    try {
        const pid = Number((JSON.parse(body) as { pid?: unknown }).pid);
        return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
        return undefined;
    }
}

export function running(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
    }
}

/** The other running process that has this session open, if any. */
export function sessionHolder(file: string): number | undefined {
    return lockHolder(lockOf(file));
}

export function lockHolder(lock: string): number | undefined {
    let body: string;
    try {
        body = readFileSync(lock, "utf-8");
    } catch {
        return undefined;
    }
    return holderIn(lock, body);
}

/** Who holds a lock that reads `body`: a running process, -1 for one still being written, or undefined when it's stale. */
function holderIn(lock: string, body: string): number | undefined {
    const pid = pidOf(body);
    if (pid !== undefined && pid !== process.pid && running(pid)) return pid;
    // Just created and not written yet (where there are no hard links, the other process is between two calls).
    if (pid === undefined) {
        try {
            if (Date.now() - statSync(lock).mtimeMs < 2000) return -1;
        } catch {
            // gone meanwhile
        }
    }
    return undefined;
}

/** Claim the session for this process, or throw SessionInUseError. Without a lock (a read-only folder) it carries on, as persistence does. */
export function hold(file: string) {
    const n = held.get(file);
    if (n) {
        held.set(file, n + 1);
        return;
    }
    const lock = lockOf(file);
    for (let attempt = 0; attempt < 3; attempt++) {
        let made: boolean;
        try {
            made = createLock(lock);
        } catch {
            return;
        }
        if (made) {
            held.set(file, 1);
            if (!releaseOnExit) {
                releaseOnExit = true;
                process.on("exit", () => {
                    for (const f of [...held.keys()]) unlock(f);
                    held.clear();
                });
            }
            return;
        }
        const pid = sessionHolder(file);
        if (pid) throw new SessionInUseError(pid, lock);
        // Can't be removed (a read-only folder): nothing can be written here either.
        if (!takeOver(lock)) return;
    }
    throw new SessionInUseError(-1, lock);
}

/**
 * Create the lock, already holding this process's pid (so no other process
 * sees it empty); false if there's one. Throws when there can't be one here.
 */
function createLock(lock: string): boolean {
    const body = JSON.stringify({ pid: process.pid, at: Date.now() });
    const tmp = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
        writeFileSync(tmp, body, { flag: "wx", mode: 0o600 });
    } catch {
        return createLockInPlace(lock, body);
    }
    try {
        linkSync(tmp, lock);
        return true;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        // No hard links on this file system.
        return createLockInPlace(lock, body);
    } finally {
        try {
            unlinkSync(tmp);
        } catch {
            // already gone
        }
    }
}

function createLockInPlace(lock: string, body: string): boolean {
    let fd: number;
    try {
        fd = openSync(lock, "wx", 0o600);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e;
    }
    try {
        writeSync(fd, body);
    } finally {
        closeSync(fd);
    }
    return true;
}

/**
 * Remove a lock left by a process that's gone. Two processes can find the
 * same stale lock, and by the time the second removes it the first may have
 * made its own: so it's removed only while holding `<lock>.takeover`, after
 * checking it again. True to try again (the next attempt sees who has it);
 * false if it can't be removed.
 */
export function takeOver(lock: string): boolean {
    const guard = `${lock}.takeover`;
    let fd: number;
    try {
        fd = openSync(guard, "wx", 0o600);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
        // Another process is taking it over. One that crashed doing so left this behind.
        try {
            if (Date.now() - statSync(guard).mtimeMs > 10_000) unlinkSync(guard);
        } catch {
            // gone meanwhile
        }
        return true;
    }
    try {
        // Read once: a stale lock stays as read until it's removed here, but
        // one already gone can be made again at any moment (and mustn't be removed).
        const body = readFileSync(lock, "utf-8");
        if (holderIn(lock, body) === undefined) unlinkSync(lock);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ENOENT";
    } finally {
        closeSync(fd);
        try {
            unlinkSync(guard);
        } catch {
            // already gone
        }
    }
}

/**
 * Claim a session's file without reading it (deleting one): throws
 * SessionInUseError while another process has it. Unlike opening one, it
 * doesn't carry on without the lock.
 */
export function holdSession(file: string) {
    hold(file);
    if (!held.has(file)) throw new Error(`Couldn't take ${lockOf(file)}, so the session was left alone.`);
}

export function releaseSession(file: string) {
    letGo(file);
}

export function letGo(file: string) {
    const n = held.get(file);
    if (!n) return;
    if (n > 1) {
        held.set(file, n - 1);
        return;
    }
    held.delete(file);
    unlock(file);
}

export function unlock(file: string) {
    try {
        if (lockPid(file) === process.pid) unlinkSync(lockOf(file));
    } catch {
        // already gone
    }
}
