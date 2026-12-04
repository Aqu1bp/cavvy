// QR codes (ISO/IEC 18004), for the code a phone scans to pair with this
// computer: text in byte mode, error correction M, the smallest version it
// fits, and the mask with the lowest penalty. Pure: the GUI draws the result,
// and so can a terminal.
//
// The steps follow Project Nayuki's QR Code generator (MIT), which the spec's
// own worked examples check out against.

export type QrMatrix = boolean[][];

/** Error correction M: codewords of error correction in each block, by version (index 0 unused). */
const ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
/** Error correction M: how many blocks, by version. */
const BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
/** Format bits for error correction M. */
const ECL_M = 0;

/** Modules for data and error correction in a symbol of version `v`: all but the function patterns. */
export function rawDataModules(v: number): number {
    let n = (16 * v + 128) * v + 64;
    if (v >= 2) {
        const align = Math.floor(v / 7) + 2;
        n -= (25 * align - 10) * align - 55;
        if (v >= 7) n -= 36;
    }
    return n;
}

/** Bytes of data version `v` holds at M (after the error correction). */
export function dataCodewords(v: number): number {
    return Math.floor(rawDataModules(v) / 8) - ECC_PER_BLOCK[v]! * BLOCKS[v]!;
}

/** GF(2^8) with the polynomial x^8 + x^4 + x^3 + x^2 + 1. */
function gfMul(x: number, y: number): number {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
        z = (z << 1) ^ ((z >>> 7) * 0x11d);
        z ^= ((y >>> i) & 1) * x;
    }
    return z & 0xff;
}

export function rsDivisor(degree: number): number[] {
    const out: number[] = new Array(degree).fill(0);
    out[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
        for (let j = 0; j < out.length; j++) {
            out[j] = gfMul(out[j]!, root);
            if (j + 1 < out.length) out[j]! ^= out[j + 1]!;
        }
        root = gfMul(root, 0x02);
    }
    return out;
}

/** The error correction codewords for `data` (Reed-Solomon remainder). */
export function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
    const out: number[] = divisor.map(() => 0);
    for (const b of data) {
        const factor = b ^ out.shift()!;
        out.push(0);
        divisor.forEach((coef, i) => (out[i]! ^= gfMul(coef, factor)));
    }
    return out;
}

/** The data codewords for `bytes` in byte mode at version `v`, padded to fill it. */
function encodeData(bytes: Uint8Array, v: number): number[] {
    const bits: number[] = [];
    const put = (val: number, len: number) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    put(0b0100, 4);
    put(bytes.length, v <= 9 ? 8 : 16);
    for (const b of bytes) put(b, 8);
    const capacity = dataCodewords(v) * 8;
    put(0, Math.min(4, capacity - bits.length));
    put(0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
    const out: number[] = [];
    for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
    return out;
}

/** Splits the data into blocks, adds each one's error correction, and interleaves them. */
export function withErrorCorrection(data: readonly number[], v: number): number[] {
    const numBlocks = BLOCKS[v]!;
    const eccLen = ECC_PER_BLOCK[v]!;
    const raw = Math.floor(rawDataModules(v) / 8);
    const numShort = numBlocks - (raw % numBlocks);
    const shortLen = Math.floor(raw / numBlocks);
    const divisor = rsDivisor(eccLen);
    const blocks: number[][] = [];
    for (let i = 0, k = 0; i < numBlocks; i++) {
        const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
        k += dat.length;
        const ecc = rsRemainder(dat, divisor);
        if (i < numShort) dat.push(0);
        blocks.push([...dat, ...ecc]);
    }
    const out: number[] = [];
    for (let i = 0; i < blocks[0]!.length; i++) {
        blocks.forEach((block, j) => {
            if (i !== shortLen - eccLen || j >= numShort) out.push(block[i]!);
        });
    }
    return out;
}

function alignmentPositions(v: number, size: number): number[] {
    if (v === 1) return [];
    const n = Math.floor(v / 7) + 2;
    const step = Math.floor((v * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
    const out = [6];
    for (let pos = size - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
    return out;
}

const bit = (x: number, i: number) => ((x >>> i) & 1) !== 0;

/** The 15 format bits for error correction M and `mask`. */
export function formatBits(mask: number): number {
    const data = (ECL_M << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
}

class QrSymbol {
    readonly size: number;
    readonly modules: QrMatrix;
    private readonly fn: boolean[][];

    constructor(readonly version: number) {
        this.size = version * 4 + 17;
        this.modules = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
        this.fn = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
        this.drawFunctionPatterns();
    }

    private set(x: number, y: number, dark: boolean) {
        this.modules[y]![x] = dark;
        this.fn[y]![x] = true;
    }

    private drawFunctionPatterns() {
        const s = this.size;
        for (let i = 0; i < s; i++) {
            this.set(6, i, i % 2 === 0);
            this.set(i, 6, i % 2 === 0);
        }
        for (const [x, y] of [
            [3, 3],
            [s - 4, 3],
            [3, s - 4],
        ] as const) {
            for (let dy = -4; dy <= 4; dy++) {
                for (let dx = -4; dx <= 4; dx++) {
                    const d = Math.max(Math.abs(dx), Math.abs(dy));
                    const xx = x + dx;
                    const yy = y + dy;
                    if (xx >= 0 && xx < s && yy >= 0 && yy < s) this.set(xx, yy, d !== 2 && d !== 4);
                }
            }
        }
        const pos = alignmentPositions(this.version, s);
        const last = pos.length - 1;
        for (let i = 0; i < pos.length; i++) {
            for (let j = 0; j < pos.length; j++) {
                if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
                for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) this.set(pos[i]! + dx, pos[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
            }
        }
        this.drawFormat(0);
        if (this.version >= 7) {
            let rem = this.version;
            for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
            const b = (this.version << 12) | rem;
            for (let i = 0; i < 18; i++) {
                const a = s - 11 + (i % 3);
                const c = Math.floor(i / 3);
                this.set(a, c, bit(b, i));
                this.set(c, a, bit(b, i));
            }
        }
    }

    drawFormat(mask: number) {
        const b = formatBits(mask);
        const s = this.size;
        for (let i = 0; i <= 5; i++) this.set(8, i, bit(b, i));
        this.set(8, 7, bit(b, 6));
        this.set(8, 8, bit(b, 7));
        this.set(7, 8, bit(b, 8));
        for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(b, i));
        for (let i = 0; i < 8; i++) this.set(s - 1 - i, 8, bit(b, i));
        for (let i = 8; i < 15; i++) this.set(8, s - 15 + i, bit(b, i));
        this.set(8, s - 8, true);
    }

    drawCodewords(data: readonly number[]) {
        const s = this.size;
        let i = 0;
        for (let right = s - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (let vert = 0; vert < s; vert++) {
                for (let j = 0; j < 2; j++) {
                    const x = right - j;
                    const upward = ((right + 1) & 2) === 0;
                    const y = upward ? s - 1 - vert : vert;
                    if (!this.fn[y]![x] && i < data.length * 8) {
                        this.modules[y]![x] = bit(data[i >>> 3]!, 7 - (i & 7));
                        i++;
                    }
                }
            }
        }
    }

    /** XORs mask `m` over the data modules: applying it twice takes it off. */
    applyMask(m: number) {
        for (let y = 0; y < this.size; y++) {
            for (let x = 0; x < this.size; x++) {
                let invert: boolean;
                switch (m) {
                    case 0: invert = (x + y) % 2 === 0; break;
                    case 1: invert = y % 2 === 0; break;
                    case 2: invert = x % 3 === 0; break;
                    case 3: invert = (x + y) % 3 === 0; break;
                    case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
                    case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
                    case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
                    default: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
                }
                if (!this.fn[y]![x] && invert) this.modules[y]![x] = !this.modules[y]![x];
            }
        }
    }

    penalty(): number {
        const s = this.size;
        const m = this.modules;
        let score = 0;
        const addHistory = (run: number, history: number[]) => {
            if (history[0] === 0) run += s;
            history.pop();
            history.unshift(run);
        };
        const countPatterns = (h: number[]) => {
            const n = h[1]!;
            const core = n > 0 && h[2] === n && h[3] === n * 3 && h[4] === n && h[5] === n;
            return (core && h[0]! >= n * 4 && h[6]! >= n ? 1 : 0) + (core && h[6]! >= n * 4 && h[0]! >= n ? 1 : 0);
        };
        const terminate = (color: boolean, run: number, history: number[]) => {
            if (color) {
                addHistory(run, history);
                run = 0;
            }
            run += s;
            addHistory(run, history);
            return countPatterns(history);
        };
        for (const byRow of [true, false]) {
            for (let a = 0; a < s; a++) {
                let color = false;
                let run = 0;
                const history = [0, 0, 0, 0, 0, 0, 0];
                for (let b = 0; b < s; b++) {
                    const here = byRow ? m[a]![b]! : m[b]![a]!;
                    if (here === color) {
                        run++;
                        if (run === 5) score += 3;
                        else if (run > 5) score++;
                    } else {
                        addHistory(run, history);
                        if (!color) score += countPatterns(history) * 40;
                        color = here;
                        run = 1;
                    }
                }
                score += terminate(color, run, history) * 40;
            }
        }
        for (let y = 0; y < s - 1; y++) {
            for (let x = 0; x < s - 1; x++) {
                const c = m[y]![x];
                if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
            }
        }
        let dark = 0;
        for (const row of m) for (const v of row) if (v) dark++;
        const total = s * s;
        score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
        return score;
    }
}

/**
 * The QR code for `text` (UTF-8, byte mode, error correction M): rows of
 * modules, true for dark, without the quiet zone (four modules) round it.
 * `mask` forces one (0–7); otherwise the one the spec's penalty rules prefer.
 */
export function qrEncode(text: string, o: { mask?: number } = {}): QrMatrix {
    const bytes = new TextEncoder().encode(text);
    let v = 1;
    for (; v <= 40; v++) if (4 + (v <= 9 ? 8 : 16) + bytes.length * 8 <= dataCodewords(v) * 8) break;
    if (v > 40) throw new Error("Too long for a QR code.");
    const codewords = withErrorCorrection(encodeData(bytes, v), v);
    const sym = new QrSymbol(v);
    sym.drawCodewords(codewords);
    let mask = o.mask;
    if (mask === undefined) {
        let best = Infinity;
        for (let m = 0; m < 8; m++) {
            sym.applyMask(m);
            sym.drawFormat(m);
            const p = sym.penalty();
            if (p < best) {
                best = p;
                mask = m;
            }
            sym.applyMask(m);
        }
    }
    sym.applyMask(mask!);
    sym.drawFormat(mask!);
    return sym.modules;
}

/** An SVG path of the dark modules, one unit each, offset by the quiet zone: for a viewBox of `size + 2 * margin`. */
export function qrPath(m: QrMatrix, margin = 4): string {
    let d = "";
    m.forEach((row, y) => {
        for (let x = 0; x < row.length; x++) {
            if (!row[x]) continue;
            let w = 1;
            while (row[x + w]) w++;
            d += `M${x + margin} ${y + margin}h${w}v1h-${w}z`;
            x += w - 1;
        }
    });
    return d;
}
