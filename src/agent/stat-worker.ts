// A worker thread that stats a repository's files for turn snapshots (stat-files.ts), so the server's own thread,
// which every session and the GUI's socket share, isn't spent on a hundred thousand syscalls a capture.
//
// It's sent a root and the lists of paths to look at (the tracked ones once per version of Git's index, kept here
// by id), and answers with each path's kind and stamp, in arrays handed over rather than copied.

import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, unlinkSync, watch, type FSWatcher, type Stats } from "fs";
import { randomBytes } from "crypto";
import { join, relative } from "path";
import { KIND, SHARED_AT, type StatRequest, type StatReply, type IndexRequest, type PathsRequest, type SharedIndexBytes } from "./stat-files";
import { LATE, scanIndex, scanPaths, type SharedIndex } from "./index-scan";

declare const self: Worker;

/**
 * Each folder's tracked list, the latest only (by id), for the latest few folders: a session's capture sends its list
 * once per version of the index. An empty one isn't kept: it's sent each time.
 */
const lists = new Map<string, { id: string; tracked: string[] }>();
const MAX_LISTS = 16;

const gone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

function stat(req: StatRequest): StatReply {
    if (req.tracked?.length) {
        lists.delete(req.root);
        lists.set(req.root, { id: req.trackedId, tracked: req.tracked });
        while (lists.size > MAX_LISTS) lists.delete(lists.keys().next().value!);
    }
    const kept = lists.get(req.root);
    const tracked = req.tracked && !req.tracked.length ? req.tracked : kept?.id === req.trackedId ? kept.tracked : undefined;
    if (!tracked) return { id: req.id, missing: true };
    const n = tracked.length + req.untracked.length;
    const kinds = new Uint8Array(n);
    const stamps = new Float64Array(n * 6);
    // Every folder on the way a real folder, not a link that could lead out of the repository.
    const folders = new Map<string, boolean>();
    const inside = (rel: string): boolean => {
        const i = rel.lastIndexOf("/");
        if (i < 0) return true;
        const dir = rel.slice(0, i);
        let ok = folders.get(dir);
        if (ok === undefined) {
            let st: Stats | undefined;
            try { st = lstatSync(`${req.root}/${dir}`, { throwIfNoEntry: false }); } catch (e) { if (!gone(e)) throw e; }
            ok = !!st?.isDirectory() && inside(dir);
            folders.set(dir, ok);
        }
        return ok;
    };
    for (let i = 0; i < n; i++) {
        const path = i < tracked.length ? tracked[i]! : req.untracked[i - tracked.length]!;
        let st: Stats | undefined;
        try {
            st = inside(path) ? lstatSync(`${req.root}/${path}`, { throwIfNoEntry: false }) : undefined;
        } catch (e) {
            kinds[i] = gone(e) ? KIND.missing : KIND.unreadable;
            continue;
        }
        if (!st) { kinds[i] = KIND.missing; continue; }
        kinds[i] = st.isFile() ? KIND.file : st.isSymbolicLink() ? KIND.link : st.isDirectory() ? KIND.dir : KIND.other;
        const o = i * 6;
        stamps[o] = st.dev;
        stamps[o + 1] = st.ino;
        stamps[o + 2] = st.mode;
        stamps[o + 3] = st.size;
        stamps[o + 4] = st.mtimeMs;
        stamps[o + 5] = st.ctimeMs;
    }
    return { id: req.id, kinds, stamps };
}

/**
 * Folder watches (folder-watch.ts), on a worker of their own: starting a recursive one walks every folder (seconds in
 * a big repository, on Linux), which the server's thread would otherwise spend. What each sees is sent in batches,
 * and everything seen before a `sync` is sent before its answer.
 */
type WatchRequest = { watch: "open"; wid: number; root: string; gitDir?: string } | { watch: "close"; wid: number } | { watch: "sync"; wid: number; seq: number; waitMs: number };
/**
 * A sync's marker: a file put in the folder's own Git dir, seen by its watch like any change, and after everything
 * changed before it (a watch's events come in order). Its event is the sync's answer, rather than a wait that may be
 * too short for a busy Mac's FSEvents. Gone again at once.
 */
const MARK = "cavvy-watch-sync-";
/**
 * A marker's name, not to be guessed: what runs in the folder can write in .git (a sandboxed command too), and mustn't
 * know where the next one goes.
 */
const markName = () => MARK + randomBytes(12).toString("hex");
/** Made only where nothing is, never through a link put there; false when it can't be. */
function putMark(dir: string, name: string): boolean {
    try {
        closeSync(openSync(join(dir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600));
        return true;
    } catch {
        return false;
    }
}
/** A marker's event not come by then: the watch isn't relied on (what it saw may be incomplete). */
const MARK_LIMIT_MS = 2000;
/**
 * On a Mac a watch's stream comes alive a moment after it's made, and what changes before then is never told: not
 * late, gone (measured on Bun 1.4.4: a write just after the watch is made is never reported in about one start in ten,
 * though the watch reports what comes after). A watch is ready once an event shows it's live: a marker's or, in a linked
 * worktree, its .git file's (touchLink). With neither to be had (a plain folder), this long after it's made.
 */
const LIVE_WAIT_MS = 250;
/** A marker written before the stream was live may never be told either: another this often until one is. */
const LIVE_RETRY_MS = 50;
/** The same for a linked worktree's .git file: most are live within 15 ms, and a session's first prompt waits for it. */
const LINK_RETRY_MS = 10;
type Watch = { watchers: FSWatcher[]; seen: (string | null)[]; markDir?: string; marks: Map<string, () => void>; linkSeen?: () => void };
/**
 * A linked worktree's .git is a file, with no folder in the watched one to put a marker in: given the mode it has
 * already, which a watch reports (measured on Bun 1.4.4), and which changes neither what's in it nor its time. Through
 * the file itself, opened as no link: what runs in the folder could put one there. False when it can't be.
 */
function touchLink(path: string): boolean {
    let fd: number | undefined;
    try {
        fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const st = fstatSync(fd);
        if (!st.isFile()) return false;
        fchmodSync(fd, st.mode & 0o7777);
        return true;
    } catch {
        return false;
    } finally {
        if (fd !== undefined) try { closeSync(fd); } catch {}
    }
}
const watches = new Map<number, Watch>();
let flushing: ReturnType<typeof setTimeout> | undefined;

function flushSeen(only?: number) {
    for (const [wid, w] of watches) {
        if ((only !== undefined && wid !== only) || !w.seen.length) continue;
        self.postMessage({ wid, seen: w.seen });
        w.seen = [];
    }
}

function onWatch(r: WatchRequest) {
    if (r.watch === "close") {
        for (const x of watches.get(r.wid)?.watchers ?? []) try { x.close(); } catch {}
        watches.delete(r.wid);
        return;
    }
    if (r.watch === "sync") {
        const w = watches.get(r.wid);
        const answer = (late = false) => {
            flushSeen(r.wid);
            self.postMessage({ wid: r.wid, synced: r.seq, ...(late ? { late: true } : {}) });
        };
        // No Git dir of its own to mark in (a linked worktree, a plain folder): as long as the server's thread would
        // have waited for events to arrive, and what's arrived by then goes first.
        if (!w?.markDir) return void setTimeout(answer, r.waitMs);
        const name = markName();
        const limit = setTimeout(() => {
            if (w.marks.delete(name)) answer(true);
            try { unlinkSync(join(w.markDir!, name)); } catch {}
        }, MARK_LIMIT_MS);
        w.marks.set(name, () => {
            clearTimeout(limit);
            try { unlinkSync(join(w.markDir!, name)); } catch {}
            answer();
        });
        if (!putMark(w.markDir, name)) {
            clearTimeout(limit);
            w.marks.delete(name);
            setTimeout(answer, r.waitMs);
        }
        return;
    }
    const w: Watch = { watchers: [], seen: [], marks: new Map() };
    try {
        if (lstatSync(join(r.root, ".git"), { throwIfNoEntry: false })?.isDirectory()) {
            w.markDir = join(r.root, ".git");
            // One a stopped process left (it ended between writing and removing it): gone, as it would have been.
            for (const f of readdirSync(w.markDir)) {
                if (!f.startsWith(MARK)) continue;
                const st = lstatSync(join(w.markDir, f), { throwIfNoEntry: false });
                if (st && Date.now() - st.mtimeMs > MARK_LIMIT_MS) try { unlinkSync(join(w.markDir, f)); } catch {}
            }
        }
    } catch {}
    watches.set(r.wid, w);
    const saw = (file: string | null) => {
        if (!watches.has(r.wid)) return;
        if (file === ".git") w.linkSeen?.();
        const mark = file?.startsWith(`.git/${MARK}`) ? file.slice(5) : undefined;
        if (mark !== undefined) {
            // Everything before it has been seen: the sync waiting on it is answered (its removal is let pass).
            w.marks.get(mark)?.();
            w.marks.delete(mark);
            return;
        }
        w.seen.push(file);
        flushing ??= setTimeout(() => {
            flushing = undefined;
            flushSeen();
        }, 20);
    };
    const failed = () => {
        for (const x of w.watchers) try { x.close(); } catch {}
        if (watches.delete(r.wid)) self.postMessage({ wid: r.wid, failed: true });
    };
    try {
        w.watchers.push(watch(r.root, { recursive: true }, (_event, file) => saw(file ? String(file) : null)));
        // A linked worktree's Git dir is elsewhere: its index and HEAD are what change there (sent as the folder's own).
        if (r.gitDir && relative(r.root, r.gitDir).startsWith("..")) w.watchers.push(watch(r.gitDir, (_event, file) => { if (String(file) === "index" || String(file) === "HEAD") saw(".git/index"); }));
        for (const x of w.watchers) x.on("error", failed);
    } catch {
        return failed();
    }
    const ready = () => {
        if (watches.has(r.wid)) self.postMessage({ wid: r.wid, ready: true });
    };
    if (process.platform !== "darwin") return ready();
    if (!w.markDir) {
        // Whatever says so, a touch or the time it takes at most, once.
        const waited = setTimeout(() => w.linkSeen?.(), LIVE_WAIT_MS);
        let retry: ReturnType<typeof setTimeout> | undefined;
        w.linkSeen = () => {
            w.linkSeen = undefined;
            clearTimeout(waited);
            clearTimeout(retry);
            ready();
        };
        const touch = () => {
            if (w.linkSeen && watches.has(r.wid) && touchLink(join(r.root, ".git"))) retry = setTimeout(touch, LINK_RETRY_MS);
        };
        return touch();
    }
    const started = Date.now(), names: string[] = [];
    let done = false;
    const finish = (then: () => void) => {
        if (done) return;
        done = true;
        for (const name of names) {
            w.marks.delete(name);
            try { unlinkSync(join(w.markDir!, name)); } catch {}
        }
        then();
    };
    const mark = () => {
        if (done || !watches.has(r.wid)) return;
        if (Date.now() - started > MARK_LIMIT_MS) return finish(failed);
        const name = markName();
        w.marks.set(name, () => finish(ready));
        if (!putMark(w.markDir!, name)) {
            w.marks.delete(name);
            return finish(() => setTimeout(ready, LIVE_WAIT_MS));
        }
        names.push(name);
        setTimeout(mark, LIVE_RETRY_MS);
    };
    mark();
}

/** The index read once for every part of a scan (stat-files.ts readShared): the first part waits, until `deadline`, for the others to be through with it. */
function sharedIndex(s: SharedIndexBytes, part: { k: number; n: number } | undefined, deadline: number | undefined): SharedIndex {
    const others = (part?.n ?? 1) - 1;
    const through = new Int32Array(s.sab, 0, 1);
    const until = deadline ?? Date.now() + 60_000;
    return {
        buf: Buffer.from(s.sab, SHARED_AT, s.length),
        mtimeMs: s.mtimeMs,
        othersDone: () => {
            for (;;) {
                const done = Atomics.load(through, 0);
                if (done >= others) return true;
                const left = until - Date.now();
                if (left <= 0) return false;
                Atomics.wait(through, 0, done, left);
            }
        },
    };
}

self.onmessage = (e: MessageEvent<StatRequest | IndexRequest | PathsRequest | WatchRequest>) => {
    if ("watch" in e.data) return onWatch(e.data);
    let reply: StatReply;
    const r = e.data;
    const shared = "indexFile" in r && !("paths" in r) ? r.shared : undefined;
    try {
        // Asked of a busy worker and nothing waits for it now: not done, so what's asked after it isn't held up too.
        if (r.deadline !== undefined && Date.now() >= r.deadline) throw new Error(LATE);
        reply = "paths" in r ? { id: r.id, paths: scanPaths(r.root, r.indexFile, r.hashBytes, r.paths, r.msExact) }
            : "indexFile" in r ? { id: r.id, scan: scanIndex(r.root, r.indexFile, r.hashBytes, r.untracked, r.msExact, r.part, r.deadline, shared && sharedIndex(shared, r.part, r.deadline)) } : stat(r);
    } catch (err) {
        reply = { id: e.data.id, error: String((err as Error)?.message ?? err) };
    } finally {
        // Through with the shared index, however it went: the first part may blank what this one read.
        if (shared && "part" in r && r.part && r.part.k !== 0) {
            const through = new Int32Array(shared.sab, 0, 1);
            Atomics.add(through, 0, 1);
            Atomics.notify(through, 0);
        }
    }
    // Handed over, not copied.
    self.postMessage(reply, { transfer: reply.kinds && reply.stamps ? [reply.kinds.buffer as ArrayBuffer, reply.stamps.buffer as ArrayBuffer] : [] });
};
