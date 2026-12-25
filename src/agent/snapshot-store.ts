// The git objects a session's snapshots are kept in: written in this process, packed as the turn ends, read back to compare.
//
// Git's loose object format is zlib(header + bytes); hashing/compressing in
// process avoids a subprocess per file and preserves the bytes on disk.

import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "fs/promises";
import { basename, dirname, join } from "path";
import { deflateSync, inflateSync } from "zlib";
import { randomBytes } from "crypto";
import { MAX_SNAPSHOT_BYTES } from "./checkpoints";
import { blobId, blobs, git, gitEnvironment, type Change, type Entry } from "../git/changes";
import { gitArgv } from "../util/git";
import { MAX_DIFF_INPUT, textOf } from "../git/diffs";
import { normalizeLf, sameEntry } from "./turn-baseline";
import { editTree, ObjectReader, parseTree, type TreeEdit } from "./tree-edit";
import type { TurnCapture } from "./turn-record";
import { safePath, type SnapshotRepository, objectsOf, alternates } from "./snapshot-paths";

/**
 * A capture with this many new objects, or this many bytes of them, writes one pack rather than a file for each. Creating a
 * small file costs more than reading and compressing one, and on disk it takes a whole block.
 */
const PACK_FROM_OBJECTS = 256;
const PACK_FROM_BYTES = 8 * 1024 * 1024;
/** A pack is finished at this size, and another begun. */
const PACK_MAX_BYTES = 64 * 1024 * 1024;

export const MAX_SNAPSHOT_STORE_BYTES = 256 * 1024 * 1024;
/** Past this many versions to keep from the repository's objects, they're copied as one pack (keep). */
const PACK_KEEP_FROM = 64;
/**
 * Trees read or written by editTrees, by id: a tree's id names its bytes, whichever repository it's in. A turn's
 * capture edits the last one's trees along a few paths, so most it reads are here, and no git is started for them.
 */
const treeBodies = new Map<string, Buffer>();
let treeBytes = 0;
const TREE_CACHE_BYTES = 32 * 1024 * 1024;
/** A session's object reader goes after this long unused, and is started again after this long at most. */
const READER_IDLE_MS = 60_000;
/**
 * Readers kept open across the whole server, every session's together. Each holds a `git cat-file`; a session whose
 * reader was let go starts another when it next reads (a couple of milliseconds).
 */
const READERS_MAX = 2;
type SessionReader = {
    key: string;
    reader: ObjectReader;
    queue: Promise<unknown>;
    idle?: ReturnType<typeof setTimeout>;
    /** Reads running or waiting their turn: one with any isn't let go. */
    jobs: number;
    /** When its last read ended. */
    readAt?: number;
};
/** Every session's open reader, the one used longest ago first. */
const openReaders = new Set<SessionReader>();
function readerUsed(r: SessionReader) {
    openReaders.delete(r);
    openReaders.add(r);
}
/**
 * At most `room` readers open: the ones used longest ago that aren't reading (or waiting to) are let go. While every
 * reader is reading, more stay open, and trimReaders lets them go once they've been idle a moment.
 */
function keepReaders(room: number) {
    for (const r of [...openReaders]) {
        if (openReaders.size <= room) return;
        if (!r.jobs) r.reader.close();
    }
}
/**
 * Readers past the limit (opened while every other one was reading) go once they've been idle this long. Not at once:
 * a session walking trees reads one after another, and its reader is idle between two of its reads for a moment.
 */
const READERS_GRACE_MS = 1000;
let trimming: ReturnType<typeof setTimeout> | undefined;
/** Back to the limit, by the readers used longest ago that have been idle for READERS_GRACE_MS, checked again until it is. */
function trimReaders() {
    if (trimming || openReaders.size <= READERS_MAX) return;
    trimming = setTimeout(() => {
        trimming = undefined;
        const now = Date.now();
        for (const r of [...openReaders]) {
            if (openReaders.size <= READERS_MAX) break;
            if (!r.jobs && now - (r.readAt ?? 0) >= READERS_GRACE_MS) r.reader.close();
        }
        trimReaders();
    }, READERS_GRACE_MS);
    trimming.unref?.();
}
/** How many readers are open now, every session's together: for tests. */
export function openReaderCount(): number {
    return openReaders.size;
}
const READER_MAX_MS = 60 * 60_000;
function rememberTree(oid: string, body: Buffer) {
    if (treeBodies.has(oid) || body.length > TREE_CACHE_BYTES / 8) return;
    treeBodies.set(oid, body);
    treeBytes += body.length;
    for (const [old, b] of treeBodies) {
        if (treeBytes <= TREE_CACHE_BYTES) break;
        treeBodies.delete(old);
        treeBytes -= b.length;
    }
}

/** An object as a pack holds it: its type and size, then its bytes compressed, with no header. */
function packEntry(type: "blob" | "tree", raw: Buffer): Buffer[] {
    let size = raw.length;
    let byte = ((type === "tree" ? 2 : 3) << 4) | (size % 16);
    size = Math.floor(size / 16);
    const head: number[] = [];
    while (size > 0) {
        head.push(byte | 0x80);
        byte = size % 128;
        size = Math.floor(size / 128);
    }
    head.push(byte);
    return [Buffer.from(head), deflateSync(raw, { level: 1 })];
}

/** The object ids a pack's index lists (version 2), or none if it isn't a whole one. */
function packIndexOids(index: Buffer, hashBytes: number): string[] {
    const names = 8 + 256 * 4;
    if (index.length < names || index.readUInt32BE(0) !== 0xff744f63 || index.readUInt32BE(4) !== 2) return [];
    const count = index.readUInt32BE(8 + 255 * 4);
    // Each object's id, checksum and place, then what the pack and the index themselves hash to.
    if (index.length < names + count * (hashBytes + 8) + 2 * hashBytes) return [];
    return Array.from({ length: count }, (_, i) => index.toString("hex", names + i * hashBytes, names + (i + 1) * hashBytes));
}

/**
 * Up to this size a file is read, and an object written, without waiting on each step: a few syscalls on what's
 * in memory anyway, where each step's wait for its turn on a busy machine (tens of ms each, at 30 sessions on 4
 * cores) costs far more. Bigger ones go a step at a time, so the server's thread isn't held for long.
 */
export const AT_ONCE_BYTES = 256 * 1024;

/** An object's id from its type and bytes. */
function objectId(type: string, buf: Buffer, algo: "sha1" | "sha256"): string {
    const h = new Bun.CryptoHasher(algo);
    h.update(`${type} ${buf.length}\0`);
    h.update(buf);
    return h.digest("hex");
}

export class SnapshotStore {
    private hardened = new Set<string>();
    /** The objects on disk, and which kind each is. */
    private stored = new Map<string, "loose" | "pack">();
    /** New objects of the capture under way, until it's known how many there are. */
    private unwritten = new Map<string, { type: "blob" | "tree"; raw: Buffer }>();
    private unwrittenBytes = 0;
    /** Many new objects: the pack they're going into, in memory until it's finished. */
    private pack?: { chunks: Buffer[]; bytes: number; oids: Set<string> };
    private objectBytes?: number;
    saved = false;
    /** This session's reader of objects (readTree): kept between captures, while it's used. */
    private reader?: SessionReader;
    readonly storage: string;

    constructor(private readonly dir: string, private readonly repo: SnapshotRepository, private readonly options: { maxStoreBytes?: number } = {}) {
        this.storage = join(dir, "turn-snapshots");
    }

    has(oid: string) {
        return this.stored.has(oid);
    }

    get packFull() {
        return (this.pack?.bytes ?? 0) >= PACK_MAX_BYTES;
    }

    closeReader() {
        this.reader?.reader.close();
    }

    ensure() {
        if (this.saved) return;
        for (const path of [dirname(this.dir), this.dir, this.storage, join(this.storage, "objects")]) {
            mkdirSync(path, { recursive: true, mode: 0o700 });
            chmodSync(path, 0o700);
        }
        this.saved = true;
    }

    env(): Record<string, string> {
        return { GIT_NO_REPLACE_OBJECTS: "1", GIT_INDEX_FILE: join(this.storage, "index"), GIT_OBJECT_DIRECTORY: join(this.storage, "objects") };
    }

    /** The ordinary runner clears inherited repository variables before applying these. */
    run(args: string[], deadline: number, input?: string) {
        return git(this.repo.root ?? this.repo.cwd, ["-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false", "-c", "core.sharedRepository=0600", ...args], { privateEnv: this.env(), input, deadline });
    }

    /**
     * What a turn changed, before and after, as this session's own objects. Files Git's index had as they were were
     * taken from the repository's objects (fromIndex): the ones the turn changed are copied in now, while the
     * repository still has them, so its diff doesn't depend on them later.
     */
    async keep(changes: Change[], root: string, deadline: number, trees: string[] = []) {
        // What's there already counts toward the limit, on a reopened session with nothing captured yet too.
        this.ensure();
        await this.measureStore(() => {});
        const borrowed = new Set<string>();
        const mine = (oid: string) => this.stored.has(oid) || this.unwritten.has(oid) || !!this.pack?.oids.has(oid);
        for (const c of changes) for (const e of [c.old, c.now]) if (e && e.mode !== "160000" && !mine(e.oid)) borrowed.add(e.oid);
        for (const t of trees) if (!mine(t)) borrowed.add(t);
        if (!borrowed.size) return;
        let missing = 0;
        let take = [...borrowed];
        // Many: one pack made by git from the repository's own objects, checked as it's indexed (a turn that changed
        // 12,000 files: three processes, not one read for every few files). Up to the size a file is read to (a bigger
        // one was only ever taken from the index, and isn't shown as a diff).
        if (borrowed.size > PACK_KEEP_FROM) {
            const sized = await git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: take.join("\n") + "\n", deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } });
            const found = new Set<string>();
            take = [];
            for (const line of sized.out.toString().split("\n")) {
                const [oid, type, size] = line.split(" ");
                if (!oid || (type !== "blob" && type !== "tree") || !borrowed.has(oid)) continue;
                found.add(oid);
                if (type === "tree" || Number(size) <= MAX_SNAPSHOT_BYTES) take.push(oid);
            }
            missing = borrowed.size - found.size;
            if (!take.length || (await this.packFrom(root, take, deadline).then(() => true, () => false))) {
                if (missing) throw new Error(`${missing} of this turn's file versions could not be kept; their diffs may be unavailable.`);
                return;
            }
        }
        // Else read and stored here, a batch at a time.
        const wanted = new Map(take.map((oid) => [oid, 0]));
        // A batch at a time, each well within what one read takes.
        const batches: string[][] = [[]];
        for (const [oid] of wanted) {
            if (batches.at(-1)!.length >= 64) batches.push([]);
            batches.at(-1)!.push(oid);
        }
        try {
            for (const batch of batches) {
                // Trees read on the way to what changed are known already; the rest from this session's reader.
                const found = new Map<string, { type: string; buf?: Buffer }>();
                const ask: string[] = [];
                for (const oid of batch) {
                    const tree = treeBodies.get(oid);
                    if (tree) found.set(oid, { type: "tree", buf: tree });
                    else ask.push(oid);
                }
                // A blob bigger than a file is read to comes without its bytes, and is left out (as above).
                if (ask.length) for (const [oid, o] of await this.withReader(root, deadline, (r) => r.readAll(ask, MAX_SNAPSHOT_BYTES))) found.set(oid, o);
                for (const oid of batch) {
                    const o = found.get(oid), type = o?.type;
                    if (type === "blob" && !o!.buf) continue;
                    // Its bytes, whatever the repository holds under that name.
                    if (!o?.buf || (type !== "blob" && type !== "tree") || objectId(type, o.buf, this.repo.algo) !== oid) { missing++; continue; }
                    await this.store(o.buf, type, oid);
                }
            }
        } finally {
            await this.writeOut();
        }
        if (missing) throw new Error(`${missing} of this turn's file versions could not be kept; their diffs may be unavailable.`);
    }

    /**
     * `oids` from the repository's objects into this session's own, as one pack: `git pack-objects` writes it (no delta
     * search: it's done once), `index-pack` checks every object against its id as it indexes it, and its bytes count
     * toward the quota. Throws, leaving nothing behind, when any of that fails.
     */
    private async packFrom(root: string, oids: string[], deadline: number) {
        const folder = join(this.storage, "objects", "pack");
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await chmod(folder, 0o700);
        const tmp = join(folder, `keep-${randomBytes(6).toString("hex")}`);
        const tmpPack = `${tmp}.pack.tmp`, tmpIndex = `${tmp}.idx.tmp`;
        let reserved = 0;
        try {
            const proc = Bun.spawn(gitArgv(["-c", "pack.writeReverseIndex=false", "pack-objects", "-q", "--stdout", "--window=0", "--depth=0"]), {
                cwd: root, env: gitEnvironment({ privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }), stdin: new TextEncoder().encode(oids.join("\n") + "\n"), stdout: Bun.file(tmpPack), stderr: "ignore",
            });
            const timer = setTimeout(() => proc.kill(), Math.max(0, deadline - Date.now()));
            const code = await proc.exited.finally(() => clearTimeout(timer));
            if (code !== 0) throw new Error("git pack-objects failed");
            await chmod(tmpPack, 0o600);
            const { size } = await lstat(tmpPack);
            const hashBytes = this.repo.algo === "sha1" ? 20 : 32;
            const bytes = size + oids.length * (hashBytes + 8) + 8 + 256 * 4 + 2 * hashBytes;
            this.reserve(bytes);
            reserved = bytes;
            const made = await this.run(["-c", "pack.writeReverseIndex=false", "index-pack", "--index-version=2", "-o", tmpIndex, tmpPack], deadline);
            if (made.code) throw new Error("Could not index the kept versions' pack.");
            const name = join(folder, `pack-${made.out.toString().trim().split(/\s+/).pop()}`);
            await chmod(tmpIndex, 0o600);
            await rename(tmpPack, `${name}.pack`);
            await rename(tmpIndex, `${name}.idx`);
        } catch (e) {
            await rm(tmpPack, { force: true }).catch(() => {});
            await rm(tmpIndex, { force: true }).catch(() => {});
            this.objectBytes! -= reserved;
            throw e;
        }
        for (const oid of oids) this.stored.set(oid, "pack");
    }

    /** Now, on the file system's clock (a file's ctime just written), in nanoseconds: what changes after it is newer. */
    async clock(): Promise<bigint | undefined> {
        try {
            this.ensure();
            const at = join(this.storage, "clock");
            // At once: on a busy machine each wait for the event loop's turn is what a turn's start costs.
            writeFileSync(at, "", { mode: 0o600 });
            return lstatSync(at, { bigint: true }).ctimeNs;
        } catch {
            return undefined;
        }
    }

    /** Scan once on reopen; failed captures' objects and temporary files count too. */
    async measureStore(inTime: () => void) {
        if (this.objectBytes !== undefined) return;
        let bytes = 0;
        const stored = new Map<string, "loose" | "pack">();
        const objects = join(this.storage, "objects");
        const walk = async (dir: string) => {
            const names = await readdir(dir);
            inTime();
            const stats = await Promise.all(names.map((name) => lstat(join(dir, name))));
            for (let i = 0; i < names.length; i++) {
                const name = names[i]!, path = join(dir, name), st = stats[i]!;
                if (st.isDirectory()) { await walk(path); continue; }
                bytes += st.size;
                if (!st.isFile()) continue;
                if (dir !== objects && /^[0-9a-f]{2}$/.test(basename(dir)) && /^[0-9a-f]+$/.test(name)) stored.set(basename(dir) + name, "loose");
                // A pack counts once both of its files are there.
                if (basename(dir) === "pack" && name.endsWith(".idx") && names.includes(`${name.slice(0, -4)}.pack`)) {
                    for (const oid of packIndexOids(await readFile(path), this.repo.algo === "sha1" ? 20 : 32)) stored.set(oid, "pack");
                }
            }
        };
        await walk(objects);
        inTime();
        this.objectBytes = bytes;
        this.stored = stored;
    }

    async store(buf: Buffer, type: "blob" | "tree" = "blob", oid = blobId(buf, this.repo.algo)): Promise<string> {
        const kept = this.stored.get(oid);
        if (kept) {
            const folder = join(this.storage, "objects", oid.slice(0, 2));
            const path = join(folder, oid.slice(2));
            if (kept === "loose" && !this.hardened.has(path)) {
                await chmod(folder, 0o700);
                await chmod(path, 0o600);
                this.hardened.add(path);
            }
            return oid;
        }
        if (this.unwritten.has(oid) || this.pack?.oids.has(oid)) return oid;
        // No Git filters or EOL conversion: precisely the object format used
        // by hash-object --no-filters, with a bounded read of the source file.
        this.unwritten.set(oid, { type, raw: buf });
        this.unwrittenBytes += buf.length;
        if (this.pack || this.unwritten.size >= PACK_FROM_OBJECTS || this.unwrittenBytes >= PACK_FROM_BYTES) this.intoPack();
        return oid;
    }

    private reserve(bytes: number) {
        const limit = this.options.maxStoreBytes ?? MAX_SNAPSHOT_STORE_BYTES;
        if (this.objectBytes! + bytes > limit) throw new Error("Snapshot storage limit reached (256 MiB per session by default).");
        this.objectBytes! += bytes;
    }

    /** What's waiting goes into the pack being made. */
    private intoPack() {
        // On disk it's this and its index: a line there for each object, and what each of the two has anyway.
        const hashBytes = this.repo.algo === "sha1" ? 20 : 32;
        const whole = 12 + hashBytes + 8 + 256 * 4 + 2 * hashBytes;
        if (!this.pack) {
            this.reserve(whole);
            this.pack = { chunks: [], bytes: whole, oids: new Set() };
        }
        const pack = this.pack;
        for (const [oid, { type, raw }] of this.unwritten) {
            const entry = packEntry(type, raw);
            const size = entry[0]!.length + entry[1]!.length;
            this.reserve(size + hashBytes + 8);
            pack.chunks.push(...entry);
            pack.bytes += size + hashBytes + 8;
            pack.oids.add(oid);
            this.unwritten.delete(oid);
        }
        this.unwrittenBytes = 0;
    }

    /** Puts the pack in the object folder with its index, for git to find. */
    async finishPack() {
        const pack = this.pack;
        this.pack = undefined;
        if (!pack) return;
        if (!pack.oids.size) { this.objectBytes! -= pack.bytes; return; }
        const header = Buffer.alloc(12);
        header.write("PACK");
        header.writeUInt32BE(2, 4);
        header.writeUInt32BE(pack.oids.size, 8);
        const hash = new Bun.CryptoHasher(this.repo.algo);
        hash.update(header);
        for (const chunk of pack.chunks) hash.update(chunk);
        const digest = hash.digest() as Buffer;
        const folder = join(this.storage, "objects", "pack");
        const name = join(folder, `pack-${digest.toString("hex")}`);
        const tmp = `${name}.${randomBytes(4).toString("hex")}`;
        const tmpPack = `${tmp}.pack.tmp`, tmpIndex = `${tmp}.idx.tmp`;
        try {
            await mkdir(folder, { recursive: true, mode: 0o700 });
            await chmod(folder, 0o700);
            await writeFile(tmpPack, Buffer.concat([header, ...pack.chunks, digest]), { mode: 0o600 });
            // Its own deadline: what's read so far is worth keeping when the capture has run out of time.
            const made = await this.run(["-c", "pack.writeReverseIndex=false", "index-pack", "--index-version=2", "-o", tmpIndex, tmpPack], Date.now() + 10_000);
            if (made.code) throw new Error("Could not index the private snapshot pack.");
            // Git writes an index in place and leaves it readable by all: it gets its name whole and private, and last, since it's what says there's a pack.
            await chmod(tmpIndex, 0o600);
            await rename(tmpPack, `${name}.pack`);
            await rename(tmpIndex, `${name}.idx`);
        } catch (e) {
            await rm(tmpPack, { force: true }).catch(() => {});
            await rm(tmpIndex, { force: true }).catch(() => {});
            await rm(`${name}.pack`, { force: true }).catch(() => {});
            this.objectBytes! -= pack.bytes;
            throw e;
        }
        for (const oid of pack.oids) this.stored.set(oid, "pack");
    }

    private async writeLoose(oid: string, type: string, raw: Buffer) {
        const folder = join(this.storage, "objects", oid.slice(0, 2));
        const path = join(folder, oid.slice(2));
        const compressed = deflateSync(Buffer.concat([Buffer.from(`${type} ${raw.length}\0`), raw]), { level: 1 });
        this.reserve(compressed.length);
        const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
        if (compressed.length <= AT_ONCE_BYTES) {
            try {
                mkdirSync(folder, { recursive: true, mode: 0o700 });
                chmodSync(folder, 0o700);
                writeFileSync(tmp, compressed, { mode: 0o600 });
                renameSync(tmp, path);
            } catch (e) {
                try { rmSync(tmp, { force: true }); this.objectBytes! -= compressed.length; } catch {}
                throw e;
            }
            this.stored.set(oid, "loose");
            this.hardened.add(path);
            return;
        }
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await chmod(folder, 0o700);
        try {
            await writeFile(tmp, compressed, { mode: 0o600 });
            await rename(tmp, path);
        } catch (e) {
            // Only this unpublished temporary file is safe to remove without
            // tracing every retained tree. Keep its reservation if removal fails.
            await rm(tmp, { force: true }).then(() => { this.objectBytes! -= compressed.length; }).catch(() => {});
            throw e;
        }
        this.stored.set(oid, "loose");
        this.hardened.add(path);
    }

    /** Everything new, on disk: as a pack if it came to one, each in its own file if it's only a few. What's left over is let go. */
    async writeOut() {
        try {
            if (this.pack) {
                // Over the limit partway: what fitted is kept, as it would be in files of their own.
                let over: unknown;
                try { this.intoPack(); } catch (e) { over = e; }
                await this.finishPack();
                if (over) throw over;
            }
            for (const [oid, { type, raw }] of this.unwritten) {
                await this.writeLoose(oid, type, raw);
                this.unwritten.delete(oid);
            }
        } finally {
            this.unwritten.clear();
            this.unwrittenBytes = 0;
        }
    }

    async harden(trees: Set<string>) {
        await chmod(join(this.storage, "index"), 0o600).catch(() => {});
        for (const oid of trees) {
            // In a pack: private already (finishPack), and there's no file of its own to look for.
            if (this.stored.get(oid) === "pack") continue;
            const folder = join(this.storage, "objects", oid.slice(0, 2));
            const abs = join(folder, oid.slice(2));
            if (this.hardened.has(abs)) continue;
            try {
                await chmod(folder, 0o700);
                await chmod(abs, 0o600);
                this.hardened.add(abs);
            } catch (e) {
                // Git may have timed out before creating this planned tree.
                if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            }
        }
    }

    /**
     * `base` with what `lines` (as for update-index --index-info) put in or take out: only the trees on the way to
     * those paths read (this session's objects or the repository's) and made again (tree-edit.ts), into this
     * session's objects through the quota.
     */
    async editTrees(root: string, base: string, lines: string[], deadline: number): Promise<string> {
        const edits = new Map<string, TreeEdit>();
        for (const line of lines) {
            const tab = line.indexOf("\t");
            const meta = line.slice(0, tab).split(" "), path = line.slice(tab + 1, -1);
            // A conflict's other stages are the index's only.
            if (meta.length !== 2) continue;
            edits.set(path, meta[0] === "0" ? null : { mode: meta[0]!, oid: meta[1]! });
        }
        const tree = await editTree(base, edits, this.repo.algo === "sha1" ? 20 : 32, (oid) => this.readTree(root, oid, deadline), async (body) => {
            const oid = objectId("tree", body, this.repo.algo);
            await this.store(body, "tree", oid);
            rememberTree(oid, body);
            return oid;
        });
        await this.writeOut();
        return tree;
    }

    /**
     * The trees git wrote into `fresh`, into this session's objects the way any capture stores them (store: through
     * the quota, as one pack when there are many), each checked against its id.
     */
    async adopt(fresh: string) {
        for (const dir of await readdir(fresh).catch(() => [] as string[])) {
            if (!/^[0-9a-f]{2}$/.test(dir)) continue;
            for (const name of await readdir(join(fresh, dir))) {
                const oid = dir + name;
                if (this.stored.has(oid)) continue;
                const raw = inflateSync(await readFile(join(fresh, dir, name)));
                const nul = raw.indexOf(0);
                const [type] = raw.toString("latin1", 0, nul).split(" ");
                const bytes = raw.subarray(nul + 1);
                if ((type !== "tree" && type !== "blob") || objectId(type, bytes, this.repo.algo) !== oid) throw new Error("Could not write the private snapshot tree.");
                await this.store(Buffer.from(bytes), type, oid);
            }
        }
        await this.writeOut();
    }

    /**
     * A tree's bytes: known (treeBodies), or read by this session's `git cat-file` (ObjectReader), kept between captures (a
     * turn's end reads the trees of the folders it changed, most of them new to it) and let go of after a minute idle.
     */
    async readTree(root: string, oid: string, deadline: number): Promise<Buffer> {
        const known = treeBodies.get(oid);
        if (known) return known;
        const body = await this.withReader(root, deadline, (r) => r.read(oid, "tree"));
        rememberTree(oid, body);
        return body;
    }

    /** `f` with this session's reader (started if there's none for `root`), after whatever it's reading already. */
    async withReader<T>(root: string, deadline: number, f: (r: ObjectReader) => Promise<T>): Promise<T> {
        const env = this.readEnv();
        const key = `${root}\0${JSON.stringify(env)}`;
        let r = this.reader;
        if (!r || r.key !== key) {
            r?.reader.close();
            keepReaders(READERS_MAX - 1);
            const made: SessionReader = { key, reader: new ObjectReader(root, env, Date.now() + READER_MAX_MS), queue: Promise.resolve(), jobs: 0 };
            // However it's closed (let go, out of time, its own deadline, the session stopping), it's no longer open.
            made.reader.onClose = () => {
                clearTimeout(made.idle);
                openReaders.delete(made);
                if (this.reader === made) this.reader = undefined;
            };
            r = this.reader = made;
        }
        const mine = r;
        readerUsed(mine);
        mine.jobs++;
        clearTimeout(mine.idle);
        mine.reader.busy();
        const job = mine.queue.then(() => {
            if (Date.now() >= deadline) throw new Error("Snapshot exceeded its time budget (2 seconds by default).");
            let timer: ReturnType<typeof setTimeout> | undefined;
            return Promise.race([
                f(mine.reader),
                new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error("Snapshot exceeded its time budget (2 seconds by default).")), deadline - Date.now()))),
            ]).finally(() => clearTimeout(timer));
        });
        mine.queue = job.catch(() => undefined);
        try {
            return await job;
        } catch (e) {
            // Out of time or broken: what it was reading is unknown; the next read starts another.
            mine.reader.close();
            throw e;
        } finally {
            mine.jobs--;
            mine.readAt = Date.now();
            if (this.reader === mine && !mine.jobs) {
                mine.reader.idle();
                mine.idle = setTimeout(() => mine.reader.close(), READER_IDLE_MS);
                mine.idle.unref?.();
            }
            // Over the limit only while every reader was reading: back to it once they've been idle a moment.
            trimReaders();
        }
    }

    /**
     * The paths whose entries differ between two captured trees, each with both (git diff-tree, raw: no rename
     * detection, no blob read), so a turn's end reads what changed rather than both whole trees.
     */
    async differ(start: TurnCapture, end: TurnCapture, deadline: number, trees?: Set<string>): Promise<Map<string, { old?: Entry; now?: Entry }>> {
        if (!start.tree || !end.tree) throw new Error("This turn has an incomplete snapshot with no tree.");
        // As `git diff-tree -r -t` says it, worked out here: only the folders whose trees differ are read, most of them
        // already known (the captures that made them: treeBodies). The trees of what didn't change may be the
        // repository's (captureIndexed): read, never written, from there too.
        const hashBytes = this.repo.algo === "sha1" ? 20 : 32;
        const read = (oid: string) => this.readTree(start.root ?? this.repo.cwd, oid, deadline);
        const out = new Map<string, { old?: Entry; now?: Entry }>();
        const entry = (e: { mode: string; oid: Buffer }): Entry => ({ mode: e.mode.padStart(6, "0"), oid: e.oid.toString("hex") });
        const walk = async (a: string | undefined, b: string | undefined, prefix: string): Promise<void> => {
            const was = a ? parseTree(await read(a), hashBytes) : new Map<string, { mode: string; oid: Buffer }>();
            const now = b ? parseTree(await read(b), hashBytes) : new Map<string, { mode: string; oid: Buffer }>();
            for (const name of new Set([...was.keys(), ...now.keys()])) {
                const x = was.get(name), y = now.get(name);
                if (x && y && x.mode === y.mode && x.oid.equals(y.oid)) continue;
                const path = prefix + Buffer.from(name, "latin1").toString("utf-8");
                if (!safePath(path)) throw new Error("Snapshot contains an unsafe repository path.");
                const xTree = x?.mode === "40000" ? x.oid.toString("hex") : undefined, yTree = y?.mode === "40000" ? y.oid.toString("hex") : undefined;
                // A folder on either side: its trees are on the way to what changed in it (a file that became one, or
                // the reverse, is that folder's files and the file, each on its own side).
                if (xTree || yTree) {
                    if (xTree) trees?.add(xTree);
                    if (yTree) trees?.add(yTree);
                    await walk(xTree, yTree, `${path}/`);
                }
                const xFile = x && !xTree ? x : undefined, yFile = y && !yTree ? y : undefined;
                if (xFile || yFile) out.set(path, { old: xFile && entry(xFile), now: yFile && entry(yFile) });
            }
        };
        try {
            await walk(start.tree, end.tree, "");
        } catch (e) {
            if ((e as Error).message === "Snapshot contains an unsafe repository path.") throw e;
            throw new Error("Snapshot objects are missing or unreadable; this turn is incomplete.");
        }
        return out;
    }

    /** This session's objects, with the repository's (when its index is known) to read what a capture took from it. */
    readEnv(): Record<string, string> {
        const index = this.repo.index;
        return index ? { ...this.env(), GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates([objectsOf(index)]) } : this.env();
    }

    /** Each of `paths`' entry in a capture's tree (none where it has no such file). */
    async entriesIn(c: TurnCapture, paths: string[]): Promise<Map<string, Entry | undefined>> {
        const out = new Map<string, Entry | undefined>();
        if (!c.tree) throw new Error("This capture has no tree.");
        const deadline = Date.now() + 20_000, hashBytes = this.repo.algo === "sha1" ? 20 : 32;
        for (const path of paths) {
            let oid: string | undefined = c.tree, found: Entry | undefined;
            const parts = path.split("/");
            for (let i = 0; i < parts.length && oid; i++) {
                const e = parseTree(await this.readTree(c.root ?? this.repo.cwd, oid, deadline), hashBytes).get(Buffer.from(parts[i]!, "utf-8").toString("latin1"));
                oid = undefined;
                if (!e) break;
                if (i < parts.length - 1) { if (e.mode === "40000") oid = e.oid.toString("hex"); }
                else if (e.mode !== "40000") found = { mode: e.mode.padStart(6, "0"), oid: e.oid.toString("hex") };
            }
            out.set(path, found);
        }
        return out;
    }

    /** A file version's bytes, from this session's objects or the repository's, checked against its id. */
    async blob(oid: string): Promise<Buffer> {
        const buf = await this.withReader(this.repo.root ?? this.repo.cwd, Date.now() + 30_000, (r) => r.read(oid, "blob"));
        if (objectId("blob", buf, oid.length === 64 ? "sha256" : "sha1") !== oid) throw new Error("Snapshot objects are missing or unreadable.");
        return buf;
    }

    /**
     * Whether `there` still has the change from `old` to `now`: every line that change put in, as often as `now` has
     * it, and no more of a line it took out than `now` has. Lines are counted, not followed: a line moved is there
     * still. Not text, or not read: only where `there` is `now` itself.
     */
    async holds(old: Entry | undefined, now: Entry | undefined, there: Entry | undefined, deadline: number, made: Map<string, Buffer>, unread?: () => void, flat = false): Promise<boolean> {
        if (sameEntry(there, now)) return true;
        const plain = (e?: Entry) => !e || e.mode === "100644" || e.mode === "100755";
        if (!plain(old) || !plain(now) || !plain(there)) return false;
        const need = [old, now, there].filter((e): e is Entry => !!e && !made.has(e.oid)).map((e) => e.oid);
        const read = need.length ? await blobs(this.repo.root ?? this.repo.cwd, [...new Set(need)], deadline, this.readEnv()) : new Map<string, Buffer>();
        const counted = (e?: Entry) => {
            const buf = e ? (made.get(e.oid) ?? read.get(e.oid)) : Buffer.alloc(0);
            // (A version that couldn't be read says nothing: `unread`.)
            if (!buf) unread?.();
            // `flat`: each of the three without the line endings a checkout adds, so a line is the same line in all.
            const text = buf && buf.length <= MAX_DIFF_INPUT ? textOf(flat ? normalizeLf(buf) : buf) : undefined;
            if (text === undefined) return undefined;
            const by = new Map<string, number>();
            for (const line of (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n")) if (text.length) by.set(line, (by.get(line) ?? 0) + 1);
            return by;
        };
        const a = counted(old), b = counted(now), c = counted(there);
        if (!a || !b || !c) return false;
        for (const line of new Set([...a.keys(), ...b.keys()])) {
            const was = a.get(line) ?? 0, is = b.get(line) ?? 0, has = c.get(line) ?? 0;
            if (is > was ? has < is : is < was && has > is) return false;
        }
        return true;
    }
}
