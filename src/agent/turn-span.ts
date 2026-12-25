// What one turn changed in a folder: its two snapshots compared, with commits, rebases and the user's own changes since taken into account.

import { blobId, blobs, git, type Change, type Entry } from "../git/changes";
import { folderReflogMark } from "./turn-places";
import { classifyReflogMoves, diffTreeEntries, entriesAt, isAncestor, rebaseBegun, rebaseLeftOpen, nonByteComparable, normalizeLf, readReflogEntries, sameEntry, transportBaseline, type BaselineEntry, type MoveKind, type ReflogEntry, type LeftWork } from "./turn-baseline";
import type { SnapshotTurn, TurnCapture } from "./turn-record";
import { type SnapshotRepository, stood, pathMap, hasReflogTracking, nestedWorktreeFilter } from "./snapshot-paths";
import type { SnapshotStore } from "./snapshot-store";
import type { SnapshotCapture } from "./snapshot-capture";

interface Span {
    changes: Change[];
    syntheticBlobs: Map<string, Buffer>;
    aside: MoveKind[];
    conflicts: string[];
    ambiguousReset?: boolean;
    unread?: boolean;
    left: { at: string; on?: string; files: Map<string, { old?: Entry; now?: Entry }> }[];
    /** Per file shown as its commits have it, not as the folder did: the file as the folder had it at the end (OwnFile.r). */
    raws: Map<string, Entry>;
}

/** `side`: a commit's version stands for the folder's at one end or both (sided), the folder having `was` and `folder`. */
interface Candidate { path: string; old?: Entry; now?: Entry; fromCommit: boolean; note?: string; skipped: boolean; side?: boolean; was?: Entry; folder?: Entry }

type SpanObjects = Pick<SnapshotStore, "entriesIn" | "differ" | "readEnv" | "holds">;

/**
 * What a turn changed on its own, from its two captures of the folder:
 *   1. Its start is carried across every move of HEAD made while it ran that brought others' history in (a
 *      fast-forward, merge, pull, rebase, branch switch or hard reset), as its reflog had them (`moved`).
 *   2. The carried start is compared with its end (line endings settled for a start that came from a commit, and
 *      a filtered file compared without running the repository's filter).
 *   3. Nested worktrees' folders and other sessions' edits (`notOurs`) are left out.
 * `left`: what it committed and then switched away from (LeftWork), where no commit the folder ended on has it.
 */
export class TurnSpan {
    private readonly start: TurnCapture;
    private readonly end: TurnCapture;

    constructor(
        private readonly repo: Pick<SnapshotRepository, "algo" | "root" | "ensureLocated">,
        private readonly objects: SpanObjects,
        private readonly folder: Pick<SnapshotCapture, "storedAsIs">,
        private readonly turns: ReadonlyMap<number, SnapshotTurn>,
        private readonly turn: SnapshotTurn,
        private readonly deadline: number,
    ) {
        this.start = turn.start;
        this.end = turn.end!;
    }

    private readonly syntheticBlobs = new Map<string, Buffer>();
    private aside: MoveKind[] = [];
    private conflicts: string[] = [];
    private ambiguousReset = false;
    private unread = false;
    private left: { at: string; on?: string; files: Map<string, { old?: Entry; now?: Entry; under?: Entry }> }[] = [];
    // 0. Files in conflict as it ended (stuck), or as it began (the turn before's, where each is still as that turn
    // left it): the folder has Git's block in them, which is no turn's work. Each is taken as the commit HEAD was on
    // has it: the turn's own commits' lines, less those of one a rebase stopped on (left on its branch, below).
    /** At its end, and at its start: none where the commit hasn't the file. */
    private readonly sided = new Map<string, Entry | undefined>();
    private readonly sidedStart = new Map<string, Entry | undefined>();
    // 1. Where HEAD moved during it (no git is started in the common case, where its reflog didn't grow).
    private baseline = new Map<string, BaselineEntry>();
    private ownCommitBlobs: Map<string, Entry> | undefined;
    private readonly drop = new Set<string>();
    private readonly overrideNow = new Map<string, Entry>();
    private readonly overrideOld = new Map<string, Entry>();

    async compute(): Promise<Span> {
        const { turn, deadline, start } = this;
        if (hasReflogTracking(turn) && start.root && (turn.stuck || turn.stuckAtStart)) await this.conflictSides();
        if (hasReflogTracking(turn) && start.root) await this.transport(start.root);

        const candidates = await this.candidates();
        await this.resolveConversions(candidates);

        // 4. Filter out nested worktree folders and other sessions' edits.
        const inWorktree = await nestedWorktreeFilter(start.root ?? this.repo.root, deadline);
        const theirs = new Set(turn.notOurs ?? []);
        for (const c of candidates) if (theirs.has(c.path) || inWorktree(c.path)) this.drop.add(c.path);

        const changes: Change[] = [];
        const raws = new Map<string, Entry>();
        for (const c of candidates) {
            if (this.drop.has(c.path)) continue;
            const old = this.overrideOld.get(c.path) ?? c.old;
            const now = this.overrideNow.get(c.path) ?? c.now;
            if (!c.skipped && sameEntry(old, now)) continue;
            if (c.now && now && !sameEntry(c.now, now)) raws.set(c.path, c.now);
            changes.push({
                path: c.path,
                old,
                now,
                indexed: true,
                change: c.skipped ? "modified" : !old ? "added" : !now ? "deleted" : old.mode.slice(0, 3) !== now.mode.slice(0, 3) ? "typechange" : "modified",
                note: c.note,
                kind: (now ?? old)?.mode === "120000" ? "link" : undefined,
            });
        }
        changes.sort((a, b) => a.path.localeCompare(b.path));
        // Only disclose conflicts for paths that survived filtering.
        const keptPaths = new Set(changes.map((c) => c.path));
        this.conflicts = this.conflicts.filter((p) => keptPaths.has(p));

        if (this.left.length && start.root) await this.filterLeft(start.root, changes, theirs, inWorktree);
        return { raws, changes, syntheticBlobs: this.syntheticBlobs, aside: this.aside, conflicts: this.conflicts, ...(this.ambiguousReset ? { ambiguousReset: true } : {}), ...(this.unread ? { unread: true } : {}), left: this.left };
    }

    private async conflictSides() {
        const { turn, deadline, start } = this;
        const at = async (head: string, paths: readonly string[], into: Map<string, Entry | undefined>) => {
            const has = await git(start.root!, ["ls-tree", "-z", "-r", head, "--", ...paths], { deadline, maxBytes: 16 * 1024 * 1024, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" } }).catch(() => undefined);
            if (!has || has.code || has.cut) return void (this.unread = true);
            for (const p of paths) into.set(p, undefined);
            for (const line of has.out.toString("utf-8").split("\0")) {
                const tab = line.indexOf("\t");
                const [mode, , oid] = line.slice(0, Math.max(tab, 0)).split(" ");
                if (tab > 0 && mode && oid && into.has(line.slice(tab + 1))) into.set(line.slice(tab + 1), { mode, oid });
            }
        };
        if (turn.stuck) await at(turn.stuck.head, turn.stuck.paths, this.sided);
        const was = turn.stuckAtStart, before = was && this.turns.get(was.turn);
        if (was && before?.end?.tree && start.tree) {
            const [left, found] = await Promise.all([this.objects.entriesIn(before.end, was.paths), this.objects.entriesIn(start, was.paths)]);
            const still = was.paths.filter((p) => sameEntry(left.get(p), found.get(p)));
            if (still.length) await at(was.head, still, this.sidedStart);
        }
    }

    private async transport(root: string) {
        const { turn, deadline, start, end } = this;
        const unchangedReflog = start.reflog && end.reflog && start.reflog.gitDir === end.reflog.gitDir && start.reflog.size === end.reflog.size;
        const gitDir = unchangedReflog ? undefined : start.reflog?.gitDir ?? (await folderReflogMark(root))?.gitDir;
        // Its moves as kept with it when it ended; the reflog itself for one that kept none.
        const entries: ReflogEntry[] = !gitDir ? [] : turn.moved ? turn.moved.map((e) => ({ ...e, rangeIndex: 0 }))
            : await readReflogEntries(gitDir, { ranges: [{ start: start.reflog, end: end.reflog, span: [turn.startedAt, turn.endedAt ?? turn.startedAt] as const }], onUnread: () => (this.unread = true) });
        // A merge under way that moved no branch has no entry: one the turn began, or one of the turn before's gone since.
        const began = turn.merging?.began ? turn.merging : undefined;
        // (Not one quit with its conflicts unsettled: what it merged is in the folder still.)
        const quitMerge = !!turn.stuck && !turn.merging && !turn.concludes;
        const gone = turn.mergeAtStart && turn.merging?.with !== turn.mergeAtStart.with && !quitMerge ? turn.mergeAtStart : undefined;
        const classified = entries.length || began || gone ? await classifyReflogMoves(root, entries, deadline, undefined, { began, gone, stopped: turn.rebasing }) : undefined;
        if (classified?.unread) this.unread = true;
        // (A reset that only went back down the turn's own commits brought nothing in: but it left them.)
        if (classified?.moves.length || classified?.undone?.length) {
            await this.repo.ensureLocated(deadline);
            const rawDiffer = await this.objects.differ(start, end, deadline);
            const startCache = new Map<string, Entry | undefined>();
            const endCache = new Map<string, Entry | undefined>();
            for (const [p, d] of rawDiffer) {
                startCache.set(p, d.old);
                endCache.set(p, d.now);
            }
            for (const [p, e] of this.sidedStart) startCache.set(p, e);
            for (const [p, e] of this.sided) endCache.set(p, e);
            const getStart = async (ps: readonly string[]) => {
                const missing = ps.filter((p) => !startCache.has(p));
                if (missing.length) {
                    for (const [p, e] of await this.objects.entriesIn(start, missing)) {
                        startCache.set(p, e);
                        if (!endCache.has(p)) endCache.set(p, e); // Not in rawDiffer => end equals start.
                    }
                }
                return new Map(ps.map((p) => [p, startCache.get(p)]));
            };
            const getEnd = async (ps: readonly string[]) => {
                const missing = ps.filter((p) => !endCache.has(p));
                if (missing.length) {
                    for (const [p, e] of await this.objects.entriesIn(end, missing)) {
                        endCache.set(p, e);
                        if (!startCache.has(p)) startCache.set(p, e);
                    }
                }
                return new Map(ps.map((p) => [p, endCache.get(p)]));
            };
            const transported = await transportBaseline({
                root,
                algo: this.repo.algo,
                moves: classified.moves,
                ownCommits: classified.ownCommits,
                getStart,
                getEnd,
                changed: [...new Set([...rawDiffer.keys(), ...this.sidedStart.keys(), ...this.sided.keys()])],
                readEnv: this.objects.readEnv(),
                isUnreadable: (p) => Object.hasOwn(end.skipped, p),
                head: entries.at(-1)?.to ?? (began ?? gone)!.head,
                undone: classified.undone,
                owns: classified.owns,
                storedAsIs: (ps, dl) => this.folder.storedAsIs([...ps], dl),
                deadline,
            });
            this.baseline = transported.baseline;
            this.ownCommitBlobs = transported.ownCommitBlobs;
            for (const [id, buf] of transported.syntheticBlobs) this.syntheticBlobs.set(id, buf);
            this.aside = transported.applied;
            this.conflicts = transported.conflicts;
            this.ambiguousReset = !!transported.ambiguousReset;
            this.unread ||= !!transported.unread;
            await this.resolveRebase(root, entries, classified.ownCommits);
            if (transported.left?.length) {
                await this.branchesLeft(root, entries.at(-1)?.to ?? (began ?? gone)!.head, entries, classified.ownCommits, transported.left);
            }
        }
    }

    private async resolveRebase(folder: string, entries: ReflogEntry[], ownCommits: [string, string][]) {
        const { turn, deadline } = this;
        // A rebase stopped on a conflict: HEAD is the commit it was moved onto, with those made again so far. A
        // file in conflict has none of the turn's lines there unless a commit of its own under the one it
        // stopped on changed it: so it began as HEAD has it, whatever merging what came in for it gave.
        // One it quit doesn't say where it had stopped: so only with HEAD still on the commit it was moved onto.
        const madeOn = new Map(ownCommits.map(([from, to]) => [to, from]));
        const quit = !turn.rebasing && !turn.merging && turn.stuck && rebaseLeftOpen(entries) && rebaseBegun(entries)!.to === turn.stuck.head && !madeOn.has(turn.stuck.head);
        if ((turn.rebasing || quit) && this.sided.size) {
            const under = turn.rebasing && madeOn.get(turn.rebasing.stopped);
            let mine = new Set<string>();
            if (under && madeOn.has(under)) {
                let root = under;
                for (let n = 0; n < 4096 && madeOn.has(root); n++) root = madeOn.get(root)!;
                mine = new Set((await diffTreeEntries(folder, root, under, deadline, undefined, () => (this.unread = true))).keys());
            }
            for (const [p, e] of this.sided) {
                // (Nor one in conflict as it began: that began as the commit HEAD was on then has it.)
                if (mine.has(p) || this.sidedStart.has(p)) continue;
                this.baseline.set(p, { entry: e, fromCommit: true });
                this.conflicts = this.conflicts.filter((c) => c !== p);
            }
        }
    }

    private async branchesLeft(root: string, head: string, entries: ReflogEntry[], ownCommits: [string, string][], left: LeftWork[]) {
        const { turn, deadline } = this;
        // Not what the commit the folder ended on has (it came back, or merged it), nor what another
        // commit it left has as well (that one says it): by Git's own account, and by the turn's own
        // commits, each made on the one before (an amended one in place of it).
        const madeOn = new Map(ownCommits.map(([from, to]) => [to, from]));
        const under = (top: string, c: string) => {
            for (let x: string | undefined = top, n = 0; x !== undefined && n < 4096; x = madeOn.get(x), n++) if (x === c) return true;
            return false;
        };
        const within = async (top: string, c: string) => under(top, c) || (await isAncestor(root, c, top, deadline));
        for (const [i, l] of left.entries()) {
            // (A commit the folder's own has under it may still be left: a later commit there can have
            // taken its work out again. The files say, below.)
            // The same commit left twice is said once, the last time.
            if (head === l.at || left.some((other, j) => j > i && other.at === l.at)) continue;
            // Nor what it went back to and threw away (a reset, the branch deleted or moved): left is what
            // a branch still has, as Git says now.
            // (The branch a rebase that stopped was moving has its commits until the rebase is finished: by the
            // rebase's own record as the turn ended, whatever has become of the branch since.)
            const moving = turn.rebasing?.on && l.at === rebaseBegun(entries)?.from ? turn.rebasing.on : undefined;
            const on = moving ? undefined : await git(root, ["for-each-ref", "--format=%(objectname) %(refname)", "--contains", l.at, "refs/heads", "refs/remotes"], { deadline, privateEnv: { GIT_NO_REPLACE_OBJECTS: "1" } }).catch(() => undefined);
            // (Not one at the commit the folder ended on: what that has is the folder's to show.)
            const has = moving ?? (!on || on.code || on.cut ? undefined : (on.out.toString().split("\n").find((line) => line && !line.startsWith(`${head} `))?.split(" ")[1] ?? ""));
            if (has === undefined) this.unread = true;
            else if (!has) continue;
            // The turn's work that the commit left and the folder's commit both have isn't left: where
            // the folder's commit still has every line of it. Where a later commit there took some of it
            // out again, the file is listed with it, as the commit left has it.
            for (const [p, f] of l.files) {
                if (!f.shared) continue;
                if (!(await this.objects.holds(f.shared.was, f.shared.has, f.shared.head, deadline, this.syntheticBlobs))) f.old = f.shared.alone;
                delete f.shared;
                if (sameEntry(f.old, f.now)) l.files.delete(p);
            }
            if (!l.files.size) continue;
            // The branch, as the switch away from it named it (a commit's id: it was on none); after a
            // reset away from it, one that has it.
            const named = entries.findLast((e) => e.from === l.at && /^checkout: moving from \S+ to /.test(e.msg))?.msg.match(/^checkout: moving from (\S+) to /)?.[1]
                ?? (entries.some((e) => e.from === l.at && /^checkout:/.test(e.msg)) ? undefined : has?.replace(/^refs\/(heads|remotes)\//, ""));
            this.left.push({ at: l.at, ...(named && !l.at.startsWith(named) ? { on: named.slice(0, 256) } : {}), files: l.files });
        }
        // What another commit left has as well, on top of this one, that one says: where it still has
        // every line of it (as above).
        for (const l of this.left) {
            for (const other of this.left) {
                if (other === l || !l.files.size || !(await within(other.at, l.at))) continue;
                const there = await entriesAt(root, other.at, [...l.files.keys()], deadline);
                for (const [p, f] of l.files) if (await this.objects.holds(f.old, f.now, there.get(p), deadline, this.syntheticBlobs)) l.files.delete(p);
            }
        }
        this.left = this.left.filter((l) => l.files.size);
    }

    private async candidates() {
        const { deadline, start, end } = this;
        // 2. Compare transported baseline against `end`.
        const skipped = pathMap(start.skipped, end.skipped);
        const rawDiffer = start.tree && start.tree === end.tree && !this.baseline.size && !Object.keys(skipped).length
            ? new Map<string, { old?: Entry; now?: Entry }>()
            : await this.objects.differ(start, end, deadline);

        // Paths touched by baseline transport that weren't in rawDiffer (e.g. brought in then reverted back to start).
        const extraPaths = [...new Set([...this.baseline.keys(), ...this.sidedStart.keys(), ...this.sided.keys()])].filter((p) => !rawDiffer.has(p));
        const extraEnd = extraPaths.length ? await this.objects.entriesIn(end, extraPaths) : new Map<string, Entry | undefined>();

        const candidates: Candidate[] = [];
        for (const path of new Set([...rawDiffer.keys(), ...this.baseline.keys(), ...Object.keys(skipped), ...this.sidedStart.keys(), ...this.sided.keys()])) {
            if (stood(start, end, path)) continue;
            const b = this.baseline.get(path);
            const isSkipped = Object.hasOwn(skipped, path);
            const folder = rawDiffer.has(path) ? rawDiffer.get(path)!.now : extraEnd.get(path);
            const began = rawDiffer.has(path) ? rawDiffer.get(path)!.old : extraEnd.get(path);
            const was = b ? b.entry : began;
            const old = b || isSkipped || !this.sidedStart.has(path) ? was : this.sidedStart.get(path);
            const now = !isSkipped && this.sided.has(path) ? this.sided.get(path) : folder;
            if (!isSkipped && (this.sidedStart.has(path) || this.sided.has(path))) {
                // (Kept apart from the files it lists for now: the line endings below may still say the two are alike.)
                if (!sameEntry(old, now)) candidates.push({ path, old, now, fromCommit: !!b?.fromCommit, skipped: false, side: true, was, folder });
                continue;
            }
            if (!isSkipped && sameEntry(old, now)) continue;
            // A submodule's entry, which a move of HEAD brought: commits have it and a capture of the folder never
            // does, so there is nothing of the turn's to tell from it.
            if (!isSkipped && old?.mode === "160000" && !now) continue;
            candidates.push({ path, old, now, fromCommit: !!b?.fromCommit, note: skipped[path], skipped: isSkipped });
        }
        return candidates;
    }

    /** A blob without the line endings a checkout adds, as an entry of its own where that changes it. */
    private lf(e: Entry, buf: Buffer): { entry: Entry; buf: Buffer } {
        const flat = normalizeLf(buf);
        if (flat.equals(buf)) return { entry: e, buf };
        const oid = blobId(flat, this.repo.algo);
        this.syntheticBlobs.set(oid, flat);
        return { entry: { mode: e.mode, oid, size: flat.length }, buf: flat };
    }

    private async resolveConversions(candidates: Candidate[]) {
        const { deadline, start } = this;
        // 3. For commit-sourced baselines on non-asIs files, settle EOL / filter conversion against raw closing capture.
        const commitDiffers = candidates.filter((c) => (c.fromCommit || c.side) && !c.skipped && c.old && c.now && c.old.mode === c.now.mode && !sameEntry(c.old, c.now));
        if (commitDiffers.length && start.root) {
            const asIs = await this.folder.storedAsIs(commitDiffers.map((c) => c.path), deadline);
            const converted = commitDiffers.filter((c) => !asIs.has(c.path));
            if (converted.length) {
                const filtered = await nonByteComparable(start.root, converted.map((c) => c.path), deadline);
                for (const c of converted) {
                    if (!filtered.has(c.path)) continue;
                    // (A filtered file's two sides can't be compared as bytes: it stays as the folder has it.)
                    if (c.side) {
                        c.side = false;
                        c.old = c.was;
                        c.now = c.folder;
                        continue;
                    }
                    const committed = this.ownCommitBlobs?.get(c.path);
                    if (committed && !sameEntry(c.old, committed)) {
                        this.overrideNow.set(c.path, committed);
                    } else {
                        this.drop.add(c.path);
                    }
                }
                const eolOnly = converted.filter((c) => !filtered.has(c.path));
                if (eolOnly.length) {
                    const needOld = eolOnly.map((c) => c.old!.oid).filter((id) => !this.syntheticBlobs.has(id));
                    const needNow = eolOnly.map((c) => c.now!.oid).filter((id) => !this.syntheticBlobs.has(id));
                    const [oldLoaded, nowLoaded] = await Promise.all([
                        needOld.length ? blobs(start.root, [...new Set(needOld)], deadline, this.objects.readEnv()) : Promise.resolve(new Map<string, Buffer>()),
                        needNow.length ? blobs(start.root, [...new Set(needNow)], deadline, this.objects.readEnv()) : Promise.resolve(new Map<string, Buffer>()),
                    ]);
                    for (const c of eolOnly) {
                        const oldBuf = this.syntheticBlobs.get(c.old!.oid) ?? oldLoaded.get(c.old!.oid);
                        const nowBuf = this.syntheticBlobs.get(c.now!.oid) ?? nowLoaded.get(c.now!.oid);
                        if (!oldBuf || !nowBuf) continue;
                        const o = this.lf(c.old!, oldBuf), n = this.lf(c.now!, nowBuf);
                        if (o.buf.equals(n.buf)) this.drop.add(c.path);
                        else {
                            if (o.entry !== c.old) this.overrideOld.set(c.path, o.entry);
                            if (n.entry !== c.now) this.overrideNow.set(c.path, n.entry);
                        }
                    }
                }
            }
        }
    }

    private async filterLeft(root: string, changes: Change[], theirs: Set<string>, inWorktree: (p: string) => boolean) {
        const { deadline } = this;
        // 5. What it left on a branch: the same files left out, and a start that is the folder's bytes compared with a
        // commit's as Git would store them.
        for (const l of this.left) for (const p of [...l.files.keys()]) if (theirs.has(p) || inWorktree(p)) l.files.delete(p);
        const paths = [...new Set(this.left.flatMap((l) => [...l.files.keys()]))];
        const asIs = paths.length ? await this.folder.storedAsIs(paths, deadline) : new Set<string>();
        const converted = paths.filter((p) => !asIs.has(p));
        if (converted.length) {
            const filtered = await nonByteComparable(root, converted, deadline);
            const plain = this.left.flatMap((l) => converted.filter((p) => !filtered.has(p) && l.files.has(p)).flatMap((p) => [l.files.get(p)!.old, l.files.get(p)!.now]))
                .filter((e): e is Entry => !!e && (e.mode === "100644" || e.mode === "100755") && !this.syntheticBlobs.has(e.oid)).map((e) => e.oid);
            const loaded = plain.length ? await blobs(root, [...new Set(plain)], deadline, this.objects.readEnv()) : new Map<string, Buffer>();
            for (const l of this.left) {
                for (const p of converted) {
                    const f = l.files.get(p);
                    if (!f) continue;
                    // A filtered file: as the commits have it, which is Git's own account of it.
                    if (filtered.has(p)) {
                        if (sameEntry(f.under, f.now)) l.files.delete(p);
                        else l.files.set(p, { old: f.under, now: f.now });
                        continue;
                    }
                    const oldBuf = f.old && (this.syntheticBlobs.get(f.old.oid) ?? loaded.get(f.old.oid)), nowBuf = f.now && (this.syntheticBlobs.get(f.now.oid) ?? loaded.get(f.now.oid));
                    const o = f.old && oldBuf ? this.lf(f.old, oldBuf) : undefined, n = f.now && nowBuf ? this.lf(f.now, nowBuf) : undefined;
                    if (o && n && o.buf.equals(n.buf) && f.old!.mode === f.now!.mode) l.files.delete(p);
                    else l.files.set(p, { old: o?.entry ?? f.old, now: n?.entry ?? f.now });
                }
            }
        }
        // The very change the folder shows for the file (a reset that kept the files, a file copied back from
        // the branch): said once, there.
        const inFolder = new Map(changes.map((c) => [c.path, c]));
        for (const l of this.left) {
            for (const [p, f] of l.files) {
                const c = inFolder.get(p);
                if (c && sameEntry(c.old, f.old) && sameEntry(c.now, f.now)) l.files.delete(p);
            }
        }
        this.left = this.left.filter((l) => l.files.size);
    }
}
