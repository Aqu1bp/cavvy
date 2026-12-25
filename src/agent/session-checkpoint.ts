// A session's checkpoint: what reading its file came to, kept so the next opening reads only what's new.

import { writeFileSync, renameSync, readSync, readFileSync, openSync, fstatSync, closeSync } from "fs";
import { randomBytes } from "crypto";
import { dirname, join, basename } from "path";
import { ensureDir } from "../config/paths";
import type { BackgroundTaskInfo } from "../backends/live/info";
import type { SuggestionRecord } from "./suggestions";
import type { PlanLink } from "../server/protocol/session";
import type { GoalRecord } from "./goal";
import type { AccountPlace } from "../providers/accounts";
import type { BackendSession, ParkedBackend } from "./session-threads";
import type { MessagesDigest } from "./history-digest";
import type { Message, Usage } from "../providers/types";
import type { ImportRecord, PresentedPlan, SessionMeta, TurnNotice } from "./session-lines";

/**
 * A session as read from its file up to `offset` (Session.read), kept beside it (state/<id>.json) so it's read from
 * there next time: a long session's file is mostly what its last compaction cleared, read and dropped each time it's
 * opened (40 MB of a 30,000-item session). Used only if the file is the one it was read from (its inode) and still
 * has, just before `offset`, the bytes it had then: it's only ever appended to.
 * The file is a line with the version and the checkpoint's checksum, then the checkpoint: one that isn't exactly what
 * was written isn't used, so nothing in it needs checking field by field.
 */
interface Checkpoint {
    offset: number;
    ino: number;
    /** The TAIL_BYTES before `offset`, base64. */
    tail: string;
    state: SessionState;
}

/** What a checkpoint keeps of a session (Session.toState). */
export interface SessionState {
    meta: SessionMeta;
    /** Its messages, or a digest of them in their place (Session.digest). */
    messages?: Message[];
    digest?: MessagesDigest;
    notices: TurnNotice[];
    backends: [string, BackendSession][];
    backendPlaces: [string, AccountPlace][];
    parked: ParkedBackend[];
    summary?: string;
    segments: number;
    lastCompactKept: boolean;
    model?: string;
    fastMode?: boolean;
    title?: string;
    workdir?: string;
    made?: { path: string; at: number }[];
    madeScanned?: boolean;
    goal?: GoalRecord;
    plans: PresentedPlan[];
    planLinks: PlanLink[];
    suggestions?: SuggestionRecord[];
    tagged?: string[];
    imported?: ImportRecord;
    cost: number;
    costUnknown: boolean;
    usageByModel: [string, { usage: Usage; cost: number; unknown?: boolean }][];
    backgroundTasks: [string, BackgroundTaskInfo][];
    heldReports?: [string, string][];
    /** As saved (JSON). */
    schedules: string;
    accounts: Record<string, string>;
    workedAt?: number;
}

const CHECKPOINT_VERSION = 6;

/** Lines that change its messages other than by adding one: read from a digest of them (Session.read), these can't be applied to it. */
export const CHANGES_MESSAGES = new Set<string>(["compact", "rewind", "withdraw", "imagesRefused"]);

/**
 * `after`: read this far past a session's checkpoint (or with none), it's written anew. `most`: and kept only if it's
 * at most this much of what it's read in place of. (Tests set them low to checkpoint short sessions.)
 */
export const checkpointing = { after: 1024 * 1024, most: 0.5 };

const CHECKPOINT_TAIL = 256;

export function checkpointFile(file: string): string {
    return join(dirname(file), "state", basename(file).replace(/\.jsonl$/, ".json"));
}

/** The bytes of `file` (open as `fd`) before `offset`, as a checkpoint keeps them. */
function tailBefore(fd: number, offset: number): string {
    const n = Math.min(CHECKPOINT_TAIL, offset);
    const b = Buffer.alloc(n);
    readSync(fd, b, 0, n, offset - n);
    return b.toString("base64");
}

/** The first line of a checkpoint whose JSON is `body`. */
const heading = (body: string) => `${CHECKPOINT_VERSION} ${Bun.hash.xxHash64(body).toString(16)}`;

export function readCheckpoint(file: string): Checkpoint | undefined {
    let cp: Checkpoint;
    try {
        const text = readFileSync(checkpointFile(file), "utf-8");
        const end = text.indexOf("\n");
        const body = text.slice(end + 1);
        if (text.slice(0, end) !== heading(body)) return undefined;
        cp = JSON.parse(body) as Checkpoint;
    } catch {
        return undefined;
    }
    let fd: number | undefined;
    try {
        fd = openSync(file, "r");
        const st = fstatSync(fd);
        if (st.ino !== cp.ino || st.size < cp.offset || tailBefore(fd, cp.offset) !== cp.tail) return undefined;
        return cp;
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** Whether it was written. */
export function writeCheckpoint(file: string, offset: number, state: SessionState): boolean {
    let fd: number | undefined;
    try {
        fd = openSync(file, "r");
        const cp: Checkpoint = { offset, ino: fstatSync(fd).ino, tail: tailBefore(fd, offset), state };
        const json = JSON.stringify(cp);
        // Kept only if it's read in place of much more (a session never compacted keeps all its messages: no saving).
        if (json.length > offset * checkpointing.most) return false;
        const out = checkpointFile(file);
        ensureDir(dirname(out));
        const tmp = `${out}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        writeFileSync(tmp, `${heading(json)}\n${json}`, { mode: 0o600 });
        renameSync(tmp, out);
        return true;
    } catch {
        // Read whole next time, as without it.
        return false;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}
