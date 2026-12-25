// Finding and listing sessions: a project's, everyone's, by id.

import { statSync, readSync, openSync, closeSync, existsSync, readdirSync } from "fs";
import { resolve, join } from "path";
import { sessionWriteCount, writtenAfter } from "./session-writes";
import { sessionHolder } from "./session-lock";
import { projectStateDir, paths } from "../config/paths";
import { savedLine } from "./session-lines";
import { CHUNK_BYTES, PREFIX_BYTES, sessionHead, saveSessionHeads, type SessionHead } from "./session-heads";

export interface SessionSummary {
    id: string;
    file: string;
    cwd: string;
    createdAt: number;
    updatedAt: number;
    title: string;
    messages: number;
    model?: string;
    /** Its last turn didn't finish: stopped, or cut off (Cavvy quit or stopped while it worked). */
    stopped?: true;
    /** SessionMeta.from. */
    from?: string;
}

export interface CliLink {
    provider: string;
    id: string;
    /** Imported from it, ran on it, or one of its sub-agents ran on it. */
    kind: "import" | "backend" | "subagent";
}

/**
 * The Claude Code and Codex sessions a session file is tied to: the one it was
 * imported from, every backend session it ran on (an id can change when a
 * resume fails), and the ones its sub-agents ran on. Only those records are parsed; other lines are skipped as
 * they stream past.
 */
export function cliLinks(file: string): CliLink[] {
    const out: CliLink[] = [];
    const fd = openSync(file, "r");
    try {
        const chunk = Buffer.alloc(CHUNK_BYTES);
        let parts: Buffer[] = [];
        let len = 0;
        let wanted: boolean | undefined;
        for (let pos = 0, n: number; (n = readSync(fd, chunk, 0, chunk.length, pos)) > 0; pos += n) {
            const c = chunk.subarray(0, n);
            for (let start = 0; start < n; ) {
                const nl = c.indexOf(10, start);
                const piece = c.subarray(start, nl < 0 ? n : nl);
                if (wanted !== false) {
                    parts.push(Buffer.from(piece));
                    len += piece.length;
                    if (len >= PREFIX_BYTES || nl >= 0) {
                        const prefix = Buffer.concat(parts).subarray(0, PREFIX_BYTES).toString("latin1");
                        wanted = /^\{"t":"(import|backend|subagent)"/.test(prefix) && len < 64 * 1024;
                        if (!wanted) parts = [];
                    }
                }
                if (nl < 0) break;
                if (wanted) {
                    const l = savedLine(Buffer.concat(parts).toString("utf-8"));
                    if (l) {
                        if (l.t === "import" && !l.inherited) out.push({ provider: l.source, id: l.id, kind: "import" });
                        else if (l.t === "backend" && !l.fork && typeof l.provider === "string" && typeof l.id === "string" && l.id) out.push({ provider: l.provider, id: l.id, kind: "backend" });
                        else if (l.t === "subagent" && typeof l.provider === "string" && typeof l.id === "string" && l.id) out.push({ provider: l.provider, id: l.id, kind: "subagent" });
                    }
                }
                parts = [];
                len = 0;
                wanted = undefined;
                start = nl + 1;
            }
        }
    } finally {
        closeSync(fd);
    }
    return out;
}

/** Different paths can share a sessions folder (foo-bar and foo.bar); the session records its own. */
function sameProject(head: SessionHead, cwd: string): boolean {
    return head.cwd === undefined || resolve(head.cwd) === resolve(cwd);
}

export function listSessions(cwd: string, limit = 50): SessionSummary[] {
    const dir = projectStateDir(cwd);
    if (!existsSync(dir)) return [];
    const files: { f: string; file: string; mtimeMs: number; createdAt: number }[] = [];
    for (const f of readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        const file = join(dir, f);
        try {
            const st = statSync(file);
            files.push({ f, file, mtimeMs: st.mtimeMs, createdAt: st.birthtimeMs || st.ctimeMs });
        } catch {
            // vanished or unreadable
        }
    }
    const out = newestByWork(files, limit, ({ f, file, mtimeMs, createdAt }) => {
        const head = sessionHead(file);
        if (!head.count || !sameProject(head, cwd)) return;
        return {
            id: f.replace(/\.jsonl$/, ""),
            file,
            cwd,
            createdAt,
            updatedAt: workTime(head, mtimeMs),
            title: (head.title ?? head.first ?? "(untitled)").replace(/\s+/g, " ").trim().slice(0, 120),
            messages: head.count,
            model: head.model,
            ...(head.last === "stopped" || head.last === "open" ? { stopped: true as const } : {}),
        };
    });
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    saveSessionHeads();
    return out.slice(0, limit);
}

/** A session file's title (its first prompt if it has none), folder and project (SessionMeta.from), without loading it: a trashed one's, say. */
export function sessionLabel(file: string): { title: string; cwd?: string; from?: string } {
    const head = sessionHead(file);
    return { title: (head.title ?? head.first ?? "(untitled)").replace(/\s+/g, " ").trim().slice(0, 120), cwd: head.cwd, from: head.from };
}

/** The folder a session file records, without loading it. */
export function sessionFolder(file: string): string | undefined {
    try {
        return sessionHead(file).cwd;
    } catch {
        return undefined;
    }
}

/** The folders of sessions another running process has open: all of them, however old (a session takes its lock with its first message). */
export function heldSessionFolders(): string[] {
    const root = paths.projectsDir();
    const out: string[] = [];
    let dirs: string[] = [];
    try {
        dirs = readdirSync(root);
    } catch {
        return out;
    }
    for (const d of dirs) {
        let names: string[];
        try {
            names = readdirSync(join(root, d));
        } catch {
            continue;
        }
        for (const f of names) {
            if (!f.endsWith(".jsonl.lock")) continue;
            const file = join(root, d, f.slice(0, -".lock".length));
            if (sessionHolder(file) === undefined) continue;
            try {
                const cwd = sessionHead(file).cwd;
                if (cwd) out.push(cwd);
            } catch {
                // vanished or unreadable
            }
        }
    }
    return out;
}

/**
 * Sessions from every project, newest first (the GUI's sidebar). Each
 * session records its own folder, so the lossy folder names under
 * ~/.cavvy/projects/ don't matter. Only the newest `limit` files are read.
 */
/**
 * `match`: only sessions it accepts are listed, and their files are read newest first until `limit` match (or
 * `maxRead` files are read): a search reads no more than it needs.
 */
export function listAllSessions(limit = 200, o: { match?: (s: SessionSummary) => boolean; maxRead?: number; capped?: () => void } = {}): SessionSummary[] {
    const root = paths.projectsDir();
    if (!existsSync(root)) return [];
    const files = sessionFiles(root);
    if (!files) return [];
    const out = newestByWork(files.slice(), limit, ({ f, file, mtimeMs, createdAt }) => {
        const head = sessionHead(file);
        if (!head.count || !head.cwd) return;
        const s: SessionSummary = {
            id: f.replace(/\.jsonl$/, ""),
            file,
            cwd: head.cwd,
            createdAt,
            updatedAt: workTime(head, mtimeMs),
            title: (head.title ?? head.first ?? "(untitled)").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/\s+/g, " ").trim().slice(0, 120),
            messages: head.count,
            model: head.model,
            ...(head.last === "stopped" || head.last === "open" ? { stopped: true as const } : {}),
            ...(head.from ? { from: head.from } : {}),
        };
        return !o.match || o.match(s) ? s : undefined;
    }, o.maxRead, o.capped);
    saveSessionHeads();
    return out;
}

type ListedFile = { f: string; file: string; mtimeMs: number; size: number; createdAt: number };

/** Every session file as last listed whole, newest first, with each project folder's mtime then and when. */
let listedFiles: { root: string; files: ListedFile[]; folders: Map<string, number>; at: number; writes: number } | undefined;

/**
 * Listed whole more than this long ago, it's listed whole again after the call, for the next. Until then, only the
 * newest RELISTED_RECENT files are looked at again (what's being written to is among them; a file put in or taken out
 * changes its folder's mtime). Statted whole at each call, 10,000 sessions held the server 22-34 ms each time a window
 * opened or the sidebar was listed (measured): as long as history grows.
 */
const RELIST_MS = 1000;

const RELISTED_RECENT = 64;

let relistTimer: ReturnType<typeof setTimeout> | undefined;

const folderTime = (dir: string) => {
    try {
        return statSync(dir).mtimeMs;
    } catch {
        return -1;
    }
};

/** The session files under `root`, newest first (undefined: it couldn't be read). */
export function sessionFiles(root: string): ListedFile[] | undefined {
    let dirs: string[];
    try {
        dirs = readdirSync(root);
    } catch {
        return undefined;
    }
    const was = listedFiles;
    if (was && was.root === root && dirs.length === was.folders.size && dirs.every((d) => was.folders.get(d) === folderTime(join(root, d)))) {
        if (performance.now() - was.at >= RELIST_MS && !relistTimer) {
            relistStarted = performance.now();
            relistTimer = setTimeout(() => {
                void listWholeLater(root).finally(() => (relistTimer = undefined));
            }, 0);
            relistTimer.unref?.();
        }
        let changed = false;
        // Those this process wrote to since too, wherever they were (one far down, reopened and written to, is the
        // newest now). Another process's write is seen by the next whole listing, at most RELIST_MS on.
        const writes = sessionWriteCount();
        const written = writtenAfter(was.writes);
        was.writes = writes;
        const files = was.files.map((x, i): ListedFile | undefined => {
            if (i >= RELISTED_RECENT && !written?.has(x.file)) return x;
            try {
                const st = statSync(x.file);
                if (st.mtimeMs === x.mtimeMs && st.size === x.size) return x;
                changed = true;
                return st.isFile() ? { ...x, mtimeMs: st.mtimeMs, size: st.size } : undefined;
            } catch {
                changed = true;
                return undefined;
            }
        });
        if (changed) listedFiles = { ...was, files: files.filter((x): x is ListedFile => x !== undefined).sort((a, b) => b.mtimeMs - a.mtimeMs) };
        return listedFiles!.files;
    }
    return listWhole(root, dirs);
}

/** As listWhole, letting the server's other work run every RELIST_SLICE files (what's listed is the same). */
const RELIST_SLICE = 500;

async function listWholeLater(root: string): Promise<void> {
    const writes = sessionWriteCount();
    let dirs: string[];
    try {
        dirs = readdirSync(root);
    } catch {
        return;
    }
    const files: ListedFile[] = [];
    const folders = new Map<string, number>();
    let since = 0;
    for (const d of dirs) {
        const dir = join(root, d);
        folders.set(d, folderTime(dir));
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            continue;
        }
        for (const f of names) {
            if (!f.endsWith(".jsonl")) continue;
            if (++since >= RELIST_SLICE) {
                since = 0;
                await new Promise((r) => setImmediate(r));
            }
            const file = join(dir, f);
            try {
                const st = statSync(file);
                if (st.isFile()) files.push({ f, file, mtimeMs: st.mtimeMs, size: st.size, createdAt: st.birthtimeMs || st.ctimeMs });
            } catch {
                // vanished or unreadable
            }
        }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // Listed whole meanwhile (a folder changed, say): that's the newer.
    if (listedFiles && listedFiles.root === root && listedFiles.at > relistStarted) return;
    listedFiles = { root, files, folders, at: performance.now(), writes };
}

let relistStarted = 0;

function listWhole(root: string, dirs: string[]): ListedFile[] {
    const writes = sessionWriteCount();
    const files: ListedFile[] = [];
    const folders = new Map<string, number>();
    for (const d of dirs) {
        const dir = join(root, d);
        folders.set(d, folderTime(dir));
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            continue;
        }
        for (const f of names) {
            if (!f.endsWith(".jsonl")) continue;
            const file = join(dir, f);
            try {
                const st = statSync(file);
                if (st.isFile()) files.push({ f, file, mtimeMs: st.mtimeMs, size: st.size, createdAt: st.birthtimeMs || st.ctimeMs });
            } catch {
                // vanished or unreadable
            }
        }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    listedFiles = { root, files, folders, at: performance.now(), writes };
    return files;
}

/** When it last worked: never after its file was last written (a clock set back since), so newestByWork can stop early. */
function workTime(head: SessionHead, mtimeMs: number): number {
    return Math.min(head.workedAt ?? mtimeMs, mtimeMs);
}

/**
 * The `limit` sessions that worked last, newest first. A file is never older than its last worked line, so files are
 * read newest first, and only until the rest can't be among them: as few as are listed when nothing but work wrote.
 */
export function newestByWork<F extends { mtimeMs: number }>(files: F[], limit: number, summary: (f: F) => SessionSummary | undefined, maxRead = Infinity, capped?: () => void): SessionSummary[] {
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const out: SessionSummary[] = [];
    const byWork = (a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt;
    let read = 0;
    for (const f of files) {
        // A filtered listing that finds few: it stops after reading so many, newest first.
        if (++read > maxRead) {
            if (out.length < limit) capped?.();
            break;
        }
        if (out.length >= limit) {
            out.sort(byWork).length = limit;
            if (limit === 0 || f.mtimeMs < out[limit - 1]!.updatedAt) break;
        }
        try {
            const s = summary(f);
            if (s) out.push(s);
        } catch {
            // skip unreadable files
        }
    }
    return out.sort(byWork).slice(0, limit);
}

/** A session file by id, in any project (ids are unique: timestamp and random suffix). */
export function findSessionAnywhere(id: string): string | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const root = paths.projectsDir();
    let dirs: string[] = [];
    try {
        dirs = readdirSync(root);
    } catch {
        return undefined;
    }
    for (const d of dirs) {
        const file = join(root, d, `${id}.jsonl`);
        if (existsSync(file)) return file;
    }
    return undefined;
}

export function findSession(cwd: string, idOrPrefix: string): string | undefined {
    if (/^[A-Za-z0-9_-]+$/.test(idOrPrefix)) {
        const exact = join(projectStateDir(cwd), `${idOrPrefix}.jsonl`);
        try {
            const head = existsSync(exact) ? sessionHead(exact) : undefined;
            if (head?.count && sameProject(head, cwd)) return exact;
        } catch {
            // fall back to the listing
        }
    }
    const all = listSessions(cwd, 1000);
    return all.find((s) => s.id === idOrPrefix)?.file ?? all.find((s) => s.id.startsWith(idOrPrefix))?.file;
}
