// Reading a folder's state into git objects as a turn begins and ends: whole, or only where something may have been written.

import { constants, lstatSync, readdirSync, readlinkSync, type Stats } from "fs";
import { chmod, lstat, mkdir, open, readlink, rm, writeFile } from "fs/promises";
import { dirname, join, resolve } from "path";
import { randomBytes } from "crypto";
import { MAX_SNAPSHOT_BYTES } from "./checkpoints";
import { blobId, git, readRegular, readRegularSync, statusGuard, type Entry } from "../git/changes";
import { insideRoot, nearby, type Worktree } from "./turn-places";
import { redact } from "../util/redact";
import { cleanBlob, cleanBlobMs, modeOf, msTimesExact, parseIndex, type GitIndex } from "./git-index";
import { Pace } from "../util/pace";
import { KIND, scanIndexFiles, scanIndexPaths, statFiles } from "./stat-files";
import type { Differs, IndexScan, PathState } from "./index-scan";
import { acquireWatch, releaseWatch, type FolderWatch } from "./folder-watch";
import { parseTree } from "./tree-edit";
import type { TurnCapture } from "./turn-record";
import { type SnapshotRepository, type Located, NESTED, OID, safePath, pathMap, stampAt, worktreeListOf, commonDirOf, objectsOf, alternates } from "./snapshot-paths";
import { type SnapshotStore, AT_ONCE_BYTES } from "./snapshot-store";

export interface CaptureOptions {
    budgetMs?: number;
    maxStoreBytes?: number;
    /** NARROW_FROM_MS, for tests. */
    narrowFromMs?: number;
    /** How long a turn waits for a capture, which goes on past it (capture): for tests. */
    turnBudgetMs?: number;
    /** STATUS_FROM_ENTRIES, for tests. */
    statusFromEntries?: number;
    /** STOP_WAIT_MS, for tests. */
    stopWaitMs?: number;
    /** The folder's watch isn't taken as up until this settles too: for tests. */
    holdWatch?: Promise<void>;
}

/** Files read at once for a capture: much faster than one by one, and little to hold in memory. */
const READ_AT_ONCE = 8;
/**
 * A submodule's folder with nothing in it (never fetched here): there are no contents to leave out, so it isn't said to
 * be. Git makes and removes such a folder as a merge or a branch switch brings the submodule in or takes it away, and
 * that would otherwise count as a file the turn changed.
 */
function hollow(dir: string): boolean {
    try {
        return readdirSync(dir).length === 0;
    } catch {
        return false;
    }
}

/** How long a turn's end capture may take (a start has 2 s: the model waits on it). */
export const END_BUDGET_MS = 10_000;
/**
 * How long a whole capture may go on after the turn it was taken for stopped waiting (capture). Long: with many
 * sessions on a busy machine, each one's first waits its turn behind the others' on the stat worker, and one that gave
 * up would only be started again by the next turn.
 */
const WHOLE_BUDGET_MS = 10 * 60_000;
/** Git's index has this many entries at least: a capture that can't look only at what changed asks `git status` (captureFromStatus). */
const STATUS_FROM_ENTRIES = 5000;
/** How long a capture waits for such a whole capture still going before it's taken as out of time. */
const WHOLE_WAIT_MS = 100;

/** Whether `work` settles before `deadline` (it goes on either way). */
export async function settlesBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now()))));
    try {
        return await Promise.race([work.then(() => true, () => true), late]);
    } finally {
        clearTimeout(timer);
    }
}
/**
 * A capture looks only at what the folder's watch saw change (captureNarrowed) where the last whole one took this long
 * (ms): below it, looking at everything costs less than waiting for the watch's events.
 */
const NARROW_FROM_MS = 60;
/**
 * Captures in a row that look only at what changed, and for how long (ms), before one looks at everything again: a
 * watch that missed something (it says so when it can tell, and everything is looked at then) isn't relied on for long.
 */
const NARROW_MAX = 32;
const NARROW_FULL_EVERY_MS = 10 * 60_000;
/** Past this many changed paths (or this many bytes of them, as git's arguments), everything is looked at. */
const NARROW_MAX_PATHS = 2000;
const NARROW_MAX_ARG_BYTES = 128 * 1024;

/** A file's stat, to see it's the one it was: inode, size and times. */
const stampKey = (st: Stats) => `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** `path` is inside one of `dirs` (each without a trailing slash). */
function underAny(path: string, dirs: ReadonlySet<string>): boolean {
    if (!dirs.size) return false;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) if (dirs.has(path.slice(0, i))) return true;
    return false;
}

/** A turn's trees are read ahead (warmTrees) along this many changed paths at most. */
const WARM_MAX_PATHS = 200;
/**
 * How long a capture waits for the events of a change just made, where the watch can't be asked to report a marker
 * (stat-worker.ts: a linked worktree, a folder without its own .git): inotify (Linux) delivers them within
 * milliseconds; FSEvents (a Mac) up to about 30 ms after (measured on Bun 1.4.4, quiet, loaded and in a 100,000-file
 * folder alike), so twice that, and a turn's end, which no model waits on, longer still.
 */
function eventWait(ending: boolean): number {
    if (process.platform !== "darwin") return 30;
    return ending ? 100 : 60;
}

/** Opens Git's index without following a link, or waiting on a pipe: one that isn't a file is no index. */
const INDEX_OPEN = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** How many entries Git's index file says it has (0 when it can't be read). */
async function indexEntries(path: string): Promise<number> {
    try {
        const f = await open(path, INDEX_OPEN);
        try {
            if (!(await f.stat()).isFile()) return 0;
            const head = Buffer.alloc(12);
            const { bytesRead } = await f.read(head, 0, 12, 0);
            return bytesRead === 12 ? head.readUInt32BE(8) : 0;
        } finally {
            await f.close();
        }
    } catch {
        return 0;
    }
}

/** A folder of the tree a capture plans: its files and folders, and its tree's id while nothing under it has changed. */
interface Folder { files: Map<string, Entry>; dirs: Map<string, Folder>; oid?: string }
const folder = (): Folder => ({ files: new Map(), dirs: new Map() });

/**
 * The capture's files into `root`'s folders: each path's entry set, or (gone from `entries`) removed with any folder
 * it leaves empty; the folders above each one lose their tree id, to be worked out again (treeObjects).
 */
async function placeFiles(root: Folder, paths: Iterable<string>, entries: Map<string, Entry>, inTime: () => void, pace: Pace) {
    let n = 0;
    for (const path of paths) {
        if ((++n & 255) === 0) {
            inTime();
            if (pace.due) await pace.rest();
        }
        const parts = path.split("/");
        const name = parts.pop()!;
        const entry = entries.get(path);
        const chain = [root];
        let node: Folder | undefined = root;
        for (const part of parts) {
            let next: Folder | undefined = node.dirs.get(part);
            if (!next) {
                if (!entry) { node = undefined; break; }
                node.dirs.set(part, (next = folder()));
            }
            chain.push(next);
            node = next;
        }
        if (!node) continue;
        for (const f of chain) f.oid = undefined;
        if (entry) { node.files.set(name, entry); continue; }
        node.files.delete(name);
        // Git keeps no empty folders.
        for (let i = chain.length - 1; i > 0 && !chain[i]!.files.size && !chain[i]!.dirs.size; i--) chain[i - 1]!.dirs.delete(parts[i - 1]!);
    }
}

/**
 * The tree ids of `root`'s folders, worked out again only where something under them changed (placeFiles), and the
 * new tree objects, before write-tree, so their compressed bytes pass through the same quota as blobs. Git then
 * reuses these private objects.
 */
async function treeObjects(root: Folder, algo: "sha1" | "sha256", inTime: () => void, pace: Pace): Promise<{ root: string; objects: Map<string, Buffer> }> {
    const objects = new Map<string, Buffer>();
    // The folders to work out, each before the ones in it; then taken from the end, each after the ones in it.
    const order: Folder[] = [];
    const stack = [root];
    while (stack.length) {
        const node = stack.pop()!;
        if (node.oid) continue;
        order.push(node);
        for (const dir of node.dirs.values()) if (!dir.oid) stack.push(dir);
    }
    for (let i = order.length - 1; i >= 0; i--) {
        if ((i & 63) === 0) {
            inTime();
            if (pace.due) await pace.rest();
        }
        const node = order[i]!;
        const children = [...node.files].map(([name, e]) => ({ name, mode: e.mode, oid: e.oid, order: Buffer.from(name) }));
        for (const [name, dir] of node.dirs) children.push({ name, mode: "40000", oid: dir.oid!, order: Buffer.from(name + "/") });
        children.sort((a, b) => Buffer.compare(a.order, b.order));
        const bytes = Buffer.concat(children.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.oid, "hex")]));
        const hash = new Bun.CryptoHasher(algo);
        hash.update(`tree ${bytes.length}\0`);
        hash.update(bytes);
        node.oid = hash.digest("hex");
        objects.set(node.oid, bytes);
    }
    return { root: root.oid!, objects };
}

/**
 * A file as last seen: its stamp and what it held. `borrowed`: its blob was taken from Git's index (the file was
 * as Git last recorded it), so it's in the repository's objects and not, until a turn changes the file, this
 * session's own.
 */
type KnownFile = { path: string; stamp: Stamp; entry: Entry; borrowed?: boolean };

/** A file's stat as compared from one capture to the next: device, inode, mode, size, mtime, ctime. */
type Stamp = readonly [number, number, number, number, number, number];
/** The fields of a stat a stamp is made of (fs.Stats has them). */
type StampFields = Pick<Stats, "dev" | "ino" | "mode" | "size" | "mtimeMs" | "ctimeMs">;
/** A path's stat as stat-files.ts gave it. */
type FileStat = StampFields & { kind: number };
const stampOf = (st: StampFields): Stamp => [st.dev, st.ino, st.mode, st.size, st.mtimeMs, st.ctimeMs];
const sameStamp = (a: Stamp, st: StampFields) => a[0] === st.dev && a[1] === st.ino && a[2] === st.mode && a[3] === st.size && a[4] === st.mtimeMs && a[5] === st.ctimeMs;
/** Whether a stamp is the one at `o` in stat-files.ts' stamps. */
const sameAt = (a: Stamp, s: Float64Array, o: number) => a[0] === s[o] && a[1] === s[o + 1] && a[2] === s[o + 2] && a[3] === s[o + 3] && a[4] === s[o + 4] && a[5] === s[o + 5];
const statAt = (kinds: Uint8Array, s: Float64Array, i: number): FileStat => ({ kind: kinds[i]!, dev: s[i * 6]!, ino: s[i * 6 + 1]!, mode: s[i * 6 + 2]!, size: s[i * 6 + 3]!, mtimeMs: s[i * 6 + 4]!, ctimeMs: s[i * 6 + 5]! });
/** A file found by its stat, to be read or taken from the index. */
type Seen = { path: string; st: FileStat; at: number };
/**
 * Each repository's files known to be stored as they are (no attribute or core.autocrlf converts them), so a file
 * Git's index has as it is can be taken from it without asking again; let go of when its attributes files change.
 */
const asIsByRoot = new Map<string, { attrs?: string; paths: Set<string> }>();
/**
 * Paths kept in asIsByRoot, every repository's together, at most (`maxPaths`, for tests), and repositories: past
 * either, the repositories used longest ago are let go of (never the one asked for).
 */
const AS_IS_MAX_PATHS = 2_000_000;
const AS_IS_MAX_ROOTS = 256;
export function storedAsIsIn(root: string, maxPaths = AS_IS_MAX_PATHS) {
    const known = asIsByRoot.get(root) ?? { paths: new Set<string>() };
    asIsByRoot.delete(root);
    asIsByRoot.set(root, known);
    let total = 0;
    for (const k of asIsByRoot.values()) total += k.paths.size;
    for (const [r, k] of asIsByRoot) {
        if (r === root || (total <= maxPaths && asIsByRoot.size <= AS_IS_MAX_ROOTS)) break;
        total -= k.paths.size;
        asIsByRoot.delete(r);
    }
    return known;
}
/** The repositories asIsByRoot keeps: for tests. */
export function asIsRoots(): string[] {
    return [...asIsByRoot.keys()];
}

/** What a capture from `git status` needs first (SnapshotCapture.statusPrep). */
interface StatusPrep {
    /** Git's index file as it was before it was read. */
    before: Stats;
    /** What's outside the folder that decides what's ignored, as it was before `git status` read it (ignoreKeyOf). */
    ignoreKey: string;
    index: Promise<IndexPrep | undefined>;
    /**
     * Whether `index`'s say is taken before `git status` is started: once it has settled, or where it refused last time
     * (an index with something staged and no commit since, say, refuses each capture: `git status` would be thrown away).
     */
    indexFirst: () => boolean;
}
/** What Git's index records (index-scan.ts), the tree Git worked out for it, and its .gitattributes files. */
interface IndexPrep {
    contentKey: string;
    /** The tree Git worked out for its index (its cache-tree), when it's whole. */
    cacheRoot?: string;
    /**
     * Without one (something staged since Git last worked it out): HEAD's tree, which `git status` compares the index
     * with: what it says is staged is put in from the index.
     */
    headTree?: string;
    attributes: string[];
}
/** Each repository's .gitattributes files, as its index last listed them: asked of before `git status` is (statusPrep). */
const attributesSeen = new Map<string, string[]>();
/** Repositories whose index refused `git status`'s list last time it was read (statusPrep). */
const indexRefused = new Set<string>();

/** A changed file's bytes (a link's target), and how it stats after: undefined when it can't be read. */
async function readChanged(abs: string, st: { kind: number; size: number }): Promise<{ buf?: Buffer; after?: Stats }> {
    if (st.size <= AT_ONCE_BYTES) {
        let buf: Buffer | undefined;
        try { buf = st.kind === KIND.link ? readlinkSync(abs, { encoding: "buffer" }) : readRegularSync(abs, MAX_SNAPSHOT_BYTES)?.buf; } catch { return {}; }
        if (!buf) return {};
        try { return { buf, after: lstatSync(abs, { throwIfNoEntry: false }) }; } catch { return { buf }; }
    }
    const buf = st.kind === KIND.link ? await readlink(abs, { encoding: "buffer" }).catch(() => undefined) : (await readRegular(abs, MAX_SNAPSHOT_BYTES))?.buf;
    if (!buf) return {};
    return { buf, after: await lstat(abs).catch(() => undefined) };
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
    if (a.size !== b.size) return false;
    for (const x of a) if (!b.has(x)) return false;
    return true;
}

/** Whether each repository may store files as other bytes than they hold (SnapshotCapture.converts), and what that rests on. */
const convertsByRoot = new Map<string, { key: string; converts: boolean; excludes?: string }>();
/** Cache-tree roots whose every tree git was found to have (fromCacheTree): they aren't looked for again. */
const treesFound = new Set<string>();

/**
 * What says, outside the folder, which files are ignored (its info/exclude, core.excludesFile, and the config files
 * that may name one), stamped: changed, a capture looks at everything again.
 */
function ignoreKeyOf(root: string, indexPath: string): string {
    const home = process.env.HOME ?? "";
    const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
    const common = commonDirOf(indexPath);
    const files = [join(common, "info", "exclude"), join(xdg, "git", "ignore"), join(common, "config"), join(dirname(indexPath), "config.worktree"), join(home, ".gitconfig"), join(xdg, "git", "config"), "/etc/gitconfig"];
    const excludes = convertsByRoot.get(root)?.excludes;
    if (excludes) files.push(excludes);
    return files.map((f) => `${f}:${stampAt(f)}`).join("\0");
}

/** The repository's own attributes file (info/attributes in its common Git dir, found from where its index is), stamped. */
function infoAttributes(index: string | undefined): string {
    if (!index) return "-";
    return `info/attributes:${stampAt(join(commonDirOf(index), "info", "attributes"))}`;
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Tracked files looked up in Git's index (and its attributes asked for) at a time. */
const INDEX_CHUNK = 16384;

const CONVERTING = new Set(["text", "eol", "crlf", "filter", "ident", "working-tree-encoding"]);

/**
 * What a repository's files hold, by their stamps. The same for every session working in it, so it's held once: at
 * 100,000 files it's tens of MB. Let go with the last of them. Each session's objects are still its own (`stored`).
 */
const knownFiles = new Map<string, WeakRef<Map<string, KnownFile>>>();
function knownIn(root: string): Map<string, KnownFile> {
    let known = knownFiles.get(root)?.deref();
    if (!known) knownFiles.set(root, new WeakRef((known = new Map())));
    return known;
}

/** The failure path needs to know how far this capture got before reusing the private index. */
interface CaptureAttempt {
    result: TurnCapture;
    read: KnownFile[];
    inTime: () => void;
    deadline: number;
    started: number;
    plannedTrees: Set<string>;
    planning: boolean;
    touched: boolean;
}

interface FileList {
    index?: GitIndex;
    indexPath?: string;
    tracked: string[];
    untracked: string[];
    modeAt: (path: string) => string | undefined;
    listId: string;
}

interface ScanFiles {
    entries: Map<string, Entry>;
    recheck: number[];
    skip: (path: string, st: FileStat, reason: string, at: number) => void;
    root: string;
    msExact: boolean;
    asIs: ReturnType<typeof storedAsIsIn>;
    kinds: Uint8Array;
    stamps: Float64Array;
    n: number;
    pathAt: (i: number) => string;
    only?: number[];
    pace: Pace;
}

interface IndexedBase {
    watch: FolderWatch;
    gen: number;
    indexStamp: string;
    /** What Git's index recorded (index-scan.ts contentKey): rewritten without a change to it (git status refreshing its stat times, a commit), it's the same. */
    contentKey: string;
    /** The tree Git worked out for its index then (its cache-tree), when it had: a commit since is told apart by it. */
    cacheRoot?: string;
    ignoreKey: string;
    attributes: string[];
    differs: Map<string, Differs>;
    gone: Set<string>;
    tree: string;
    skipped: Record<string, string>;
    skippedStamps?: Record<string, string>;
    narrowed: number;
    fullAt: number;
    fullMs: number;
}

/** Plan the edits on copies so a failed tree edit can still fall back to a whole capture. */
export function narrowedEdits(
    base: Pick<IndexedBase, "differs" | "gone" | "skipped" | "skippedStamps">,
    states: readonly PathState[],
    moved: ReadonlySet<string>,
    listed: ReadonlySet<string>,
    result: TurnCapture,
    dirty?: ReadonlySet<string>,
) {
    const differs = new Map(base.differs), gone = new Set(base.gone);
    const skipped = pathMap(base.skipped), skippedStamps = base.skippedStamps && pathMap(base.skippedStamps);
    const now: Differs[] = [], out: string[] = [], restore: { path: string; mode: string; oid: string }[] = [];
    for (const st of states) {
        const path = st.path;
        // What the last tree has here is something else than Git's index has now: put in, or taken out, whatever it is.
        const was = differs.get(path) ?? moved.has(path), wasGone = gone.has(path), wasSkipped = path in skipped;
        differs.delete(path);
        gone.delete(path);
        delete skipped[path];
        if (skippedStamps) delete skippedStamps[path];
        const d: Differs = { path, tracked: st.tracked, kind: st.kind, stamp: st.stamp, ...(st.special ? { special: st.special } : {}) };
        if (st.tracked) {
            // As Git's index has it: its entry back, where the last capture had changed it. Not one `git status` says
            // differs, whatever its stat says (written within the index's own second, say).
            if (st.clean && !dirty?.has(path)) { if (was || wasGone || wasSkipped) restore.push({ path, ...st.clean }); continue; }
            if (st.kind === KIND.missing && !st.special) { gone.add(path); out.push(path); continue; }
            differs.set(path, d);
            now.push(d);
        } else if (st.kind !== KIND.missing && listed.has(path)) {
            differs.set(path, d);
            now.push(d);
        } else if (was && !path.endsWith("/")) {
            // Untracked and gone (or ignored now): out of this session's copy of the index.
            out.push(path);
        }
    }
    Object.assign(result.skipped, skipped);
    if (skippedStamps) result.skippedStamps = skippedStamps;
    return { differs, gone, now, out, restore };
}

interface CaptureSession {
    pending: Set<Promise<void>>;
    active(): boolean;
    stopped(): boolean;
}

type CaptureObjects = Pick<SnapshotStore,
    | "storage" | "saved" | "ensure" | "measureStore" | "harden"
    | "run" | "readEnv" | "readTree" | "editTrees" | "adopt"
    | "has" | "store" | "packFull" | "finishPack" | "writeOut"
>;

export class SnapshotCapture {
    constructor(
        private readonly repo: SnapshotRepository,
        private readonly objects: CaptureObjects,
        private readonly options: CaptureOptions,
        private readonly session: CaptureSession,
    ) {}

    private known = new Map<string, KnownFile>();
    private indexEntries = new Map<string, Entry>();
    /** The repository's other worktrees inside its folder, as last listed, and their folders relative to it. */
    worktrees: Worktree[] = [];
    private nested = new Set<string>();
    /** The last listing worked: a failed one isn't "no worktrees", so nothing is marked from it. */
    worktreesListed = false;
    /** The tree of what's in the private index, while nothing has gone wrong with it. */
    private lastTree: string | undefined;
    /** The last capture's lists and what it found at each path (stat-files.ts), with what it left out. */
    private scan?: { trackedId: string; untracked: string[]; kinds: Uint8Array; stamps: Float64Array; recheck: number[]; skipped: Record<string, string>; skippedStamps?: Record<string, string> };
    /** The folder's watch, and when one was last asked for. */
    private watch?: FolderWatch;
    private watchTried = 0;
    /** The last whole capture and the watch's count when it began (unchanged). */
    lastFast?: { gen: number; at: number; result: TurnCapture };
    /** While a turn is open: undoes its listening to the watch for the trees to read ahead (warmTrees). */
    private stopWarming?: () => void;
    private warmTimer?: ReturnType<typeof setTimeout>;
    private warming = false;
    /** Captures taken from what `git status` said differs (captureFromStatus): for tests. */
    statusCount = 0;
    /** Captures that looked at the folder, rather than taking the last one again (unchanged): for tests. */
    lookedCount = 0;
    /**
     * The last capture from Git's index, whole or from what changed (captureNarrowed): the watch's count when it began,
     * the index it rested on, what differed from it, and this session's copy of the index as it left it.
     */
    /**
     * What the last capture from Git's index found (captureIndexed), for the next to look only at what the folder's
     * watch saw change since (captureNarrowed): what differed, what was gone, the tree, and what it rested on.
     */
    private indexedBase?: IndexedBase;
    /** The last capture from Git's index (captureIndexed): what it rested on, and what it found. */
    /** Captures that looked only at what the folder's watch saw change (captureNarrowed): for tests. */
    narrowedCount = 0;
    /** A whole capture that went on past the turn it was taken for (capture): the next waits for it. */
    private whole?: Promise<void>;
    /** When this capture waited for the watch's events (unchanged); 0 while it hasn't: an earlier one's wait says nothing of what was written since. */
    private settledAt = 0;
    private lastIndexed?: { key: string; tree?: string; skipped: Record<string, string>; skippedStamps?: Record<string, string> };
    /** The last capture's files in their folders, with each folder's tree id (treeObjects). */
    private folders?: Folder;

    /** Git's own index for this folder, as last read (fromIndex). */
    private index?: { stamp: string; parsed: GitIndex };

    knownAt(path: string, st: Stats): Entry | undefined {
        const known = this.known.get(path);
        return known && sameStamp(known.stamp, st) ? known.entry : undefined;
    }

    cancelWarming() {
        this.stopWarming?.();
        this.stopWarming = undefined;
        clearTimeout(this.warmTimer);
    }

    release() {
        if (this.watch) releaseWatch(this.watch);
        this.watch = undefined;
        this.dropCaptureCaches();
    }

    /** What only a capture reads, which none starts once stopped. */
    private dropCaptureCaches() {
        this.index = undefined;
        this.indexEntries = new Map();
        this.folders = undefined;
        this.scan = undefined;
    }

    /**
     * The last capture again, when nothing can have changed since: the turn wrote nothing (`quiet`: none of its tool
     * calls but read-only ones, nor a sub-agent's), and the folder's watch saw no change since that capture began. Events
     * arrive a moment after a change: a capture within a quarter of a second of the last isn't taken for one.
     */
    /** Once the folder's watch has what changed up to now (events arrive a moment after a change). */
    private settle(ending: boolean): Promise<void> {
        return this.watch ? this.watch.settle(eventWait(ending)) : new Promise((r) => setTimeout(r, eventWait(ending)));
    }

    private async unchanged(quiet: boolean, ending: boolean): Promise<TurnCapture | undefined> {
        const w = this.watch, last = this.lastFast;
        if (!quiet || !w?.healthy || !last || this.session.stopped()) return undefined;
        // A turn's end waits a little longer (FSEvents, on a Mac, delivers later than inotify): no model waits on it.
        await this.settle(ending);
        this.settledAt = Date.now();
        if (!w.healthy || w.gen !== last.gen || Date.now() - last.at < 250) return undefined;
        const out = structuredClone(last.result);
        out.durationMs = 0;
        delete out.places;
        delete out.reflogs;
        delete out.reflog;
        delete out.since;
        delete out.worked;
        delete out.alsoHere;
        delete out.ownEdits;
        delete out.notOurs;
        delete out.edited;
        return out;
    }

    /**
     * Of `paths` (files as Git's index has them), the ones Git stores as they are: no attribute converts them
     * (check-attr) and core.autocrlf doesn't; in a partial clone, only ones whose objects are there (asked of the
     * index's entries in the capture, `blobs`). A chunk at a time, each kept as it's known (storedAsIsIn), so a
     * first capture of a large repository that runs out of time leaves the next one less to do.
     */
    async storedAsIs(paths: string[], deadline: number, oids?: Map<string, string>): Promise<Set<string>> {
        const out = new Set<string>();
        const env = { GIT_NO_REPLACE_OBJECTS: "1" };
        const config = await git(this.repo.root!, ["config", "-z", "--get-regexp", "^(core\\.autocrlf|extensions\\.partialclone)$"], { deadline, privateEnv: env });
        // Exit 1: neither is set.
        if (config.code > 1 || config.cut) return out;
        const set = new Map(config.out.toString("utf-8").split("\0").filter(Boolean).map((rec) => {
            const nl = rec.indexOf("\n");
            return [rec.slice(0, nl < 0 ? rec.length : nl).toLowerCase(), nl < 0 ? "" : rec.slice(nl + 1).trim().toLowerCase()] as const;
        }));
        // Any autocrlf but false converts some text files (true, input), and which can't be told from the index.
        const crlf = set.get("core.autocrlf");
        if (crlf !== undefined && !["false", "no", "off", "0", ""].includes(crlf)) return out;
        const partial = set.has("extensions.partialclone");
        for (let at = 0; at < paths.length; at += INDEX_CHUNK) {
            if (Date.now() >= deadline) throw new Error("Snapshot exceeded its time budget (2 seconds by default).");
            const chunk = paths.slice(at, at + INDEX_CHUNK);
            const [attrs, present] = await Promise.all([
                git(this.repo.root!, ["check-attr", "-z", "--stdin", "--all"], { input: chunk.join("\0") + "\0", deadline, privateEnv: env }),
                partial && oids ? git(this.repo.root!, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: [...new Set(chunk.map((p) => oids.get(p)!))].join("\n") + "\n", deadline, privateEnv: env }) : undefined,
            ]);
            if (attrs.code || attrs.cut || present?.code || present?.cut) return out;
            const converted = new Set<string>();
            const fields = attrs.out.toString("utf-8").split("\0");
            for (let i = 0; i + 2 < fields.length; i += 3) if (CONVERTING.has(fields[i + 1]!) && fields[i + 2] !== "unset" && fields[i + 2] !== "unspecified") converted.add(fields[i]!);
            const there = present && new Set(present.out.toString().split("\n").filter((l) => l.endsWith(" blob")).map((l) => l.slice(0, l.indexOf(" "))));
            const known = storedAsIsIn(this.repo.root!).paths;
            for (const p of chunk) {
                if (converted.has(p) || (there && oids && !there.has(oids.get(p)!))) continue;
                out.add(p);
                // True of the repository whatever becomes of this capture.
                known.add(p);
            }
        }
        return out;
    }

    /**
     * Of `files` (tracked, stat taken), those Git's index has as they are on disk, each with the blob it names: the
     * stat it recorded still matches (git-index.ts, to the nanosecond), no attribute or core.autocrlf makes Git store
     * anything but the file's bytes, and, in a partial clone, the object is there. The rest are read as any other file.
     */
    private async fromIndex(index: GitIndex, files: Seen[], deadline: number): Promise<Map<string, KnownFile>> {
        const out = new Map<string, KnownFile>();
        const env = { GIT_NO_REPLACE_OBJECTS: "1" };
        /** What the repository's config says about storing files as they are, once a file could be taken. */
        let config: Promise<{ converts: boolean; partial: boolean } | undefined> | undefined;
        const read = () => (config ??= git(this.repo.root!, ["config", "-z", "--get-regexp", "^(core\\.autocrlf|extensions\\.partialclone)$"], { deadline, privateEnv: env }).then((r) => {
            // Exit 1: neither is set.
            if (r.code > 1 || r.cut) return undefined;
            const set = new Map(r.out.toString("utf-8").split("\0").filter(Boolean).map((rec) => {
                const nl = rec.indexOf("\n");
                return [rec.slice(0, nl < 0 ? rec.length : nl).toLowerCase(), nl < 0 ? "" : rec.slice(nl + 1).trim().toLowerCase()] as const;
            }));
            // Any autocrlf but false converts some text files (true, input), and which can't be told from the index.
            const crlf = set.get("core.autocrlf");
            return { converts: crlf !== undefined && !["false", "no", "off", "0", ""].includes(crlf), partial: set.has("extensions.partialclone") };
        }));
        // A chunk at a time, each kept as soon as it's known: a first capture of a large repository that runs out of
        // time leaves the next one less to do, rather than all of it again.
        const pace = new Pace();
        for (let at = 0; at < files.length && Date.now() < deadline; at += INDEX_CHUNK) {
            const clean: (Seen & { oid: string })[] = [];
            for (const f of files.slice(at, at + INDEX_CHUNK)) {
                if (pace.due) await pace.rest();
                let big;
                try { big = lstatSync(`${this.repo.root}/${f.path}`, { bigint: true, throwIfNoEntry: false }); } catch { continue; }
                // The same file the scan saw (else it changed meanwhile, and is read), as the index recorded it.
                if (!big || Number(big.ino) !== f.st.ino || Number(big.size) !== f.st.size) continue;
                const oid = cleanBlob(index, f.path, big);
                if (oid) clean.push({ ...f, oid });
            }
            if (!clean.length) continue;
            const cfg = await read();
            if (!cfg || cfg.converts) return out;
            const [attrs, present] = await Promise.all([
                git(this.repo.root!, ["check-attr", "-z", "--stdin", "--all"], { input: clean.map((f) => f.path).join("\0") + "\0", deadline, privateEnv: env }),
                cfg.partial ? git(this.repo.root!, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: [...new Set(clean.map((f) => f.oid))].join("\n") + "\n", deadline, privateEnv: env }) : undefined,
            ]);
            if (attrs.code || attrs.cut || present?.code || present?.cut) return out;
            const converted = new Set<string>();
            const fields = attrs.out.toString("utf-8").split("\0");
            for (let i = 0; i + 2 < fields.length; i += 3) if (CONVERTING.has(fields[i + 1]!) && fields[i + 2] !== "unset" && fields[i + 2] !== "unspecified") converted.add(fields[i]!);
            const there = present && new Set(present.out.toString().split("\n").filter((l) => l.endsWith(" blob")).map((l) => l.slice(0, l.indexOf(" "))));
            for (const f of clean) {
                if (converted.has(f.path) || (there && !there.has(f.oid))) continue;
                const mode = f.st.kind === KIND.link ? "120000" : f.st.mode & 0o100 ? "100755" : "100644";
                const file: KnownFile = { path: f.path, stamp: stampOf(f.st), entry: { mode, oid: f.oid, size: f.st.size }, borrowed: true };
                // True of the repository whatever becomes of this capture.
                this.known.set(f.path, file);
                out.set(f.path, file);
            }
        }
        return out;
    }

    /** The index at `path`, parsed again only when it's been rewritten. */
    private async readIndex(path: string): Promise<GitIndex | undefined> {
        const st = await lstat(path, { bigint: true }).catch(() => undefined);
        if (!st?.isFile()) return undefined;
        const stamp = `${path}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        if (this.index?.stamp === stamp) return this.index.parsed;
        let buf: Buffer | undefined;
        const f = await open(path, INDEX_OPEN).catch(() => undefined);
        try {
            if (f && (await f.stat()).isFile()) buf = await f.readFile();
        } catch {
            buf = undefined;
        } finally {
            await f?.close().catch(() => {});
        }
        const parsed = buf && await parseIndex(buf, this.repo.algo === "sha1" ? 20 : 32, st.mtimeNs);
        this.index = parsed ? { stamp, parsed } : undefined;
        return parsed;
    }

    /**
     * `ending`: a turn's end, which no model waits on, has longer (END_BUDGET_MS) than a start (2 s): a turn that
     * changed thousands of files is still read whole, rather than marked incomplete and its diff lost.
     */
    /**
     * A capture from the last one from Git's index (captureIndexed), looking only at the paths the folder's watch saw
     * change since (and what Git's index or that capture had under them): each stat'ed, the untracked ones asked of git
     * (ls-files, for what's ignored), what differs read, and the last tree edited along those paths (editTrees). False,
     * having changed nothing, wherever that can't be told for sure: Git's index records something else, an ignore or
     * attributes file or Git's config changed, the watch missed something or saw too much, or it's been a while
     * (NARROW_MAX, NARROW_FULL_EVERY_MS). The whole folder is looked at then.
     */
    private async captureNarrowed(result: TurnCapture, read: KnownFile[], indexPath: string, deadline: number, inTime: () => void, ending: boolean, given?: { paths: string[]; gen: number; dirty: ReadonlySet<string>; moved?: ReadonlySet<string> }): Promise<boolean> {
        const base = this.indexedBase, w = this.watch, root = this.repo.root!;
        if (!base || !w?.healthy || base.watch !== w || (!given && base.fullMs < (this.options.narrowFromMs ?? NARROW_FROM_MS))) return false;
        if (base.narrowed >= NARROW_MAX || Date.now() - base.fullAt > NARROW_FULL_EVERY_MS) return false;
        if (this.lastTree !== base.tree || !msTimesExact(indexPath)) return false;
        const stamped = lstatSync(indexPath, { throwIfNoEntry: false });
        if (!stamped) return false;
        // Git's index written since: still the base, if what it records is the same (scanIndexPaths says).
        const indexStamp = stampKey(stamped), rewritten = indexStamp !== base.indexStamp;
        if (ignoreKeyOf(root, indexPath) !== base.ignoreKey || (await this.converts(root, indexPath, base.attributes, deadline))) return false;
        // Events arrive a moment after a change (unchanged waits the same). Not for what `git status` said: its count was
        // taken before it looked, so whatever's yet to come in is looked at next time.
        if (!given && Date.now() - this.settledAt > 10) await this.settle(ending);
        inTime();
        if (!w.healthy) return false;
        // Given (a first capture from what `git status` said): as of when it began, so what changed since is looked at next.
        const gen = given ? given.gen : w.gen, genAt = Date.now();
        const seen = given ? given.paths : w.changedSince(base.gen);
        if (!seen || seen.length > NARROW_MAX_PATHS) return false;
        // What changes inside another worktree or a nested repository isn't captured here.
        const nested = new Set([...this.nested].map((p) => p.replace(/\/$/, "")));
        for (const d of base.differs.values()) if (d.kind === KIND.dir) nested.add(d.path.replace(/\/$/, ""));
        // A change inside a repository's Git dir is one of the folder holding it (a repository made, or changed, there).
        const changing = new Set<string>();
        for (const p of seen) {
            const at = p.endsWith("/.git") ? p.length - 5 : p.indexOf("/.git/");
            changing.add(at > 0 ? p.slice(0, at) : p);
        }
        const hashBytes = this.repo.algo === "sha1" ? 20 : 32;
        // Git's index written since: what it records now. Something else (staged, committed), the paths whose entries
        // differ are looked at too, as the trees Git worked out for both say (their cache-trees); without both, everything.
        let contentKey = base.contentKey, cacheRoot = base.cacheRoot;
        /** Paths whose entries in Git's index changed: as the last tree has them, they're the old entries. */
        const moved = new Set<string>(given?.moved);
        /** What to look up in Git's index for `changed` (and what the last capture had under them). */
        const wantedFor = (changed: string[]) => {
            const changedSet = new Set(changed), wanted = new Set(changed);
            for (const p of [...base.differs.keys(), ...base.gone, ...Object.keys(base.skipped)]) if (underAny(p.replace(/\/$/, ""), changedSet)) wanted.add(p);
            return wanted;
        };
        /** Read with the index's new version: the lookup too, when what it records is the same (it was only refreshed). */
        let early: { wanted: Set<string>; scan: Awaited<ReturnType<typeof scanIndexPaths>> } | undefined;
        if (rewritten) {
            const guess = [...changing].filter((p) => !underAny(p, nested));
            const wanted = guess.reduce((n, p) => n + p.length + 1, 0) > NARROW_MAX_ARG_BYTES ? new Set<string>() : wantedFor(guess);
            const now = await scanIndexPaths(root, indexPath, hashBytes, [...wanted], true, deadline);
            early = { wanted, scan: now };
            if (now.unusable || !now.contentKey) return false;
            if (now.contentKey !== base.contentKey) {
                if (!base.cacheRoot || !now.cacheRoot) return false;
                const entries = await git(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", base.cacheRoot, now.cacheRoot], { maxBytes: 1024 * 1024, deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
                if (entries.code || entries.cut) return false;
                for (const p of entries.out.toString("utf-8").split("\0")) if (p) { changing.add(p); moved.add(p); }
                if (changing.size > NARROW_MAX_PATHS) return false;
            }
            contentKey = now.contentKey;
            cacheRoot = now.cacheRoot;
        }
        const changed = [...changing].filter((p) => !underAny(p, nested));
        // What's ignored or how files are stored may have changed for paths that didn't.
        if (changed.some((p) => /(^|\/)\.git(ignore|attributes)$/.test(p))) return false;
        if (!changed.length) {
            Object.assign(result.skipped, base.skipped);
            if (base.skippedStamps) result.skippedStamps = pathMap(base.skippedStamps);
            result.tree = base.tree;
            result.incomplete = Object.keys(result.skipped).length > 0;
            Object.assign(base, { gen, indexStamp, contentKey, cacheRoot });
            this.narrowedCount++;
            this.rememberFast(gen, genAt, result);
            return true;
        }
        if (changed.reduce((n, p) => n + p.length + 1, 0) > NARROW_MAX_ARG_BYTES) return false;
        // What the last capture had under a changed path (a folder moved away names only itself) is looked at again.
        const wanted = wantedFor(changed);
        // As Git's index has them, first: most turns only change files it tracks, and those need no listing.
        const first = early && !moved.size && sameSet(early.wanted, wanted) ? early.scan : await scanIndexPaths(root, indexPath, hashBytes, [...wanted], true, deadline);
        // Written again meanwhile: everything.
        if (first.unusable || first.contentKey !== contentKey) return false;
        let states = first.states;
        // Untracked, as git lists them (not ignored, and what's in a folder that appeared): asked only of paths the index
        // hasn't, or that are folders now. Only the outermost: git lists a nested repository as one (its folder) only when
        // not asked about what's in it.
        const ask = first.states.filter((st) => (st.unknown && st.kind !== KIND.missing) || st.kind === KIND.dir).map((st) => st.path.replace(/\/$/, ""));
        let listed = new Set<string>();
        if (ask.length) {
            const askSet = new Set(ask);
            const outermost = [...askSet].filter((p) => !underAny(p, askSet));
            if (outermost.reduce((n, p) => n + p.length + 1, 0) > NARROW_MAX_ARG_BYTES) return false;
            const others = await git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...outermost], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" } });
            if (others.code || others.cut || others.err.trim()) return false;
            listed = new Set(others.out.toString("utf-8").split("\0").filter(Boolean));
            if (listed.size > NARROW_MAX_PATHS) return false;
            const more = [...listed].filter((p) => !wanted.has(p));
            if (more.length) {
                const second = await scanIndexPaths(root, indexPath, hashBytes, more, true, deadline);
                if (second.unusable || second.contentKey !== contentKey) return false;
                states = [...states, ...second.states];
            }
        }
        inTime();
        const { differs, gone, now, out, restore } = narrowedEdits(base, states, moved, listed, result, given?.dirty);
        const lines = await this.applyDiffers(now, out, result, read, inTime, restore);
        try {
            result.tree = lines.length ? await this.objects.editTrees(root, base.tree, lines, deadline) : base.tree;
        } catch (e) {
            // The edits didn't fit the last tree: the whole capture instead, from nothing this one found.
            if (Date.now() >= deadline) throw e;
            for (const p of Object.keys(result.skipped)) delete result.skipped[p];
            delete result.skippedStamps;
            this.indexedBase = undefined;
            return false;
        }
        this.lastTree = result.tree;
        result.incomplete = Object.keys(result.skipped).length > 0;
        Object.assign(base, {
            gen,
            indexStamp,
            contentKey,
            cacheRoot,
            differs,
            gone,
            tree: result.tree!,
            skipped: pathMap(result.skipped),
            skippedStamps: result.skippedStamps && pathMap(result.skippedStamps),
            narrowed: base.narrowed + 1,
        });
        this.narrowedCount++;
        this.rememberFast(gen, genAt, result);
        return true;
    }

    /**
     * What a capture from `git status` (captureFromStatus) needs before it runs, none of it the folder's files but its
     * attributes files (converts, which goes by what it found only while their stamps hold): read while the folder's
     * watch is set up. No attribute in the top folder's .gitattributes, Git's or the user's that stores other bytes than
     * a file's (git-lfs's, for one: what `git status` says couldn't be taken then); and Git's index, stamped before it's
     * read, with what it records (`index`, wanted once `git status` has said what differs: read alongside). Undefined
     * where `git status` isn't to be used.
     */
    private async statusPrep(indexPath: string, deadline: number): Promise<StatusPrep | undefined> {
        const root = this.repo.root!;
        if (!msTimesExact(indexPath)) return undefined;
        // A small repository's whole capture is quicker here than starting git for it.
        if ((await indexEntries(indexPath)) < (this.options.statusFromEntries ?? STATUS_FROM_ENTRIES)) return undefined;
        const before = lstatSync(indexPath, { throwIfNoEntry: false });
        if (!before) return undefined;
        // Most repositories' attributes are all in the top folder's file, where it's kept (and taken again below). Asked
        // before the index is read: where they store other bytes (git-lfs's), that read would only be thrown away.
        // So are those its index listed last time (in folders below it too): where they store other bytes, `git status`
        // would only be thrown away, every capture.
        const top = lstatSync(join(root, ".gitattributes"), { throwIfNoEntry: false }) ? [".gitattributes"] : [];
        const known = [...new Set([...top, ...(attributesSeen.get(root) ?? [])])];
        if (await this.converts(root, indexPath, known, deadline)) return undefined;
        let indexDone = false;
        const refusedLast = indexRefused.has(root);
        const index = (async (): Promise<IndexPrep | undefined> => {
            const scan = await scanIndexPaths(root, indexPath, this.repo.algo === "sha1" ? 20 : 32, [], true, deadline).catch(() => undefined);
            if (!scan || scan.unusable || !scan.contentKey || scan.specials !== 0) return undefined;
            let headTree: string | undefined;
            if (!scan.cacheRoot) {
                headTree = await this.headTree(root, deadline);
                if (!headTree) return undefined;
            } else if (!treesFound.has(scan.cacheRoot)) {
                const check = await git(root, ["cat-file", "--batch-check=%(objecttype)"], { input: `${scan.cacheRoot}\n`, privateEnv: this.objects.readEnv(), deadline });
                if (check.code || check.cut || check.out.toString().trim() !== "tree") return undefined;
                if (treesFound.size >= 64) treesFound.delete(treesFound.values().next().value!);
                treesFound.add(scan.cacheRoot);
            }
            const attributes = scan.attributes ?? [];
            if (attributesSeen.size >= 64 && !attributesSeen.has(root)) attributesSeen.delete(attributesSeen.keys().next().value!);
            attributesSeen.set(root, attributes);
            if (await this.converts(root, indexPath, attributes, deadline)) return undefined;
            return { contentKey: scan.contentKey, ...(scan.cacheRoot ? { cacheRoot: scan.cacheRoot } : { headTree }), attributes };
        })();
        index.then(
            (ok) => {
                indexDone = true;
                indexRefused.delete(root);
                if (!ok) {
                    if (indexRefused.size >= 64) indexRefused.delete(indexRefused.values().next().value!);
                    indexRefused.add(root);
                }
            },
            () => (indexDone = true),
        );
        return { before, index, indexFirst: () => indexDone || refusedLast, ignoreKey: ignoreKeyOf(root, indexPath) };
    }

    /** HEAD's tree, as Git resolves it for `git status` (no replacement objects); undefined before the first commit. */
    private async headTree(root: string, deadline: number): Promise<string | undefined> {
        const r = await git(root, ["rev-parse", "--verify", "-q", "HEAD^{tree}"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
        const oid = r.out.toString().trim();
        return r.code || r.cut || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid) ? undefined : oid;
    }

    /**
     * A capture from what `git status` says differs from Git's index, on the tree Git last worked out for the index (its
     * cache-tree), or, something staged since, on HEAD's with what's staged put in from the index: what a later capture does with the watch's paths (captureNarrowed), with git's list instead. `git status`
     * is a process of its own, as the agents' are (on a busy machine it isn't queued behind every session's work here),
     * and it compares a hundred thousand files in less CPU than a scan here does. False, having kept nothing, where it
     * can't say plainly what's on disk: an entry it reports otherwise (a conflict, a submodule, assume-unchanged,
     * skip-worktree, intent-to-add), no tree worked out for the index nor a HEAD, the index or HEAD changed meanwhile, more than
     * NARROW_MAX_PATHS paths, or attributes that store other bytes than a file's. The whole capture is taken then, as it
     * is where `git status` can't be kept from running a program (statusGuard, asked just before it runs). What it needs
     * first, but the folder's files, is read while the folder's watch is set up (statusPrep, `prepared`).
     */
    private async captureFromStatus(result: TurnCapture, read: KnownFile[], indexPath: string, deadline: number, inTime: () => void, ending: boolean, prepared?: Promise<StatusPrep | undefined>): Promise<boolean> {
        const w = this.watch, root = this.repo.root!;
        if (!w?.healthy) return false;
        const started = Date.now();
        const prep = await (prepared ?? this.statusPrep(indexPath, deadline));
        inTime();
        if (!prep || !w.healthy) return false;
        // The index read while the watch was set up, where it has been by now or refused last time: what it says refuses,
        // before git is started. (Otherwise side by side: the first capture in a repository whose attributes below its top
        // store other bytes starts a `git status` that's thrown away.)
        if (prep.indexFirst() && !(await prep.index)) return false;
        const guard = await statusGuard(root, this.repo.algo, deadline);
        inTime();
        if (!guard) return false;
        // What changes from here on is looked at by the next capture.
        const gen = w.gen;
        // The tracked files as `git status` compares them, not writing the index (a refresh it would otherwise save), nor
        // looking into submodules (none, below), nor running a filter; and the untracked ones as git lists them, side by
        // side: `git status` lists them one after the other, and each half takes about as long.
        const [status, others] = await Promise.all([
            git(root, [...guard.args, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=no", "--no-renames", "--ignore-submodules=all"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: guard.env }),
            git(root, ["ls-files", "-z", "--others", "--exclude-standard"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }),
        ]);
        const index = await prep.index;
        inTime();
        // A folder that couldn't be read is a warning: that list can't say what's gone.
        if (status.code || status.cut || status.err.trim() || others.code || others.cut || others.err.trim() || !index) return false;
        // Git's index as it was before it was read: what `git status` compared with is what the tree was worked out for.
        const after = lstatSync(indexPath, { throwIfNoEntry: false });
        if (!after || stampKey(after) !== stampKey(prep.before)) return false;
        // Untracked (a nested repository's folder ends in a slash).
        const paths = others.out.toString("utf-8").split("\0").filter(Boolean).map((p) => p.replace(/\/$/, ""));
        const dirty = new Set<string>(), staged = new Set<string>();
        for (const record of status.out.toString("utf-8").split("\0")) {
            if (!record) continue;
            if (record.startsWith("1 ")) {
                // "1 XY sub mH mI mW hH hI path": what differs on disk from the index (Y); and what's staged (X), where
                // the base is HEAD's tree (the index's tree has it otherwise).
                const fields = record.split(" ");
                if (fields.length < 9 || fields[1]!.length !== 2) return false;
                const isStaged = !index.cacheRoot && fields[1]![0] !== ".", isDirty = fields[1]![1] !== ".";
                if (!isStaged && !isDirty) continue;
                const path = fields.slice(8).join(" ");
                paths.push(path);
                if (isDirty) dirty.add(path);
                if (isStaged) staged.add(path);
            } else return false;
        }
        if (paths.length > NARROW_MAX_PATHS) return false;
        const tree = index.cacheRoot ?? index.headTree;
        if (!tree) return false;
        // HEAD moved meanwhile (a soft reset leaves the index as it was): what's staged was against another tree.
        if (!index.cacheRoot && (await this.headTree(root, deadline)) !== index.headTree) return false;
        const base: IndexedBase = {
            watch: w,
            gen,
            indexStamp: stampKey(prep.before),
            contentKey: index.contentKey,
            cacheRoot: index.cacheRoot,
            ignoreKey: prep.ignoreKey,
            attributes: index.attributes,
            differs: new Map(),
            gone: new Set(),
            tree,
            skipped: pathMap(),
            narrowed: 0,
            fullAt: Date.now(),
            fullMs: 0,
        };
        // Whatever this session's own index held is no base for the whole capture's next one (fromCacheTree).
        this.indexedBase = base;
        this.indexEntries = new Map();
        this.folders = undefined;
        this.scan = undefined;
        this.index = undefined;
        this.lastTree = tree;
        if (await this.captureNarrowed(result, read, indexPath, deadline, inTime, ending, { paths, gen, dirty, moved: staged })) {
            Object.assign(base, { narrowed: 0, fullMs: Date.now() - started });
            this.statusCount++;
            return true;
        }
        this.indexedBase = undefined;
        this.lastTree = undefined;
        return false;
    }

    /**
     * What a capture that finds nothing changed takes again (unchanged): this one, as of `gen`, the watch's count when
     * it looked (`at`). A turn's start right after the last one's end, with nothing changed between, is that end.
     */
    private rememberFast(gen: number, at: number, result: TurnCapture) {
        this.lastFast = result.tree && !result.notes.length && this.watch?.healthy ? { gen, at, result: structuredClone(result) } : undefined;
    }

    /**
     * A capture from Git's index (index-scan.ts): the index's own file, copied, with what differs from it (read, as any
     * capture reads a file) put in; git works out the trees, reusing the repository's for what didn't change, and the new
     * ones are moved into this session's objects through the quota. Nothing changed since the last one: its tree again.
     * False, having changed nothing, where it can't be used (a split or sparse index; attributes or core.autocrlf that
     * store other bytes than a file's; stat times that can't be compared): the whole capture is taken instead.
     */
    private async captureIndexed(result: TurnCapture, read: KnownFile[], listed: Buffer, indexPath: string, deadline: number, inTime: () => void, gen: number, early?: { stamp: string; scan: Promise<IndexScan> }): Promise<boolean> {
        const root = this.repo.root!;
        if (!msTimesExact(indexPath)) return false;
        const untracked = listed.toString("utf-8").split("\0").filter(Boolean);
        const hashBytes = this.repo.algo === "sha1" ? 20 : 32;
        const stamped = await lstat(indexPath).catch(() => undefined);
        if (!stamped) return false;
        const indexStamp = stampKey(stamped);
        // Whatever the last one found, this looks at everything.
        this.indexedBase = undefined;
        let scan: IndexScan;
        if (early && early.stamp === indexStamp) {
            // Read alongside the listing, and not written since: the untracked files' stats to add.
            scan = await early.scan;
            if (!scan.unusable && untracked.length) {
                const { kinds, stamps } = await statFiles(root, "untracked", [], untracked, deadline, inTime);
                untracked.forEach((path, i) => {
                    if (kinds[i] === KIND.missing) return;
                    scan.differs.push({ path, tracked: false, kind: kinds[i]!, stamp: kinds[i] === KIND.unreadable ? [] : Array.from(stamps.subarray(i * 6, i * 6 + 6)) });
                });
            }
        } else scan = await scanIndexFiles(root, indexPath, hashBytes, untracked, true, deadline);
        if (scan.unusable) return false;
        inTime();
        if (await this.converts(root, indexPath, [...scan.attributes, ...untracked.filter((p) => p === ".gitattributes" || p.endsWith("/.gitattributes"))], deadline)) return false;
        // What differs is as it was at the last capture: so is the tree.
        const key = `${indexStamp}\0${scan.gone.join("\0")}\0${JSON.stringify(scan.differs)}`;
        const last = this.lastIndexed;
        if (last && last.key === key && this.lastTree === last.tree) {
            Object.assign(result.skipped, last.skipped);
            if (last.skippedStamps) result.skippedStamps = pathMap(last.skippedStamps);
            result.tree = last.tree;
            result.incomplete = Object.keys(result.skipped).length > 0;
            await this.rememberIndexed(root, indexPath, gen, indexStamp, scan, result);
            return true;
        }
        const lines = await this.applyDiffers(scan.differs, scan.gone, result, read, inTime);
        if (!(await this.fromCacheTree(root, scan, lines, result, deadline))) await this.writeTrees(indexPath, lines, true, result, deadline, inTime);
        this.lastIndexed = { key, tree: result.tree, skipped: pathMap(result.skipped), skippedStamps: result.skippedStamps && pathMap(result.skippedStamps) };
        await this.rememberIndexed(root, indexPath, gen, indexStamp, scan, result);
        return true;
    }

    /**
     * The tree from the one Git last worked out for its index (its cache-tree, valid after a checkout or a commit),
     * edited along what differs (editTrees): no copy of the index to write, and no trees but those to make. False when
     * there's none, or git doesn't have every tree it names: the trees are worked out from a copy of the index then.
     */
    private async fromCacheTree(root: string, scan: IndexScan, lines: string[], result: TurnCapture, deadline: number): Promise<boolean> {
        const cached = scan.cacheTree;
        if (!cached) return false;
        if (!treesFound.has(cached.root)) {
            const check = await git(root, ["cat-file", "--batch-check=%(objecttype)"], { input: cached.trees.map((t) => `${t}\n`).join(""), privateEnv: this.objects.readEnv(), deadline });
            if (check.code || check.cut || check.out.toString().split("\n").filter(Boolean).some((t) => t !== "tree")) return false;
            if (treesFound.size >= 64) treesFound.delete(treesFound.values().next().value!);
            treesFound.add(cached.root);
        }
        let tree: string;
        try {
            tree = lines.length ? await this.objects.editTrees(root, cached.root, lines, deadline) : cached.root;
        } catch (e) {
            if (Date.now() >= deadline) throw e;
            return false;
        }
        // Whatever this session's own index held is no base for the whole capture's next one.
        this.indexEntries = new Map();
        this.folders = undefined;
        this.scan = undefined;
        this.index = undefined;
        this.lastTree = result.tree = tree;
        result.incomplete = Object.keys(result.skipped).length > 0;
        return true;
    }

    /** What a capture from Git's index found, for the next to look only at what changed since (captureNarrowed). */
    private async rememberIndexed(root: string, indexPath: string, gen: number, indexStamp: string, scan: IndexScan, result: TurnCapture) {
        this.indexedBase = this.watch?.healthy && gen >= 0 && !result.notes.length && scan.contentKey
            ? {
                watch: this.watch,
                gen,
                indexStamp,
                contentKey: scan.contentKey,
                cacheRoot: scan.cacheTree?.root,
                ignoreKey: ignoreKeyOf(root, indexPath),
                attributes: scan.attributes,
                differs: new Map(scan.differs.map((d) => [d.path, d])),
                gone: new Set(scan.gone),
                tree: result.tree!,
                skipped: pathMap(result.skipped),
                skippedStamps: result.skippedStamps && pathMap(result.skippedStamps),
                narrowed: 0,
                fullAt: Date.now(),
                fullMs: 0,
            }
            : undefined;
    }

    /**
     * What differs from Git's index (index-scan.ts), as lines for `update-index --index-info` on a copy of it: each
     * file read and stored (or known by its stamp), each left out with its reason in `result.skipped`, each gone taken
     * out. `restore`: entries to put back as the index records them (a file that differed and no longer does).
     */
    private async applyDiffers(differs: readonly Differs[], gone: readonly string[], result: TurnCapture, read: KnownFile[], inTime: () => void, restore: { path: string; mode: string; oid: string }[] = []): Promise<string[]> {
        const root = this.repo.root!;
        const zero = "0".repeat(this.repo.algo === "sha1" ? 40 : 64);
        const lines: string[] = [];
        /** Out of the copy: with any stages a conflict left, and whatever Git kept aside for it. */
        const remove = (path: string, special?: string) => {
            if (special === "entry") for (const stage of [1, 2, 3]) lines.push(`0 ${zero} ${stage}\t${path}\0`);
            lines.push(`0 ${zero}\t${path}\0`);
        };
        const put = (path: string, e: { mode: string; oid: string }, special?: string) => {
            if (special === "entry") for (const stage of [1, 2, 3]) lines.push(`0 ${zero} ${stage}\t${path}\0`);
            lines.push(`${e.mode} ${e.oid}\t${path}\0`);
        };
        const skip = (path: string, st: FileStat | undefined, reason: string) => {
            result.skipped[path] = reason;
            if (st) (result.skippedStamps ??= pathMap())[path] = stampOf(st).join(":");
        };
        for (const r of restore) put(r.path, r);
        for (const g of gone) {
            if (!safePath(g)) throw new Error("A repository path cannot be safely captured.");
            remove(g);
        }
        const toRead: (Seen & { special?: string; tracked: boolean })[] = [];
        for (const [i, d] of differs.entries()) {
            const path = d.path;
            if (!safePath(path.replace(/\/$/, ""))) throw new Error("A repository path cannot be safely captured.");
            const st: FileStat | undefined = d.stamp.length ? { kind: d.kind, dev: d.stamp[0]!, ino: d.stamp[1]!, mode: d.stamp[2]!, size: d.stamp[3]!, mtimeMs: d.stamp[4]!, ctimeMs: d.stamp[5]! } : undefined;
            if (d.kind === KIND.unreadable) {
                result.skipped[path] = "Unreadable path; not captured, change unknown.";
                if (d.tracked) remove(path, d.special);
                continue;
            }
            if (d.kind === KIND.missing) { if (d.tracked) remove(path, d.special); continue; }
            if (d.special === "gitlink") {
                // Not one of the repository's own worktrees, committed as though a submodule: a place of its own.
                if (d.kind === KIND.dir && !this.nested.has(path) && !hollow(join(root, path))) skip(path, st, NESTED);
                remove(path);
                continue;
            }
            if (d.kind === KIND.dir) {
                // A tracked file replaced by a directory is deleted; its new untracked children are entries of their own.
                if (d.tracked) { remove(path, d.special); continue; }
                if (this.nested.has(path)) continue;
                skip(path, st, NESTED);
                continue;
            }
            if (d.kind !== KIND.file && d.kind !== KIND.link) {
                skip(path, st, "Not a regular file.");
                if (d.tracked) remove(path, d.special);
                continue;
            }
            if (st!.size > MAX_SNAPSHOT_BYTES) {
                skip(path, st, "Over 10 MB; not captured, change unknown.");
                if (d.tracked) remove(path, d.special);
                continue;
            }
            const known = this.known.get(path);
            if (known && sameStamp(known.stamp, st!) && this.objects.has(known.entry.oid)) { put(path, known.entry, d.special); continue; }
            toRead.push({ path, st: st!, at: i, special: d.special, tracked: d.tracked });
        }
        for (let k = 0; k < toRead.length; k += READ_AT_ONCE) {
            const done = await Promise.allSettled(toRead.slice(k, k + READ_AT_ONCE).map(async ({ path, st, special, tracked }) => {
                const { buf, after } = await readChanged(join(root, path), st);
                if (!buf) { skip(path, st, "Unreadable, changed while being read, or over 10 MB; not captured."); if (tracked) remove(path, special); return; }
                inTime();
                if (!after || !sameStamp(stampOf(st), after)) { result.skipped[path] = "Changed while being read; not captured."; if (tracked) remove(path, special); return; }
                const mode = st.kind === KIND.link ? "120000" : st.mode & 0o100 ? "100755" : "100644", oid = blobId(buf, this.repo.algo);
                const had = this.known.get(path);
                const same = had?.entry.oid === oid && had.entry.mode === mode && had.entry.size === buf.length;
                const file: KnownFile = same ? (sameStamp(had.stamp, st) ? had : { path: had.path, stamp: stampOf(st), entry: had.entry }) : { path, stamp: stampOf(st), entry: { mode, oid, size: buf.length } };
                await this.objects.store(buf, "blob", file.entry.oid);
                read.push(file);
                put(path, file.entry, special);
            }));
            for (const d of done) if (d.status === "rejected") throw d.reason;
            if (this.objects.packFull) await this.objects.finishPack();
        }
        return lines;
    }

    /**
     * `lines` into this session's copy of Git's index (made afresh from it first, with `fresh`), and the tree git works
     * out from it into `result`: what was read goes to disk with the trees git makes (adopt), in one pack when there are
     * many (git needs neither to work the trees out: --missing-ok).
     */
    private async writeTrees(indexPath: string, lines: string[], fresh: boolean, result: TurnCapture, deadline: number, inTime: () => void) {
        const root = this.repo.root!;
        inTime();
        const index = join(this.objects.storage, "index");
        if (fresh) {
            // Opened as the scan opened it: a pipe put there since is no index (a copy would wait on it for good).
            const f = await open(indexPath, INDEX_OPEN);
            try {
                if (!(await f.stat()).isFile()) throw new Error("Could not read Git's index.");
                await writeFile(index, await f.readFile(), { mode: 0o600 });
            } finally {
                await f.close().catch(() => {});
            }
            await chmod(index, 0o600);
            // Whatever this session's own index held is gone: the whole capture starts afresh if it's taken next.
            this.indexEntries = new Map();
            this.folders = undefined;
            this.scan = undefined;
            this.index = undefined;
        }
        const made = join(this.objects.storage, `trees-${randomBytes(6).toString("hex")}`);
        await mkdir(made, { mode: 0o700 });
        try {
            const env = { GIT_NO_REPLACE_OBJECTS: "1", GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: made, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates([join(this.objects.storage, "objects"), objectsOf(indexPath)]) };
            const config = ["-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false", "-c", "core.sharedRepository=0600", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
            if (lines.length) {
                const update = await git(root, [...config, "update-index", "-z", "--index-info"], { input: lines.join(""), privateEnv: env, deadline });
                if (update.code || update.cut) throw new Error("Could not update the private snapshot index.");
            }
            const tree = await git(root, [...config, "write-tree", "--missing-ok"], { privateEnv: env, deadline });
            const oid = tree.out.toString().trim();
            if (tree.code || !OID.test(oid)) throw new Error("Could not write the private snapshot tree.");
            // The trees git made: this session's own objects, through the quota.
            await this.objects.adopt(made);
            this.lastTree = oid;
            result.tree = oid;
        } finally {
            await rm(made, { recursive: true, force: true }).catch(() => {});
        }
        result.incomplete = Object.keys(result.skipped).length > 0;
    }

    /**
     * Whether Git may store some file as other bytes than it holds (an attribute that converts, or core.autocrlf), so
     * that what its index records can't be taken for it: the attributes files (the repository's, its info/attributes, the
     * user's) are read for one; asked again only when one of them, or a config file, changes.
     */
    private async converts(root: string, indexPath: string, attributes: string[], deadline: number): Promise<boolean> {
        const home = process.env.HOME ?? "";
        const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
        const common = commonDirOf(indexPath);
        const configs = [join(common, "config"), join(dirname(indexPath), "config.worktree"), join(home, ".gitconfig"), join(xdg, "git", "config"), "/etc/gitconfig"];
        const files = [...attributes.map((p) => join(root, p)), join(common, "info", "attributes"), join(xdg, "git", "attributes"), "/etc/gitattributes", "/usr/local/etc/gitattributes", "/opt/homebrew/etc/gitattributes"];
        const key = [...configs, ...files].map((f) => `${f}:${stampAt(f)}`).join("\0");
        const had = convertsByRoot.get(root);
        if (had?.key === key) return had.converts;
        let converts = false;
        let excludes: string | undefined;
        const config = await git(root, ["config", "-z", "--get-regexp", "^(core\\.autocrlf|core\\.attributesfile|core\\.excludesfile)$"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
        if (config.code > 1 || config.cut) converts = true;
        for (const rec of config.out.toString("utf-8").split("\0").filter(Boolean)) {
            const nl = rec.indexOf("\n");
            const name = rec.slice(0, nl < 0 ? rec.length : nl).toLowerCase(), value = nl < 0 ? "" : rec.slice(nl + 1).trim();
            if (name === "core.autocrlf" && !["false", "no", "off", "0", ""].includes(value.toLowerCase())) converts = true;
            if (name === "core.attributesfile" && value) files.push(value.startsWith("~/") ? join(home, value.slice(2)) : value);
            if (name === "core.excludesfile" && value) excludes = value.startsWith("~/") ? join(home, value.slice(2)) : value;
        }
        const own = new Set(files.slice(0, attributes.length + 1));
        for (const f of files) {
            if (converts) break;
            // The folder's and its Git dir's not through a link (Git doesn't follow a link to a .gitattributes either);
            // the user's as Git finds them. One that's there and can't be read as a file (a pipe), or that's too big to
            // read: no telling, so it may convert.
            const r = await readRegular(f, MAX_SNAPSHOT_BYTES, !own.has(f));
            if (r === null) continue;
            if (!r?.buf) { converts = true; break; }
            for (const line of r.buf.toString("utf-8").split("\n")) {
                const t = line.trim();
                if (!t || t.startsWith("#")) continue;
                // An attribute that converts, set (not unset with -, or ! for unspecified); or a macro defined with one.
                if (t.split(/\s+/).slice(1).some((tok) => !/^[-!]/.test(tok) && CONVERTING.has(tok.split("=")[0]!)) || (t.startsWith("[attr]") && /\b(text|eol|crlf|filter|ident|working-tree-encoding)\b/.test(t))) { converts = true; break; }
            }
        }
        if (convertsByRoot.size >= 256 && !convertsByRoot.has(root)) convertsByRoot.delete(convertsByRoot.keys().next().value!);
        convertsByRoot.set(root, { key, converts, excludes });
        return converts;
    }

    /**
     * The folder as it is now. A whole capture (no earlier one to look only at what changed since, captureNarrowed)
     * can take longer than a turn waits for one: a turn's own budget gone, it's given up for that turn (incomplete,
     * as one out of time is), but it goes on (up to WHOLE_BUDGET_MS) and the next one starts from it, rather than
     * looking at everything again and running out of time again. Captures wait for it; nothing else runs meanwhile.
     */
    async capture(ending = false, quiet = false): Promise<TurnCapture | undefined> {
        const started = Date.now();
        const deadline = started + (this.options.budgetMs ?? this.options.turnBudgetMs ?? (ending ? END_BUDGET_MS : 2000));
        const late = (): TurnCapture => ({ incomplete: true, notes: ["Snapshot exceeded its time budget (2 seconds by default)."], skipped: pathMap(), durationMs: Date.now() - started, ...(this.repo.root ? { root: this.repo.root } : {}) });
        // One still going (a big repository on a busy machine): not waited for. A turn waiting the whole of its budget
        // for it, and the next turn for that, got no more than this.
        if (this.whole && !(await settlesBy(this.whole, Math.min(deadline, started + WHOLE_WAIT_MS)))) return late();
        if (this.indexedBase || this.options.budgetMs !== undefined) return this.captureBy(ending, quiet, deadline);
        const work = this.captureBy(ending, quiet, Math.max(deadline, started + WHOLE_BUDGET_MS));
        if (await settlesBy(work, deadline)) return work;
        const whole = (this.whole = work.then(() => undefined, () => undefined).finally(() => {
            if (this.whole === whole) this.whole = undefined;
        }));
        this.session.pending.add(whole);
        void whole.finally(() => this.session.pending.delete(whole));
        return late();
    }

    private async captureBy(ending: boolean, quiet: boolean, deadline: number): Promise<TurnCapture | undefined> {
        this.settledAt = 0;
        const same = await this.unchanged(quiet, ending);
        if (same) {
            // The worktrees as they are now all the same: the folder's watch doesn't see one made outside it (only Git's
            // own files change in it), and a turn takes one not listed as it began for one it made. No git while nothing
            // that decides them changed. Where git can't say, the list as it was.
            const listed = this.repo.root && this.worktreesListed ? await worktreeListOf(this.repo.root).get(this.repo.root, deadline).catch(() => undefined) : undefined;
            if (listed && this.repo.root) {
                this.worktrees = nearby(listed, this.repo.root);
                this.nested = insideRoot(this.worktrees, this.repo.root);
            }
            return same;
        }
        this.lookedCount++;
        let genAtStart: number | undefined;
        const started = Date.now();
        const result: TurnCapture = { incomplete: false, notes: [], skipped: pathMap(), durationMs: 0 };
        let narrowed = false;
        /** What's been read; known once its objects are on disk. */
        const read: KnownFile[] = [];
        const inTime = () => {
            if (this.session.stopped()) throw new Error("The snapshot session was closed.");
            if (Date.now() >= deadline) throw new Error("Snapshot exceeded its time budget (2 seconds by default).");
        };
        const attempt: CaptureAttempt = { result, read, inTime, deadline, started, plannedTrees: new Set(), touched: false, planning: false };
        try {
            inTime();
            const metadataEnv = { GIT_NO_REPLACE_OBJECTS: "1" };
            // The repository and its object format, as git last said, while nothing on the way to it has changed;
            // else asked again.
            let where = this.repo.located();
            if (!where) {
                const top = await git(this.repo.cwd, ["rev-parse", "--show-toplevel", "--show-object-format"], { deadline, privateEnv: metadataEnv });
                if (top.code !== 0) return undefined;
                // The format is the last line: a folder's name can hold a newline.
                const asked = top.out.toString().replace(/\n$/, "");
                const cut = asked.lastIndexOf("\n");
                where = this.repo.locate(asked.slice(0, cut), asked.slice(cut + 1).trim() === "sha256" ? "sha256" : "sha1");
            }
            this.repo.root = where.root;
            this.known = knownIn(this.repo.root);
            // The folder's watch (folder-watch.ts): taken once, again a while after one fails.
            if (this.watch && (this.watch.broken || this.watch.root !== this.repo.root)) { releaseWatch(this.watch); this.watch = undefined; }
            if (!this.watch && Date.now() - this.watchTried > 5 * 60_000) {
                this.watchTried = Date.now();
                this.watch = acquireWatch(this.repo.root, where.index ? dirname(where.index) : undefined);
            }
            this.repo.algo = where.algo;
            // Started on its worker (it walks every folder): the folder's files are read from when it's up, so a change
            // can't come before it's watched. A first capture runs on past the turn's budget anyway. Meanwhile, what
            // Git's own files say: the repository's other worktrees in its folder (places of their own, turn-places.ts,
            // not contents left out), this session's store, and what a capture from `git status` needs first.
            const watching = this.watch && !this.watch.broken && (!this.watch.healthy || this.options.holdWatch) ? settlesBy(Promise.all([this.watch.ready, this.options.holdWatch]), deadline) : undefined;
            const prepared = where.index && !this.indexedBase && this.watch && !this.watch.broken ? this.statusPrep(where.index, deadline) : undefined;
            prepared?.catch(() => {});
            const [listed] = await Promise.all([
                worktreeListOf(this.repo.root).get(this.repo.root, deadline),
                (async () => {
                    this.objects.ensure();
                    await this.objects.measureStore(inTime);
                })(),
                watching,
            ]);
            genAtStart = this.watch?.healthy ? this.watch.gen : undefined;
            result.root = this.repo.root;
            this.worktreesListed = listed !== undefined;
            this.worktrees = listed ? nearby(listed, this.repo.root) : [];
            this.nested = insideRoot(this.worktrees, this.repo.root);
            // Only what the folder's watch saw change since the last capture from Git's index, where that's enough.
            if (where.index && (await this.captureNarrowed(result, read, where.index, deadline, inTime, ending))) {
                narrowed = true;
                return result;
            }
            // Else from what `git status` says differs, where it can say: the first capture, and a refresh.
            if (where.index && (await this.captureFromStatus(result, read, where.index, deadline, inTime, ending, prepared))) {
                narrowed = true;
                return result;
            }
            await this.scanRepository(attempt, where, metadataEnv, genAtStart);
        } catch (e) {
            result.incomplete = true;
            result.notes.push((e as Error).message);
            // Out of time before the private index was touched, it's still as the last capture left it: the next one
            // updates what changed, rather than writing all of it again (and running out of time again).
            if (attempt.touched) {
                this.indexEntries = new Map();
                this.lastTree = undefined;
                this.scan = undefined;
            }
            // Its folders may be partway between two captures: worked out afresh next time.
            if (attempt.planning) this.folders = undefined;
            // What it read in the time it had isn't read again next time.
            await this.objects.writeOut().catch(() => {});
        } finally {
            for (const file of read) if (this.objects.has(file.entry.oid)) this.known.set(file.path, file);
            if (this.objects.saved) {
                await this.objects.harden(attempt.plannedTrees).catch(() => { result.incomplete = true; result.notes.push("Could not set snapshot storage permissions."); });
                await rm(join(this.objects.storage, "index.lock"), { force: true }).catch(() => {});
            }
            if (result.tree && Date.now() > deadline) {
                delete result.tree;
                result.incomplete = true;
                result.notes.push("Snapshot exceeded its time budget while finalizing storage.");
            }
            result.durationMs = Date.now() - started;
            // What a capture that finds nothing changed takes again (unchanged). A narrowed one says as of when it looked.
            if (!narrowed) {
                if (genAtStart !== undefined) this.rememberFast(genAtStart, Date.now(), result);
                else this.lastFast = undefined;
            }
            // One that went on past stop (a whole capture: capture): what it kept is let go of too.
            if (this.session.stopped()) this.dropCaptureCaches();
        }
        return result;
    }

    private async scanRepository(attempt: CaptureAttempt, where: Located, metadataEnv: Record<string, string>, genAtStart?: number) {
        const { result, read, inTime, deadline, started } = attempt;
        // Untracked files as git lists them (it knows what's ignored); then the tracked ones, from Git's index read
        // after that, so nothing there before the listing slips between the two. Where the index is known, it's
        // read and its files stat'ed alongside the listing, and that's kept if it wasn't written in the meantime.
        let early: { stamp: string; scan: Promise<IndexScan> } | undefined;
        const knownIndex = where.index;
        if (knownIndex && msTimesExact(knownIndex)) {
            const st = await lstat(knownIndex).catch(() => undefined);
            if (st) {
                early = { stamp: stampKey(st), scan: scanIndexFiles(this.repo.root!, knownIndex, where.algo === "sha1" ? 20 : 32, [], true, deadline) };
                early.scan.catch(() => {});
            }
        }
        const [others, indexAt] = await Promise.all([
            git(this.repo.root!, ["ls-files", "-z", "--others", "--exclude-standard"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: metadataEnv }),
            where.index ? { code: 0, out: Buffer.from(where.index) } : git(this.repo.root!, ["rev-parse", "--git-path", "index"], { deadline, privateEnv: metadataEnv }),
        ]);
        if (others.code || others.cut) throw new Error("The repository file list is unavailable or exceeds the snapshot budget.");
        // ls-files can succeed while warning that an untracked directory
        // could not be opened. That list cannot establish deletions.
        if (others.err.trim()) throw new Error(`The repository file list is incomplete: ${redact(others.err.trim())}`);
        const indexPath = indexAt.code ? undefined : resolve(this.repo.root!, indexAt.out.toString().replace(/\n$/, ""));
        if (indexPath) where.index = indexPath;
        // Git's index as the base: what differs from it is read, and the rest is what it records, so nothing of the
        // files that haven't changed is held here (index-scan.ts). The whole capture below where that can't be.
        if (indexPath && (await this.captureIndexed(result, read, others.out, indexPath, deadline, inTime, genAtStart ?? -1, indexPath === knownIndex ? early : undefined))) {
            if (this.indexedBase) this.indexedBase.fullMs = Date.now() - started;
            return;
        }
        this.indexedBase = undefined;
        const index = indexPath ? await this.readIndex(indexPath) : undefined;
        let tracked: string[], modeAt: (path: string) => string | undefined;
        /** What names the tracked list (statFiles): the index's stamp, or what git listed. */
        let listId: string;
        if (index) {
            listId = this.index!.stamp;
            tracked = index.paths;
            modeAt = (path) => modeOf(index, path);
        } else {
            // A split or sparse index: as git lists it.
            const listing = await git(this.repo.root!, ["ls-files", "-z", "--stage", "--cached"], { maxBytes: 16 * 1024 * 1024, deadline, privateEnv: metadataEnv });
            if (listing.code || listing.cut) throw new Error("The repository file list is unavailable or exceeds the snapshot budget.");
            const modes = new Map<string, string>();
            for (const record of listing.out.toString("utf-8").split("\0")) {
                if (!record) continue;
                const staged = /^(\d{6}) [0-9a-f]+ \d\t/.exec(record);
                if (!staged) throw new Error("Unrecognized repository file entry.");
                modes.set(record.slice(staged[0].length), staged[1]!);
            }
            tracked = [...modes.keys()];
            modeAt = (path) => modes.get(path);
            // The same listing (paths, modes, ids and stages), the same list.
            listId = `ls:${listing.out.length}:${Bun.hash(listing.out).toString(36)}`;
        }
        const untracked = others.out.toString("utf-8").split("\0").filter((p) => p && modeAt(p) === undefined);
        return this.scanFiles(attempt, { index, indexPath, tracked, untracked, modeAt, listId });
    }

    private async scanFiles(attempt: CaptureAttempt, list: FileList) {
        const { result, inTime, deadline } = attempt;
        const { tracked, untracked, index, indexPath, listId } = list;
        let entries = new Map<string, Entry>();
        /** Where in the lists something was left out, or couldn't be read: looked at again next time, whatever its stat. */
        const recheck: number[] = [];
        const skip = (path: string, st: FileStat, reason: string, at: number) => {
            recheck.push(at);
            result.skipped[path] = reason;
            (result.skippedStamps ??= pathMap())[path] = stampOf(st).join(":");
        };
        const root = this.repo.root!;
        const msExact = index ? msTimesExact(indexPath!) : false;
        const asIs = storedAsIsIn(root);
        const trackedId = `${root}\0${listId}`;
        const { kinds, stamps } = await statFiles(root, trackedId, tracked, untracked, deadline, inTime);
        inTime();
        const n = tracked.length + untracked.length;
        const pathAt = (i: number) => (i < tracked.length ? tracked[i]! : untracked[i - tracked.length]!);
        // What's known to be stored as it is holds while the attributes files are as they were.
        const attrs: string[] = [infoAttributes(indexPath)];
        for (let i = 0; i < n; i++) {
            const p = pathAt(i);
            if (p === ".gitattributes" || p.endsWith("/.gitattributes")) attrs.push(`${p}:${kinds[i]}:${stamps.subarray(i * 6, i * 6 + 6).join(":")}`);
        }
        const attrsKey = attrs.join("\0");
        if (asIs.attrs !== attrsKey) {
            asIs.paths.clear();
            asIs.attrs = attrsKey;
        }
        // The same lists as the last capture's: only paths whose stat moved since, or that it left out, are looked
        // at; the rest are as it found them (its entries and omissions). Unchanged, that's no more than comparing
        // two arrays.
        const last = this.scan;
        let only: number[] | undefined;
        if (last && this.lastTree && last.trackedId === trackedId && last.kinds.length === n && sameList(last.untracked, untracked)) {
            only = [...last.recheck];
            const was = last.stamps;
            for (let i = 0; i < n; i++) {
                const o = i * 6;
                if (kinds[i] !== last.kinds[i] || stamps[o] !== was[o] || stamps[o + 1] !== was[o + 1] || stamps[o + 2] !== was[o + 2] || stamps[o + 3] !== was[o + 3] || stamps[o + 4] !== was[o + 4] || stamps[o + 5] !== was[o + 5]) only.push(i);
            }
            only = [...new Set(only)];
            entries = only.length ? new Map(this.indexEntries) : this.indexEntries;
            Object.assign(result.skipped, last.skipped);
            if (last.skippedStamps) result.skippedStamps = pathMap(last.skippedStamps);
        }
        const pace = new Pace();
        const files = { entries, recheck, skip, root, msExact, asIs, kinds, stamps, n, pathAt, only, pace };
        await this.readFiles(attempt, list, files);
        inTime();
        await this.updateIndex(attempt, files);
        await this.objects.writeOut();
        this.indexEntries = entries;
        this.scan = { trackedId, untracked, kinds, stamps, recheck, skipped: pathMap(result.skipped), skippedStamps: result.skippedStamps && pathMap(result.skippedStamps) };
        result.tree = this.lastTree;
        result.incomplete = Object.keys(result.skipped).length > 0;
    }

    private async readFiles(attempt: CaptureAttempt, list: FileList, files: ScanFiles) {
        const { result, inTime, deadline, read } = attempt;
        const { tracked, index, modeAt } = list;
        const { entries, recheck, skip, root, msExact, asIs, kinds, stamps, n, pathAt, only, pace } = files;
        /** Tracked files not known by this stamp: Git's index may already have them. */
        const candidates: Seen[] = [];
        const toRead: Seen[] = [];
        /** Files as Git's index has them, whose attributes are yet to be asked about. */
        const unverified: (Seen & { entry: Entry })[] = [];
        for (let k = 0, count = only ? only.length : n; k < count; k++) {
            if ((k & 1023) === 1023) {
                inTime();
                if (pace.due) await pace.rest();
            }
            const i = only ? only[k]! : k;
            const isTracked = i < tracked.length;
            const path = pathAt(i);
            if (only) {
                entries.delete(path);
                delete result.skipped[path];
                if (result.skippedStamps) delete result.skippedStamps[path];
            }
            const known = this.known.get(path);
            if (!known && !safePath(path)) throw new Error("A repository path cannot be safely captured.");
            const kind = kinds[i]!, o = i * 6;
            // Snapshots must distinguish deletion from a path they cannot read.
            if (kind === KIND.unreadable) { result.skipped[path] = "Unreadable path; not captured, change unknown."; recheck.push(i); continue; }
            if (kind === KIND.missing) continue; // A tracked file deleted from disk.
            if (known && sameAt(known.stamp, stamps, o) && (known.borrowed || this.objects.has(known.entry.oid))) { entries.set(known.path, known.entry); continue; }
            const st = statAt(kinds, stamps, i);
            if (kind !== KIND.file && kind !== KIND.link) {
                // A tracked file replaced by a directory is deleted; its new
                // untracked children are separate entries, not a nested repo.
                const mode = isTracked ? modeAt(path) : undefined;
                if (kind === KIND.dir && mode !== undefined && mode !== "160000") continue;
                if (kind === KIND.dir && this.nested.has(path)) continue;
                if (kind === KIND.dir && mode === "160000" && hollow(join(this.repo.root ?? this.repo.cwd, path))) continue;
                skip(path, st, kind === KIND.dir ? NESTED : "Not a regular file.", i);
                continue;
            }
            // A file of any size can be taken from Git's index; one to read, only up to the limit.
            if (isTracked && index && msExact) {
                // As Git last recorded it: its blob is the one the index names, once its attributes are known to
                // store it as it is.
                const oid = cleanBlobMs(index, path, { kind: kind === KIND.link ? "link" : "file", mode: st.mode, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
                if (oid) {
                    const entry: Entry = { mode: kind === KIND.link ? "120000" : st.mode & 0o100 ? "100755" : "100644", oid, size: st.size };
                    if (asIs.paths.has(path)) entries.set(path, entry);
                    else unverified.push({ path, st, at: i, entry });
                    continue;
                }
            } else if (isTracked && index) {
                candidates.push({ path, st, at: i });
                continue;
            }
            if (st.size > MAX_SNAPSHOT_BYTES) skip(path, st, "Over 10 MB; not captured, change unknown.", i);
            else toRead.push({ path, st, at: i });
        }
        // Ones whose attributes haven't been asked about yet: asked now, and known for this repository from then.
        if (unverified.length) {
            const stored = await this.storedAsIs(unverified.map((u) => u.path), deadline, new Map(unverified.map((u) => [u.path, u.entry.oid])));
            for (const u of unverified) {
                if (stored.has(u.path)) {
                    asIs.paths.add(u.path);
                    entries.set(u.path, u.entry);
                } else if (u.st.size > MAX_SNAPSHOT_BYTES) skip(u.path, u.st, "Over 10 MB; not captured, change unknown.", u.at);
                else toRead.push(u);
            }
        }
        // Files as Git last recorded them have the blob its index names: taken from there, not read and hashed.
        if (candidates.length) {
            const taken = await this.fromIndex(index!, candidates, deadline);
            for (const c of candidates) {
                const file = taken.get(c.path);
                if (file) entries.set(c.path, file.entry);
                else if (c.st.size > MAX_SNAPSHOT_BYTES) skip(c.path, c.st, "Over 10 MB; not captured, change unknown.", c.at);
                else toRead.push(c);
            }
        }
        for (let k = 0; k < toRead.length; k += READ_AT_ONCE) {
            const done = await Promise.allSettled(toRead.slice(k, k + READ_AT_ONCE).map(async ({ path, st, at }) => {
                const { buf, after } = await readChanged(join(root, path), st);
                if (!buf) { skip(path, st, "Unreadable, changed while being read, or over 10 MB; not captured.", at); return; }
                inTime();
                if (!after || !sameStamp(stampOf(st), after)) { result.skipped[path] = "Changed while being read; not captured."; recheck.push(at); return; }
                const mode = st.kind === KIND.link ? "120000" : st.mode & 0o100 ? "100755" : "100644", oid = blobId(buf, this.repo.algo);
                // The same as another session knows it: its strings are kept, not a copy of them.
                const had = this.known.get(path);
                const same = had?.entry.oid === oid && had.entry.mode === mode && had.entry.size === buf.length;
                const stamp = stampOf(st);
                const file: KnownFile = same ? (sameStamp(had.stamp, st) && !had.borrowed ? had : { path: had.path, stamp, entry: had.entry }) : { path, stamp, entry: { mode, oid, size: buf.length } };
                await this.objects.store(buf, "blob", file.entry.oid);
                read.push(file);
                entries.set(file.path, file.entry);
            }));
            for (const d of done) if (d.status === "rejected") throw d.reason;
            if (this.objects.packFull) await this.objects.finishPack();
        }
    }

    private async updateIndex(attempt: CaptureAttempt, files: Pick<ScanFiles, "entries" | "only" | "pathAt" | "pace">) {
        const { inTime, deadline } = attempt;
        const { entries, only, pathAt, pace } = files;
        const updates: string[] = [];
        const changed: string[] = [];
        const compare = (path: string) => {
            const e = entries.get(path), was = this.indexEntries.get(path);
            if (!e) {
                if (!was) return;
                updates.push(`0 ${"0".repeat(this.repo.algo === "sha1" ? 40 : 64)}\t${path}\0`);
            } else if (was?.oid !== e.oid || was.mode !== e.mode) updates.push(`${e.mode} ${e.oid}\t${path}\0`);
            else return;
            changed.push(path);
        };
        // Only what was looked at can differ from the last capture.
        if (only) for (const i of only) compare(pathAt(i));
        else {
            for (const path of this.indexEntries.keys()) if (!entries.has(path)) compare(path);
            for (const path of entries.keys()) compare(path);
        }
        // Nothing changed since the last one: it's the same tree.
        if (updates.length || !this.lastTree) {
            // The folders as the last capture left them, and what's changed since; or, the first time or after a
            // failure, all of them afresh.
            attempt.planning = true;
            const fresh = !this.folders || !this.lastTree;
            if (fresh) this.folders = folder();
            await placeFiles(this.folders!, fresh ? entries.keys() : changed, entries, inTime, pace);
            const planned = await treeObjects(this.folders!, this.repo.algo, inTime, pace);
            attempt.plannedTrees = new Set(planned.objects.keys());
            for (const [oid, bytes] of planned.objects) {
                inTime();
                await this.objects.store(bytes, "tree", oid);
            }
            await this.objects.writeOut();
            // Reset only on first use/reopen or after a failed index update.
            // Afterwards update just changed paths; object/stat caches avoid rehashing.
            // From here the private index may not be what indexEntries says: a failure has it written afresh.
            attempt.touched = true;
            if (!this.indexEntries.size) {
                const reset = await this.objects.run(["read-tree", "--empty"], deadline);
                if (reset.code) throw new Error("Could not initialize the private snapshot index.");
            }
            if (updates.length) {
                const update = await this.objects.run(["update-index", "-z", "--index-info"], deadline, updates.join(""));
                if (update.code || update.cut) throw new Error("Could not update the private snapshot index.");
            }
            // Blobs taken from Git's index are in the repository's objects, not these.
            const tree = await this.objects.run(["write-tree", "--missing-ok"], deadline);
            const oid = tree.out.toString().trim();
            if (tree.code || oid !== planned.root) throw new Error("Could not write the private snapshot tree.");
            this.lastTree = oid;
        }
    }

    /**
     * While a turn runs, the trees on the way to what it changes are read ahead, a second after a change: at its end
     * they're known, and the capture the next prompt waits for edits them without asking git (on a busy machine, a
     * second or more for each). Only along the paths the watch saw change, at most WARM_MAX_PATHS of them.
     */
    listenForWarming() {
        this.stopWarming?.();
        const w = this.watch;
        if (!w?.healthy) return;
        this.stopWarming = w.onChange(() => {
            if (this.warmTimer) return;
            this.warmTimer = setTimeout(() => {
                this.warmTimer = undefined;
                void this.warmTrees();
            }, 1000);
            this.warmTimer.unref?.();
        });
    }

    private async warmTrees() {
        const base = this.indexedBase, w = this.watch, root = this.repo.root;
        if (this.warming || this.session.stopped() || !this.session.active() || !base || !w?.healthy || !root || base.watch !== w) return;
        const paths = w.changedSince(base.gen);
        if (!paths || paths.length > WARM_MAX_PATHS) return;
        this.warming = true;
        const hashBytes = this.repo.algo === "sha1" ? 20 : 32;
        const deadline = Date.now() + 30_000;
        try {
            for (const path of paths) {
                let tree = base.tree;
                const parts = path.split("/");
                for (let i = 0; i < parts.length - 1 && !this.session.stopped(); i++) {
                    const e = parseTree(await this.objects.readTree(root, tree, deadline), hashBytes).get(Buffer.from(parts[i]!, "utf-8").toString("latin1"));
                    if (e?.mode !== "40000") break;
                    tree = e.oid.toString("hex");
                }
            }
        } catch {
            // Read again at the turn's end, as without this.
        } finally {
            this.warming = false;
        }
    }

}
