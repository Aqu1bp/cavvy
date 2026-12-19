// Which deleted files reappeared under new names, paired as `git diff -M` pairs them (Git's diffcore-rename, with its
// defaults: no copies, 50% similarity, diff.renameLimit 1000). Worked out here rather than asked of Git: a turn's
// changes are kept as versions of files, not as two trees Git could compare, and a turn that moved nothing starts
// nothing.

/** One side of a possible rename: a deleted file (its last version) or an added one (its first). */
export interface RenameSide { path: string; mode: string; oid: string }

const MAX_SCORE = 60000;
/** -M's default, 50%. */
const MIN_SCORE = 30000;
/** A file whose basename is unique on both sides pairs first, at a higher bar (diffcore-rename's basename_factor, 0.5). */
const BASENAME_SCORE = MIN_SCORE + (MAX_SCORE - MIN_SCORE) / 2;
/** diff.renameLimit's default: past this many sources times destinations, Git pairs exact renames only. */
const RENAME_LIMIT = 1000;
const CANDIDATES_PER_DST = 4;
const HASHBASE = 107927;

const regular = (mode: string) => mode === "100644" || mode === "100755";
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const byPath = (a: RenameSide, b: RenameSide) => Buffer.compare(Buffer.from(a.path, "utf-8"), Buffer.from(b.path, "utf-8"));

/**
 * The spans a file's similarity is counted in (diffcore-delta.c hash_chars): each line, or each 64 bytes of a longer
 * one, hashed, with the bytes counted under its hash. A text file's CR before LF isn't counted.
 */
export function spans(buf: Uint8Array): Map<number, number> {
    const out = new Map<number, number>();
    const text = buf.subarray(0, 8000).indexOf(0) < 0;
    let a1 = 0, a2 = 0, n = 0;
    const end = () => {
        const h = ((a1 + (Math.imul(a2, 0x61) >>> 0)) >>> 0) % HASHBASE;
        out.set(h, (out.get(h) ?? 0) + n);
        a1 = a2 = n = 0;
    };
    for (let i = 0; i < buf.length; i++) {
        const c = buf[i]!;
        if (text && c === 13 && i + 1 < buf.length && buf[i + 1] === 10) continue;
        const old1 = a1;
        a1 = (((a1 << 7) ^ (a2 >>> 25)) + c) >>> 0;
        a2 = ((a2 << 7) ^ (old1 >>> 25)) >>> 0;
        if (++n < 64 && c !== 10) continue;
        end();
    }
    if (n > 0) end();
    return out;
}

/** A file as it's compared: its size and spans. */
interface Hashed { size: number; spans: Map<number, number> }
/** Read and hashed this many at a time, so no more than these are held whole. */
const READ_BATCH = 16;

/** How alike two files are, out of MAX_SCORE (diffcore-rename.c estimate_similarity): bytes of `b` found in `a`, over the larger. */
function similarity({ size: as, spans: sa }: Hashed, { size: bs, spans: sb }: Hashed): number {
    const max = Math.max(as, bs), base = Math.min(as, bs);
    if (!bs || max * (MAX_SCORE - MIN_SCORE) < (max - base) * MAX_SCORE) return 0;
    let copied = 0;
    for (const [h, n] of sa) {
        const m = sb.get(h);
        if (m !== undefined) copied += Math.min(n, m);
    }
    return Math.floor((copied * MAX_SCORE) / max);
}

/**
 * Renames among `gone` (deleted files) and `came` (added ones): each added file's index in `came` with the deleted one
 * it's the other name of, by index in `gone`. Exact ones first (the same blob; a symbolic link's or another file
 * that isn't a regular one's only with the same mode), preferring one with the same basename; then regular files
 * alike by Git's measure, read with `read` (an id it can't give, or over its size, takes part in exact renames only).
 */
export async function pairRenames(gone: readonly RenameSide[], came: readonly RenameSide[], read: (oids: string[]) => Promise<Map<string, Uint8Array>>): Promise<Map<number, number>> {
    const pairs = new Map<number, number>();
    if (!gone.length || !came.length) return pairs;
    // In the order Git's diff queue has them, which decides between equals.
    const src = gone.map((s, i) => ({ s, i })).sort((a, b) => byPath(a.s, b.s));
    const dst = came.map((s, i) => ({ s, i })).sort((a, b) => byPath(a.s, b.s));
    const used = new Set<number>(), done = new Set<number>();
    const pair = (d: number, s: number) => {
        pairs.set(dst[d]!.i, src[s]!.i);
        done.add(d);
        used.add(s);
    };
    // Exact: the same blob. Of several, the first with the same basename, else the first.
    const byOid = new Map<string, number[]>();
    for (const [k, { s }] of src.entries()) {
        const list = byOid.get(s.oid);
        if (list) list.push(k);
        else byOid.set(s.oid, [k]);
    }
    for (const [d, { s: t }] of dst.entries()) {
        let best = -1, bestScore = -1;
        for (const k of byOid.get(t.oid) ?? []) {
            const s = src[k]!.s;
            if (used.has(k) || ((!regular(s.mode) || !regular(t.mode)) && s.mode !== t.mode)) continue;
            const score = basename(s.path) === basename(t.path) ? 1 : 0;
            if (score > bestScore) [best, bestScore] = [k, score];
        }
        if (best >= 0) pair(d, best);
    }
    // (A basename is unique among all that are left, whatever their kind; only regular files are compared.)
    const srcAll = [...src.keys()].filter((k) => !used.has(k)), dstAll = [...dst.keys()].filter((d) => !done.has(d));
    const srcLeft = srcAll.filter((k) => regular(src[k]!.s.mode)), dstLeft = dstAll.filter((d) => regular(dst[d]!.s.mode));
    if (!srcLeft.length || !dstLeft.length) return pairs;
    // Read only as they're needed, a few at a time, and kept as spans: one that can't be read is like nothing.
    const hashed = new Map<string, Hashed | undefined>();
    let failed = false;
    const load = async (oids: string[]) => {
        const want = [...new Set(oids)].filter((o) => !hashed.has(o));
        for (let i = 0; i < want.length && !failed; i += READ_BATCH) {
            const batch = want.slice(i, i + READ_BATCH);
            // (A read that fails ends reading: the rest are like nothing.)
            const bufs = await read(batch).catch(() => ((failed = true), new Map<string, Uint8Array>()));
            for (const o of batch) {
                const b = bufs.get(o);
                hashed.set(o, b && { size: b.length, spans: spans(b) });
            }
        }
    };
    const score = (k: number, d: number) => {
        const a = hashed.get(src[k]!.s.oid), b = hashed.get(dst[d]!.s.oid);
        return a && b ? similarity(a, b) : 0;
    };
    // A basename only one deleted and one added file have: those two, if they're alike enough.
    const unique = (keys: number[], side: typeof src) => {
        const seen = new Map<string, number>();
        for (const k of keys) {
            const b = basename(side[k]!.s.path);
            seen.set(b, seen.has(b) ? -1 : k);
        }
        return seen;
    };
    const srcNames = unique(srcAll, src), dstNames = unique(dstAll, dst);
    const byName: [number, number][] = [];
    for (const k of srcLeft) {
        const b = basename(src[k]!.s.path);
        const d = dstNames.get(b);
        if (srcNames.get(b) === k && d !== undefined && d >= 0 && regular(dst[d]!.s.mode)) byName.push([k, d]);
    }
    await load(byName.flatMap(([k, d]) => [src[k]!.s.oid, dst[d]!.s.oid]));
    for (const [k, d] of byName) if (!done.has(d) && score(k, d) >= BASENAME_SCORE) pair(d, k);
    const srcRest = srcLeft.filter((k) => !used.has(k)), dstRest = dstLeft.filter((d) => !done.has(d));
    if (!srcRest.length || !dstRest.length) return pairs;
    if ((srcRest.length > RENAME_LIMIT && dstRest.length > RENAME_LIMIT) || srcRest.length * dstRest.length > RENAME_LIMIT * RENAME_LIMIT) return pairs;
    await load([...srcRest.map((k) => src[k]!.s.oid), ...dstRest.map((d) => dst[d]!.s.oid)]);
    // Each added file's best few, then all of them best first, each file taken once.
    type Cand = { score: number; name: number; d: number; k: number };
    const worse = (a: Cand, b: Cand) => (a.score === b.score ? b.name - a.name : b.score - a.score);
    const all: Cand[] = [];
    for (const d of dstRest) {
        const slots: Cand[] = Array.from({ length: CANDIDATES_PER_DST }, () => ({ score: 0, name: 0, d: -1, k: -1 }));
        for (const k of srcRest) {
            const c: Cand = { score: score(k, d), name: basename(src[k]!.s.path) === basename(dst[d]!.s.path) ? 1 : 0, d, k };
            let w = 0;
            for (let j = 1; j < slots.length; j++) if (worse(slots[j]!, slots[w]!) > 0) w = j;
            if (worse(slots[w]!, c) > 0) slots[w] = c;
        }
        all.push(...slots);
    }
    // (Array.prototype.sort is stable, as Git's STABLE_QSORT is.)
    all.sort(worse);
    for (const c of all) {
        if (c.d < 0 || c.score < MIN_SCORE) break;
        if (done.has(c.d) || used.has(c.k)) continue;
        pair(c.d, c.k);
    }
    return pairs;
}
