// Turns' answers as a view lists and draws them: the files of one, or of several combined in order (fold), each marked
// where the folder has moved on since (sinceOf). Reads the session's own objects, never a reflog or a commit.

import { appendFileSync } from "fs";
import { lstat, mkdir, readdir, readlink, rm, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { randomBytes } from "crypto";
import { MAX_SNAPSHOT_BYTES } from "./checkpoints";
import { blobId, blobs, git, readRegular, readRegularSync, render, WorkTree, type Change, type Entry } from "../git/changes";
import { MAX_DIFF_INPUT, textOf } from "../git/diffs";
import type { GitChangesInfo, GitFileDiff } from "../server/protocol";
import { normalizeLf, sameEntry } from "./turn-baseline";
import { pairRenames } from "./renames";
import type { SnapshotRepository } from "./snapshot-paths";
import type { SnapshotStore } from "./snapshot-store";
import type { SnapshotCapture } from "./snapshot-capture";
import type { Kept, OwnFile, TurnOwn } from "./turn-record";

/**
 * One change to a file as a view shows it: from `old` to `now`. `turns`: the turns it's made of (the session's view),
 * by their numbers. `on`: committed there, on a branch the folder then left. `at`: that commit.
 */
export interface Piece { old?: Entry; now?: Entry; turns?: number[]; on?: string; at?: string; label?: string; /** OwnFile.r, of the turn that left it. */ raw?: Entry }

/**
 * The pieces of a file that say whether the folder still has it as the session left it: work left on a branch, each
 * branch's by itself (while the folder's file hasn't that work, it isn't in the folder, whatever else of the file
 * is: markOf); else the last piece. A turn's view marks only the first kind (`left`).
 */
function markedBy(f: Listed, marks: "all" | "left"): Piece[] {
    const left = f.pieces.filter((p) => p.at);
    return left.length ? left : marks === "all" ? f.pieces.slice(-1) : [];
}

/**
 * Of turns' answers in order: per turn, the files another one tells in its place (`cut`: TurnOwn.over, from the turn
 * that began a merge or rebase to the one that ended it), and the turns whose `over` is used (`by`): one whose
 * beginning turn isn't among them is not. `moves`: per turn, the turn whose `over` says the moves of HEAD left out
 * (TurnOwn.over.aside) for all of them, where one does.
 */
export function overridden(parts: readonly { id?: number; over?: TurnOwn["over"] }[]): { cut: (Set<string> | undefined)[]; by: Set<number>; moves: (number | undefined)[] } {
    const cut: (Set<string> | undefined)[] = parts.map(() => undefined), by = new Set<number>();
    const moves: (number | undefined)[] = parts.map(() => undefined);
    for (const [i, part] of parts.entries()) {
        const from = part.over ? parts.findIndex((p) => p.id === part.over!.since) : -1;
        if (from < 0 || from >= i) continue;
        by.add(i);
        for (let j = from; j <= i; j++) for (const path of part.over!.paths) (cut[j] ??= new Set()).add(path);
        // (Not where one of those turns also ended an earlier one: each turn's moves are said once.)
        if (part.over!.aside && moves.slice(from, i + 1).every((m) => m === undefined)) moves.fill(i, from, i + 1);
    }
    return { cut, by, moves };
}

/** A file as a view lists it: its pieces, oldest first (one, but for what's told apart), or why it has none. */
export interface Listed { path: string; pieces: Piece[]; note?: string; between?: true; /** Its old name: moved, its one piece from that file's last version (renamed). */ from?: string }

export interface TurnsViewHost {
    /** The recorder has let go of its store: nothing more is written to it. */
    stopped(): boolean;
    /** `work` in its turn among the captures: what writes this session's objects never runs beside one. */
    queued<T>(work: () => Promise<T>): Promise<T>;
}

export class TurnsView {
    /** What `git merge-file` made of three versions before, by their blob ids: a version's id, "-" (no file), or "x" (they don't join). */
    private joins?: Map<string, string>;
    /** How often Git couldn't say whether versions join: a view made meanwhile is made again the next time. */
    unanswered = 0;
    /** What `holds` said of a piece's two versions and a version of the folder's file (heldIn), by their ids. */
    private heldBefore = new Map<string, boolean>();

    constructor(private readonly repo: SnapshotRepository, private readonly objects: SnapshotStore, private readonly folder: SnapshotCapture, private readonly cwd: string, private readonly host: TurnsViewHost) {}

    /** These versions in this session's own objects: `made` ones written, the rest copied from the repository's. Throws when one can't be. */
    async keepBlobs(entries: readonly Entry[], made: ReadonlyMap<string, Buffer>, root: string, deadline: number) {
        this.objects.ensure();
        await this.objects.measureStore(() => {});
        try {
            for (const e of entries) {
                const buf = made.get(e.oid);
                if (buf) await this.objects.store(buf, "blob", e.oid);
            }
            await this.objects.keep(entries.filter((e) => !made.has(e.oid)).map((now) => ({ path: "", change: "modified" as const, now })), root, deadline);
        } finally {
            await this.objects.writeOut();
        }
    }

    /**
     * A file the listed changes moved, as one: a file they only deleted and one they only added, paired as Git's
     * diff pairs them (renames.ts), the deleted one's last version the start of the added one's change. Only files
     * with one change in the folder: one with several pieces (changed between turns, or left on a branch) stays as
     * its pieces. Exact renames are told by their ids alone; the versions of the others are read only where there's
     * both a deleted and an added file left to compare, through this session's reader.
     */
    async renamed(all: Listed[], root: string, made: ReadonlyMap<string, Buffer> | undefined, deadline: number): Promise<Listed[]> {
        const one = (f: Listed) => (!f.note && !f.from && f.pieces.length === 1 && !f.pieces[0]!.at ? f.pieces[0]! : undefined);
        const gone = all.filter((f) => one(f)?.old && !one(f)!.now), came = all.filter((f) => one(f)?.now && !one(f)!.old);
        if (!gone.length || !came.length) return all;
        const side = (f: Listed, e: Entry) => ({ path: f.path, mode: e.mode, oid: e.oid });
        const pairs = await pairRenames(gone.map((f) => side(f, f.pieces[0]!.old!)), came.map((f) => side(f, f.pieces[0]!.now!)), async (oids) => {
            const out = new Map<string, Buffer>();
            for (const oid of oids) if (made?.has(oid)) out.set(oid, made.get(oid)!);
            const rest = oids.filter((oid) => !out.has(oid));
            if (!rest.length) return out;
            // Not read (out of time, missing): what's drawn isn't kept, and is asked again the next time; and no more is read.
            if (Date.now() >= deadline) throw new Error(String(++this.unanswered));
            const read = await this.objects.withReader(root, deadline, (r) => r.readAll(rest, MAX_DIFF_INPUT)).catch((e) => { this.unanswered++; throw e; });
            if (rest.some((oid) => !read.has(oid))) this.unanswered++;
            for (const [oid, o] of read) if (o.type === "blob" && o.buf) out.set(oid, o.buf);
            return out;
        });
        if (!pairs.size) return all;
        const taken = new Set<Listed>();
        const moved = new Map<Listed, Listed>();
        for (const [d, k] of pairs) {
            const to = came[d]!, was = gone[k]!;
            const a = was.pieces[0]!, b = to.pieces[0]!;
            const turns = a.turns || b.turns ? [...new Set([...(a.turns ?? []), ...(b.turns ?? [])])].sort((x, y) => x - y) : undefined;
            taken.add(was);
            moved.set(to, { path: to.path, from: was.path, pieces: [{ ...b, old: a.old, ...(turns ? { turns } : {}) }] });
        }
        return all.filter((f) => !taken.has(f)).map((f) => moved.get(f) ?? f);
    }

    /** A turn's answer as its view lists it: per file, the work it left on a branch (in the order it left it), then what's in the folder. */
    turnListed(own: TurnOwn): Listed[] {
        const entry = (e?: Kept): Entry | undefined => (e ? { mode: e[0], oid: e[1] } : undefined);
        const by = new Map<string, Listed>();
        const at = (path: string) => {
            let l = by.get(path);
            if (!l) by.set(path, (l = { path, pieces: [] }));
            return l;
        };
        for (const l of own.left ?? []) for (const [path, f] of Object.entries(l.files)) at(path).pieces.push({ old: entry(f.o), now: entry(f.n), at: l.at, on: l.on ?? l.at.slice(0, 7) });
        for (const [path, f] of Object.entries(own.files)) {
            if (f.note) at(path).note = f.note;
            else at(path).pieces.push({ old: entry(f.o), now: entry(f.n), ...(f.r ? { raw: entry(f.r) } : {}) });
        }
        return [...by.values()].sort((a, b) => a.path.localeCompare(b.path));
    }

    /**
     * Turns' answers combined, in order: the session's view. Per file, from how the first turn that changed it found
     * it to how the last one left it, while each began where the one before left it. Where it didn't (something else
     * changed the file in between), the earlier turns' change is taken out of the version the later one began from,
     * by Git's own three-way merge (join), and the file's change runs from that to what the later one left. Where
     * that can't be done exactly the two stay apart, each as its turns recorded it: a file then has several pieces.
     * Nothing here reads the folder, a reflog or a commit: what happened between turns never changes the answer.
     */
    async fold(parts: readonly { n: number; id?: number; files: Record<string, OwnFile>; left?: TurnOwn["left"]; over?: TurnOwn["over"] }[], deadline: number, made: Map<string, Buffer>): Promise<Listed[]> {
        const entry = (e?: Kept): Entry | undefined => (e ? { mode: e[0], oid: e[1] } : undefined);
        const files = new Map<string, { done: Piece[]; cur?: Piece; note?: string; between?: true }>();
        const add = async (n: number, path: string, f: OwnFile, on?: { at: string; on: string }) => {
            let st = files.get(path);
            if (!st) files.set(path, (st = { done: [] }));
            if (f.note) {
                st.note = f.note;
                return;
            }
            let old = entry(f.o), now = entry(f.n), raw = entry(f.r);
            const cur = st.cur;
            // A file shown as its commits have it (OwnFile.r), written again by a turn that left it as the folder has
            // it: that turn's versions without the line endings a checkout adds, so the two are told in one way.
            if (cur?.raw && !on && !raw) {
                const [flatOld, flatNow] = await Promise.all([this.flat(old, deadline, made), this.flat(now, deadline, made)]);
                if (flatNow !== now) raw = now;
                [old, now] = [flatOld, flatNow];
            }
            const next = (): Piece => ({ old, now, turns: [n], ...(on ?? {}), ...(raw ? { raw } : {}) });
            if (!cur) {
                st.cur = next();
                return;
            }
            // A turn's own two, what it left on a branch and what it left in the folder or on another branch, are apart by
            // where they are: joined, the one would be drawn where the other is.
            const same = cur.turns!.includes(n);
            const joined = same ? undefined : sameEntry(cur.now, old) ? { old: cur.old } : await this.join(cur.old, cur.now, old, deadline, made);
            if (!joined) {
                // Apart from another turn's change: something else changed the file between the two.
                if (!same) st.between = true;
                st.done.push(cur);
                st.cur = next();
                return;
            }
            st.cur = { old: joined.old, now, turns: [...cur.turns!, n], ...(on ?? {}), ...(raw ? { raw } : {}) };
        };
        // A file told once over several turns (TurnOwn.over) takes the place of what each of them said of it.
        const told = overridden(parts);
        for (const [i, part] of parts.entries()) {
            // (What they left of it on a branch too: a commit the rebase went on to replay is in the folder, not left.)
            const lefts = [...(part.left ?? []).map((l) => ({ ...l, files: Object.entries(l.files).filter(([path]) => !told.cut[i]?.has(path)) })), ...(told.by.has(i) ? (part.over!.left ?? []).map((l) => ({ ...l, files: Object.entries(l.files) })) : [])];
            for (const l of lefts) for (const [path, f] of l.files) await add(part.n, path, f, { at: l.at, on: l.on ?? l.at.slice(0, 7) });
            for (const [path, f] of Object.entries(part.files)) if (!told.cut[i]?.has(path)) await add(part.n, path, f);
            if (told.by.has(i)) for (const [path, f] of Object.entries(part.over!.files)) await add(part.n, path, f);
        }
        const out: Listed[] = [];
        for (const [path, st] of files) {
            // A change a later turn undid isn't one; a file left with none isn't listed, unless it couldn't be captured.
            const pieces = [...st.done, ...(st.cur ? [st.cur] : [])].filter((p) => !sameEntry(p.old, p.now));
            if (!pieces.length && !st.note) continue;
            out.push({ path, pieces, ...(pieces.length ? {} : { note: st.note }), ...(st.between && pieces.length > 1 ? { between: true as const } : {}) });
        }
        return out.sort((a, b) => a.path.localeCompare(b.path));
    }

    /** A version without the line endings a checkout adds (CRLF as LF), kept as a version of its own where that changes it. */
    private async flat(e: Entry | undefined, deadline: number, made: Map<string, Buffer>): Promise<Entry | undefined> {
        if (!e || (e.mode !== "100644" && e.mode !== "100755")) return e;
        const root = this.repo.root ?? this.cwd;
        const buf = made.get(e.oid) ?? (await blobs(root, [e.oid], deadline, this.objects.readEnv()).catch(() => undefined))?.get(e.oid);
        if (!buf || buf.length > MAX_DIFF_INPUT || textOf(buf) === undefined) return e;
        const flat = normalizeLf(buf);
        if (flat.equals(buf)) return e;
        const out: Entry = { mode: e.mode, oid: blobId(flat, e.oid.length === 64 ? "sha256" : "sha1") };
        if (!made.has(out.oid)) {
            made.set(out.oid, flat);
            await this.host.queued(async () => {
                if (!this.host.stopped()) await this.keepBlobs([out], made, root, deadline).catch(() => undefined);
            });
        }
        return out;
    }

    /**
     * `other` (the version a later turn began from) without the change from `old` to `now` (what the turns before it
     * did to the file): the version the file's joined change starts from. Undefined when the two can't be joined
     * exactly: `git merge-file` reports a conflict, or its answer with the earlier change put back isn't `other` again
     * (the change was undone in between, in whole or in part, which merges cleanly and would drop the turns' lines
     * without a word). Text files only. Each answer is kept (`joins`), so Git is asked once per three versions.
     */
    private async join(old: Entry | undefined, now: Entry | undefined, other: Entry | undefined, deadline: number, made: Map<string, Buffer>): Promise<{ old?: Entry } | undefined> {
        const plain = (e?: Entry) => !e || e.mode === "100644" || e.mode === "100755";
        if (!plain(old) || !plain(now) || !plain(other)) return undefined;
        const id = (e?: Entry) => e?.oid ?? "-";
        const key = `${id(old)} ${id(now)} ${id(other)}`;
        // (The mode likewise: the turns' change of it taken out of the later one, where that still has it.)
        const mode = old && now && other && other.mode === now.mode ? old.mode : ((other ?? now ?? old)?.mode ?? "100644");
        const file = join(this.objects.storage, "joins");
        if (!this.joins) {
            this.joins = new Map();
            for (const line of (readRegularSync(file, 16 * 1024 * 1024)?.buf?.toString("utf-8") ?? "").split("\n")) {
                const m = /^((?:[0-9a-f]+|-) (?:[0-9a-f]+|-) (?:[0-9a-f]+|-)) ([0-9a-f]+|-|x)$/.exec(line);
                if (m) this.joins.set(m[1]!, m[2]!);
            }
        }
        const had = this.joins.get(key);
        if (had === "x") return undefined;
        if (had === "-") return {};
        if (had !== undefined) {
            // In a process that hasn't looked at its store yet: looked at now.
            if (!this.objects.has(had) && !made.has(had)) {
                this.objects.ensure();
                await this.objects.measureStore(() => {}).catch(() => undefined);
            }
            if (this.objects.has(had) || made.has(had)) return { old: { mode, oid: had } };
        }
        const root = this.repo.root ?? this.cwd;
        const need = [old, now, other].filter((e): e is Entry => !!e && !made.has(e.oid)).map((e) => e.oid);
        const read = need.length ? await blobs(root, [...new Set(need)], deadline, this.objects.readEnv()) : new Map<string, Buffer>();
        const bytes = (e?: Entry) => (e ? (made.get(e.oid) ?? read.get(e.oid)) : Buffer.alloc(0));
        const a = bytes(old), b = bytes(now), c = bytes(other);
        // A version that can't be read says nothing, and isn't remembered as one that doesn't join.
        if (!a || !b || !c) return undefined;
        let answer = "x";
        let out: Buffer | undefined;
        if ([a, b, c].every((x) => x.length <= MAX_DIFF_INPUT && textOf(x) !== undefined)) {
            const without = await this.mergeFile(a, b, c, deadline);
            const back = without && (await this.mergeFile(without, a, b, deadline));
            // Git couldn't say (it took too long, or couldn't run): no answer, and none remembered.
            if (without === undefined || back === undefined) return void this.unanswered++;
            if (without && back?.equals(c)) {
                // Nothing left of a file the turns made: there was none.
                if (!old && !without.length) answer = "-";
                else answer = blobId((out = without), (other ?? now ?? old)!.oid.length === 64 ? "sha256" : "sha1");
            }
        }
        if (out) {
            made.set(answer, out);
            const stored = await this.host.queued(async () => {
                if (this.host.stopped()) return false;
                try {
                    await this.keepBlobs([{ mode, oid: answer }], made, root, deadline);
                    return true;
                } catch {
                    return false;
                }
            });
            // Not stored (the store is full): good for this answer, and asked of Git again the next time.
            if (!stored) return { old: { mode, oid: answer } };
        }
        this.joins.set(key, answer);
        try {
            this.objects.ensure();
            appendFileSync(file, `${key} ${answer}\n`, { mode: 0o600 });
        } catch {
            // Asked of Git again after a restart.
        }
        return answer === "x" ? undefined : answer === "-" ? {} : { old: { mode, oid: answer } };
    }

    /**
     * `git merge-file -p current base other`: what `current` becomes with the change from `base` to `other` made to it.
     * Null on a conflict; undefined when Git can't say. It reads three files in a folder of its own and no repository;
     * the person's merge settings aren't read (they'd change what a conflict looks like, not whether there is one).
     */
    private async mergeFile(current: Buffer, base: Buffer, other: Buffer, deadline: number): Promise<Buffer | null | undefined> {
        this.objects.ensure();
        const dir = join(this.objects.storage, `merge-${randomBytes(6).toString("hex")}`);
        await mkdir(dir, { mode: 0o700 });
        try {
            await Promise.all([writeFile(join(dir, "current"), current, { mode: 0o600 }), writeFile(join(dir, "base"), base, { mode: 0o600 }), writeFile(join(dir, "other"), other, { mode: 0o600 })]);
            const r = await git(dir, ["merge-file", "-p", "current", "base", "other"], { deadline, maxBytes: 3 * MAX_DIFF_INPUT + 1024, privateEnv: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: dirname(dir) } });
            // (Its exit code is the number of conflicts, up to 127; anything else is an error.)
            return r.cut ? undefined : r.code === 0 ? r.out : r.code >= 1 && r.code <= 127 ? null : undefined;
        } catch {
            return undefined;
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    }

    /**
     * Whether `folder` still has the file at `path` as a view's last piece left it (`last`; none: it deleted the file):
     * undefined when it does, "changed" when what's there is something else, "gone" when nothing is. An exact
     * comparison of the file's kind and bytes (by blob id), read only where its stat isn't the one the last capture saw.
     * No line is said to be anyone's.
     */
    private async sinceOf(folder: string, path: string, last: Entry | undefined, linked: Map<string, boolean>, o: { raw?: Entry; left?: boolean } = {}): Promise<"changed" | "gone" | undefined> {
        if (last?.mode === "160000") return undefined;
        // Only inside the folder: no folder on the way swapped for a link to somewhere else.
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice(0, i).join("/");
            let is = linked.get(dir);
            if (is === undefined) linked.set(dir, (is = !!(await lstat(join(folder, dir)).catch(() => undefined))?.isSymbolicLink()));
            if (is) return last ? "gone" : undefined;
        }
        const abs = join(folder, path);
        const st = await lstat(abs).catch(() => undefined);
        if (!st) return last ? "gone" : undefined;
        if (!last) return "changed";
        const algo = last.oid.length === 64 ? "sha256" : "sha1";
        if (st.isSymbolicLink()) {
            const target = await readlink(abs, { encoding: "buffer" }).catch(() => undefined);
            return last.mode === "120000" && target && blobId(target, algo) === last.oid ? undefined : "changed";
        }
        if (!st.isFile() || last.mode === "120000") return "changed";
        if ((st.mode & 0o111 ? "100755" : "100644") !== last.mode) return "changed";
        const known = folder === this.repo.root ? this.folder.knownAt(path, st) : undefined;
        // As the folder had it when the turn ended, where the view shows it as its commits have it.
        const want = o.raw && o.raw.mode === last.mode ? o.raw.oid : last.oid;
        if (known && (known.oid === want || !o.left)) return known.oid === want ? undefined : "changed";
        if (st.size > MAX_SNAPSHOT_BYTES) return "changed";
        const buf = (await readRegular(abs, MAX_SNAPSHOT_BYTES).catch(() => undefined))?.buf;
        if (!buf) return "changed";
        if (blobId(buf, algo) === want) return undefined;
        // A commit's file, back in the folder: with the line endings Git gives it on the way out, where it does.
        if (o.left && buf.includes("\r\n") && blobId(normalizeLf(buf), algo) === last.oid && (folder !== this.repo.root || !(await this.folder.storedAsIs([path], Date.now() + 5000).catch(() => new Set([path]))).has(path))) return undefined;
        return "changed";
    }

    /**
     * A listed file's mark (markedBy, sinceOf). Work left on a branch is apart while the folder's file isn't that
     * commit's and hasn't every line of the work either (holds: counted, as where the work is listed): on several
     * branches, while that's so of any one. Once the folder has it (the branch merged or switched back to, whatever
     * was written in the file since), the file goes by its last piece like any other: in the session's view, that
     * compared exactly (where the folder's file is one of those commits' as it is: by whether it has that piece's
     * lines); in a turn's, no mark.
     */
    async markOf(folder: string, f: Listed, marks: "all" | "left", linked: Map<string, boolean>, made: ReadonlyMap<string, Buffer>): Promise<"changed" | "gone" | undefined> {
        const since = await this.markAt(folder, f, marks, linked, made);
        // A moved file is as the session left it while nothing is at its old name either: a file by that very name
        // (not the new name in other letters, on a volume that doesn't tell them apart, nor a folder the move made).
        if (since || f.from === undefined || marks !== "all" || !(await this.sinceOf(folder, f.from, undefined, linked).catch(() => undefined))) return since;
        const parts = f.from.split("/");
        for (let i = 0; i < parts.length; i++) {
            const there = await readdir(join(folder, ...parts.slice(0, i)), { withFileTypes: true }).catch(() => []);
            if (!there.some((e) => e.name === parts[i] && (i < parts.length - 1) === e.isDirectory())) return undefined;
        }
        return "changed";
    }

    private async markAt(folder: string, f: Listed, marks: "all" | "left", linked: Map<string, boolean>, made: ReadonlyMap<string, Buffer>): Promise<"changed" | "gone" | undefined> {
        let held = false, same = false;
        for (const piece of markedBy(f, marks)) {
            const since = await this.sinceOf(folder, f.path, piece.now, linked, { raw: piece.raw, left: !!piece.at }).catch(() => undefined);
            if (!since) same ||= !!piece.at;
            else if (since === "changed" && piece.at && (await this.heldIn(folder, f.path, piece, made).catch(() => false))) held = true;
            else return since;
        }
        const last = f.pieces.at(-1);
        if (marks !== "all" || !last || (!held && !same)) return undefined;
        // (One of those commits' file as it is: nothing was written in it since, and what's asked is whether it has
        // what the session left in the folder.)
        if (same) return last.at || !(await this.sinceOf(folder, f.path, last.now, linked, { raw: last.raw }).catch(() => undefined)) || (await this.heldIn(folder, f.path, last, made).catch(() => false)) ? undefined : "changed";
        return this.sinceOf(folder, f.path, last.now, linked, { raw: last.raw, left: !!last.at }).catch(() => undefined);
    }

    /** Whether the file in `folder` has every line of a piece's change (holds), whatever line endings each has. */
    private async heldIn(folder: string, path: string, piece: Piece, made: ReadonlyMap<string, Buffer>): Promise<boolean> {
        const abs = join(folder, path);
        const st = await lstat(abs).catch(() => undefined);
        if (!st?.isFile() || st.size > MAX_DIFF_INPUT) return false;
        const buf = (await readRegular(abs, MAX_SNAPSHOT_BYTES).catch(() => undefined))?.buf;
        const side = piece.now ?? piece.old;
        if (!buf || !side) return false;
        // A change of the file's mode is there only while the folder's file has that mode.
        if (piece.old && piece.now && piece.old.mode !== piece.now.mode && (st.mode & 0o111 ? "100755" : "100644") !== piece.now.mode) return false;
        const there: Entry = { mode: side.mode, oid: blobId(buf, side.oid.length === 64 ? "sha256" : "sha1") };
        // Asked once for the same three versions: a view read again reads the folder's file, and no more.
        const key = `${piece.old?.oid ?? "-"} ${piece.now?.oid ?? "-"} ${there.oid}`;
        let is = this.heldBefore.get(key);
        if (is === undefined) {
            let read = true;
            // Line for line, whatever each version's line endings (a checkout may have added the folder's).
            is = await this.objects.holds(piece.old, piece.now, there, Date.now() + 5000, new Map([...made, [there.oid, buf]]), () => (read = false), true);
            if (this.heldBefore.size >= 1024) this.heldBefore.delete(this.heldBefore.keys().next().value!);
            if (read) this.heldBefore.set(key, is);
        }
        return is;
    }

    /** Each listed change's blob sizes, from this session's objects, for what a reply can carry (render). */
    async sizes(changes: Change[], root: string, deadline: number) {
        const entries = changes.flatMap((c) => [c.old, c.now]).filter((e): e is Entry => !!e && e.mode !== "160000" && e.size === undefined);
        if (!entries.length) return;
        const r = await git(root, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], { input: [...new Set(entries.map((e) => e.oid))].join("\n") + "\n", privateEnv: this.objects.readEnv(), deadline });
        const size = new Map<string, number>();
        for (const line of r.out.toString().split("\n")) {
            const [oid, n] = line.split(" ");
            if (oid && n && /^\d+$/.test(n)) size.set(oid, Number(n));
        }
        for (const e of entries) e.size = size.get(e.oid);
    }

    /**
     * `listed` drawn into `out`: one engine for the counts and the lines (render), each piece of a file compared by
     * itself and the file's counts their sum. `marks`: which files are compared with `folder` as it is now (sinceOf,
     * markedBy): every one (the session's view), or those with work left on a branch (a turn's).
     */
    async renderListed(out: GitChangesInfo, all: Listed[], o: {
        /** Where the objects are read; and the folder the files are in. */
        root: string;
        folder: string;
        shown: (path: string) => string;
        wanted?: string;
        req: { ignoreWhitespace?: boolean; full?: boolean };
        deadline: number;
        made: ReadonlyMap<string, Buffer>;
        /** Every version is one the answers kept: read from this session's own objects only, and one that's gone is said to be. */
        own?: boolean;
        missing: string;
        marks: "all" | "left";
        /** A file's old name, where it was renamed (another worktree's files). */
        from?: ReadonlyMap<string, string>;
        onMissing?: () => void;
    }) {
        const listed = o.wanted !== undefined ? all.filter((f) => o.shown(f.path) === o.wanted).slice(0, 1) : all.slice(0, 300);
        out.more = o.wanted === undefined ? Math.max(0, all.length - listed.length) : 0;
        const changeOf = (f: Listed, p: Piece | undefined): Change => {
            const from = f.from ?? (f.pieces.length === 1 ? o.from?.get(f.path) : undefined);
            const old = p?.old && { ...p.old }, now = p?.now && { ...p.now };
            // `indexed`: both sides from what was kept, not the disk.
            return { path: f.path, old, now, indexed: true, ...(from ? { from } : {}), change: !p ? "modified" : !old ? "added" : !now ? "deleted" : from ? "renamed" : old.mode.slice(0, 3) !== now.mode.slice(0, 3) ? "typechange" : "modified", ...(p ? {} : { note: f.note }), kind: (now ?? old)?.mode === "120000" ? "link" : undefined };
        };
        const flat = listed.flatMap((f) => (f.pieces.length ? f.pieces.map((p) => ({ f, c: changeOf(f, p) })) : [{ f, c: changeOf(f, undefined) }]));
        const changes = flat.map((x) => x.c);
        await this.sizes(changes, o.root, o.deadline);
        for (const c of changes) for (const e of [c.old, c.now]) if (e && e.size === undefined && o.made.has(e.oid)) e.size = o.made.get(e.oid)!.length;
        out.snapshotAvailable = true;
        const drawn = await render(changes, {
            root: o.folder, wt: new WorkTree(o.folder, this.repo.algo, true, () => {}, o.deadline), shown: o.shown, single: o.wanted !== undefined, deadline: o.deadline,
            eolOf: () => undefined, indexOid: () => undefined, diff: { ignoreWhitespace: o.req.ignoreWhitespace, full: o.req.full },
            readBlobs: async (oids, until) => {
                const found = new Map<string, Buffer>();
                for (const oid of oids) if (o.made.has(oid)) found.set(oid, o.made.get(oid)!);
                const rest = oids.filter((oid) => !found.has(oid));
                for (const [oid, buf] of rest.length ? await blobs(o.root, rest, until, o.own ? this.objects.env() : this.objects.readEnv()) : []) if (blobId(buf, oid.length === 64 ? "sha256" : "sha1") === oid) found.set(oid, buf);
                for (const c of changes) {
                    if ([c.old, c.now].some((e) => e && (e.size ?? 0) <= MAX_DIFF_INPUT && oids.includes(e.oid) && !found.has(e.oid))) {
                        c.note = o.missing;
                        out.incomplete = true;
                        o.onMissing?.();
                    }
                }
                return found;
            },
        });
        // A file's pieces as one: its lines one piece after the other, its counts their sum.
        const turnsOf = (p: Piece) => {
            const t = p.turns!;
            const run = t.length > 1 && t.every((n, i) => i === 0 || n === t[i - 1]! + 1);
            return t.length === 1 ? `Turn ${t[0]}` : `Turns ${run ? `${t[0]}–${t.at(-1)}` : t.join(", ")}`;
        };
        const labelOf = (f: Listed, p: Piece) => (p.turns && f.pieces.length > 1 ? `${turnsOf(p)}${p.on ? `, on ${p.on}` : ""}` : p.on ? `On ${p.on}` : "In the folder");
        const files: GitFileDiff[] = [];
        for (let i = 0; i < flat.length; ) {
            const f = flat[i]!.f;
            const n = Math.max(1, f.pieces.length);
            const parts = drawn.slice(i, i + n);
            i += n;
            if (n === 1 && !f.pieces[0]?.on) {
                files.push(parts[0]!);
                continue;
            }
            // One piece not drawn (the reply's budget): the file is asked for by itself, whole.
            const later = parts.some((d) => d.deferred);
            const first = f.pieces[0]!, last = f.pieces.at(-1)!;
            const { lines: _, at: __, note: ___, truncated: ____, ...head } = parts[0]!;
            files.push({
                ...head,
                status: !first.old ? "added" : !last.now ? "deleted" : "modified",
                change: !first.old ? "added" : !last.now ? "deleted" : "modified",
                added: parts.reduce((s, d) => s + d.added, 0),
                removed: parts.reduce((s, d) => s + d.removed, 0),
                hunks: later ? [] : parts.flatMap((d) => d.hunks),
                ...(later ? { deferred: true } : {}),
                ...(parts.some((d) => d.truncated) ? { truncated: true } : {}),
                pieces: parts.map((d, k) => ({ label: labelOf(f, f.pieces[k]!), hunks: later ? 0 : d.hunks.length, added: d.added, removed: d.removed, ...(d.note ? { note: d.note } : {}) })),
                ...(f.between ? { between: true } : {}),
            });
        }
        // Against the folder as it is now.
        const linked = new Map<string, boolean>();
        await Promise.all(listed.map(async (f, i) => {
            if (files[i]!.note === o.missing) return;
            const since = await this.markOf(o.folder, f, o.marks, linked, o.made);
            if (since) files[i]!.since = since;
        }));
        out.files = files;
        out.added = out.files.reduce((n, f) => n + f.added, 0);
        out.removed = out.files.reduce((n, f) => n + f.removed, 0);
    }

    /** `files` (a session's view drawn before, in `listed`'s order) compared with the folder as it is now (sinceOf). */
    async markSince(files: GitFileDiff[], listed: readonly Listed[], folder: string, shown: (path: string) => string, deadline: number) {
        void deadline;
        const by = new Map(files.map((f) => [f.path, f]));
        const linked = new Map<string, boolean>();
        await Promise.all(listed.slice(0, 300).map(async (l) => {
            const f = by.get(shown(l.path));
            const since = f ? await this.markOf(folder, l, "all", linked, new Map()) : undefined;
            if (since) f!.since = since;
        }));
    }
}
