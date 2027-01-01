// A QR code of some text: bytes, error correction M, the smallest size it fits (ISO/IEC 18004).
// Drawn from what this Cavvy made itself (a phone's pairing link), so it's asked of no outside service.

/** Error correction bytes per block, and blocks, at level M, by version from 1. */
const ECC = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = EXP[i + 255] = x;
    LOG[x] = i;
    x = (x << 1) ^ (x & 128 ? 0x11d : 0);
}
const times = (a: number, b: number) => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0);

/** The error correction bytes of one block. */
function correction(data: Uint8Array, n: number): Uint8Array {
    // The generator polynomial, its leading 1 left out.
    const gen = new Uint8Array(n);
    gen[n - 1] = 1;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) gen[j] = times(gen[j]!, EXP[i]!) ^ (gen[j + 1] ?? 0);
    const out = new Uint8Array(n);
    for (const d of data) {
        const f = d ^ out[0]!;
        out.copyWithin(0, 1);
        out[n - 1] = 0;
        for (let j = 0; j < n; j++) out[j] = out[j]! ^ times(gen[j]!, f);
    }
    return out;
}

const alignments = (v: number, size: number): number[] => {
    if (v === 1) return [];
    const n = Math.floor(v / 7) + 2;
    const step = Math.ceil((size - 13) / (2 * n - 2)) * 2;
    return [6, ...Array.from({ length: n - 1 }, (_, i) => size - 7 - (n - 2 - i) * step)];
};

/** How many bytes a version's squares hold, error correction included. */
function capacity(v: number): number {
    const size = v * 4 + 17;
    const n = v === 1 ? 0 : Math.floor(v / 7) + 2;
    // Finders and format, timing, alignments (those on a timing line share it), version.
    return (size * size - 3 * 64 - 31 - 2 * (size - 16) - (n ? (n * n - 3) * 25 - (n - 2) * 10 : 0) - (v >= 7 ? 36 : 0)) >> 3;
}

/** Whether mask `m` turns the square at row `y`, column `x`. */
const masked = (m: number, y: number, x: number): boolean =>
    [(y + x) % 2, y % 2, x % 3, (y + x) % 3, ((y >> 1) + Math.floor(x / 3)) % 2, ((y * x) % 2) + ((y * x) % 3), (((y * x) % 2) + ((y * x) % 3)) % 2, (((y + x) % 2) + ((y * x) % 3)) % 2][m] === 0;

/** How hard a code is to read, as the standard counts it: the mask with the least is used. */
function penalty(q: boolean[][]): number {
    const size = q.length;
    let n = 0;
    let dark = 0;
    for (let i = 0; i < size; i++) {
        for (const at of [(j: number) => q[i]![j]!, (j: number) => q[j]![i]!]) {
            let run = 0;
            let bits = 0;
            for (let j = 0; j < size; j++) {
                run = j && at(j) === at(j - 1) ? run + 1 : 1;
                if (run === 5) n += 3;
                else if (run > 5) n++;
                bits = ((bits << 1) | Number(at(j))) & 0x7ff;
                if (j >= 10 && (bits === 0x5d0 || bits === 0x05d)) n += 40;
            }
        }
        for (let j = 0; j < size; j++) {
            if (q[i]![j]) dark++;
            if (i && j && q[i]![j] === q[i - 1]![j] && q[i]![j] === q[i]![j - 1] && q[i]![j] === q[i - 1]![j - 1]) n += 3;
        }
    }
    return n + 10 * Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5);
}

/** The code's squares by row, true where dark, with no margin. Throws when it's more than a code of 97 squares holds (665 bytes). */
export function qrCode(text: string): boolean[][] {
    const bytes = new TextEncoder().encode(text);
    const v = 1 + ECC.findIndex((e, i) => capacity(i + 1) - e * BLOCKS[i]! >= bytes.length + (i < 9 ? 2 : 3));
    if (!v) throw new Error("Too long for a QR code");
    const [size, ecc, blocks, all] = [v * 4 + 17, ECC[v - 1]!, BLOCKS[v - 1]!, capacity(v)];

    // What it says: bytes, how many, them, an end, and filling.
    const data = new Uint8Array(all - ecc * blocks);
    let bit = 0;
    const put = (x: number, n: number) => {
        for (let i = n - 1; i >= 0; i--, bit++) data[bit >> 3]! |= ((x >> i) & 1) << (7 - (bit & 7));
    };
    put(4, 4);
    put(bytes.length, v < 10 ? 8 : 16);
    for (const b of bytes) put(b, 8);
    for (let i = (bit + 4 + 7) >> 3, k = 0; i < data.length; i++, k++) data[i] = k % 2 ? 0x11 : 0xec;

    // In blocks, the last ones a byte longer, their bytes taken in turn.
    const short = blocks - (all % blocks);
    const len = Math.floor(all / blocks) - ecc;
    let from = 0;
    const parts = Array.from({ length: blocks }, (_, i) => {
        const d = data.subarray(from, (from += len + (i < short ? 0 : 1)));
        return { d, e: correction(d, ecc) };
    });
    const out: number[] = [];
    for (let i = 0; i <= len; i++) for (const p of parts) if (i < p.d.length) out.push(p.d[i]!);
    for (let i = 0; i < ecc; i++) for (const p of parts) out.push(p.e[i]!);

    const q: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
    const kept: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
    const set = (y: number, x: number, on: boolean) => {
        if (y < 0 || x < 0 || y >= size || x >= size) return;
        q[y]![x] = on;
        kept[y]![x] = true;
    };
    for (let i = 0; i < size; i++) {
        set(6, i, i % 2 === 0);
        set(i, 6, i % 2 === 0);
    }
    const ring = (y: number, x: number, r: number, light: number[]) => {
        for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) set(y + a, x + b, !light.includes(Math.max(Math.abs(a), Math.abs(b))));
    };
    for (const [y, x] of [[3, 3], [3, size - 4], [size - 4, 3]] as const) ring(y, x, 4, [2, 4]);
    const al = alignments(v, size);
    const last = al.length - 1;
    al.forEach((y, i) => al.forEach((x, j) => (i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0) || ring(y, x, 2, [1])));
    if (v >= 7) {
        let r = v;
        for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >> 11) * 0x1f25);
        const bits = (v << 12) | r;
        for (let i = 0; i < 18; i++) {
            const [a, b, on] = [size - 11 + (i % 3), Math.floor(i / 3), ((bits >> i) & 1) === 1];
            set(a, b, on);
            set(b, a, on);
        }
    }
    const format = (m: number) => {
        // Level M is 00, so what's said is the mask alone.
        let r = m;
        for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >> 9) * 0x537);
        const bits = ((m << 10) | r) ^ 0x5412;
        const on = (i: number) => ((bits >> i) & 1) === 1;
        for (let i = 0; i < 6; i++) set(i, 8, on(i));
        set(7, 8, on(6));
        set(8, 8, on(7));
        set(8, 7, on(8));
        for (let i = 9; i < 15; i++) set(8, 14 - i, on(i));
        for (let i = 0; i < 8; i++) set(8, size - 1 - i, on(i));
        for (let i = 8; i < 15; i++) set(size - 15 + i, 8, on(i));
        set(size - 8, 8, true);
    };
    format(0);

    // The bytes, in pairs of columns from the right, up and down by turns.
    let i = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let k = 0; k < size; k++) {
            for (const x of [right, right - 1]) {
                const y = ((right + 1) & 2) === 0 ? size - 1 - k : k;
                if (kept[y]![x]) continue;
                q[y]![x] = i < out.length * 8 && ((out[i >> 3]! >> (7 - (i & 7))) & 1) === 1;
                i++;
            }
        }
    }
    const turn = (m: number) => q.forEach((row, y) => row.forEach((on, x) => !kept[y]![x] && (row[x] = on !== masked(m, y, x))));
    let best = 0;
    let least = Infinity;
    for (let m = 0; m < 8; m++) {
        turn(m);
        format(m);
        const p = penalty(q);
        if (p < least) [least, best] = [p, m];
        turn(m);
    }
    turn(best);
    format(best);
    return q;
}

/** The dark squares as one path, a unit each, for an svg of `size` units a side. */
export function qrPath(text: string): { d: string; size: number } {
    const q = qrCode(text);
    let d = "";
    q.forEach((row, y) => {
        for (let x = 0; x < row.length; x++) {
            if (!row[x]) continue;
            const from = x;
            while (row[x + 1]) x++;
            d += `M${from} ${y}h${x - from + 1}v1H${from}z`;
        }
    });
    return { d, size: q.length };
}
