// Draws the mountains of the setup screen (gui/src/components/SetupSky.tsx): a height field, worn down by simulated
// rain, seen across a lake. Not a picture with its light painted in, but what the light needs: the sky's shader lights
// it for the hour it shows. One greyscale image, three equal strips from the top:
//   1. moonlight: how much of the low light from the left reaches each point (shape, shadow, snow or rock)
//   2. skylight:  how much of the sky's own light does (hollows are darker)
//   3. distance:  0 is sky (nothing there), then near to far
//
//   bun design/setup/terrain.ts && cwebp -q 80 -m 6 /tmp/setup-terrain.pgm -o gui/src/assets/setup-terrain.webp
//
// The same seed always draws the same mountains.

import { writeFileSync } from "fs";

const out = process.argv[2] ?? "/tmp/setup-terrain.pgm";
const SEED = Number(process.argv[3] ?? 11);
/** A quick look, at half the size and a quarter of the work: `--quick`. */
const QUICK = process.argv.includes("--quick");

let state = SEED >>> 0;
const rnd = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const clamp = (x: number, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
const smooth = (a: number, b: number, x: number) => {
    const t = clamp((x - a) / (b - a));
    return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// Gradient noise on a hashed lattice.
const perm = new Uint8Array(512);
{
    const p = Array.from({ length: 256 }, (_, i) => i);
    for (let i = 255; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [p[i], p[j]] = [p[j]!, p[i]!];
    }
    for (let i = 0; i < 512; i++) perm[i] = p[i & 255]!;
}
const GX = Float64Array.from({ length: 16 }, (_, i) => Math.cos((i / 16) * 2 * Math.PI));
const GY = Float64Array.from({ length: 16 }, (_, i) => Math.sin((i / 16) * 2 * Math.PI));
function noise(x: number, y: number): number {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10), v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
    const g = (ix: number, iy: number, dx: number, dy: number) => {
        const h = perm[perm[ix & 255]! + (iy & 255)]! & 15;
        return GX[h]! * dx + GY[h]! * dy;
    };
    const a = g(xi, yi, xf, yf), b = g(xi + 1, yi, xf - 1, yf), c = g(xi, yi + 1, xf, yf - 1), d = g(xi + 1, yi + 1, xf - 1, yf - 1);
    return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * 1.5;
}
const fbm = (x: number, y: number, o: number) => {
    let s = 0, a = 0.5;
    for (let i = 0; i < o; i++) (s += a * noise(x, y)), (a *= 0.5), (x = x * 2.03 + 17.1), (y = y * 2.03 - 9.7);
    return s;
};
/** Ridged: sharp crests, each octave weighted by the one before, so detail gathers on the ridges. */
const ridged = (x: number, y: number, o: number) => {
    let s = 0, a = 0.5, w = 1;
    for (let i = 0; i < o; i++) {
        let n = 1 - Math.abs(noise(x, y));
        n *= n * w;
        w = clamp(n * 1.9);
        s += n * a;
        a *= 0.5;
        x = x * 2.07 + 31.7;
        y = y * 2.07 + 11.3;
    }
    return s;
};

// The height field: x across, z away from the viewer. Kilometres.
const N = QUICK ? 700 : 1400;
const X = 13, Z = 13, Z0 = 1.4;
const cell = X / N;
const H = new Float32Array(N * N);
for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
        const x = (i / N - 0.5) * X, z = Z0 + (j / N) * Z;
        const wx = x + 0.55 * fbm(x * 0.5 + 3, z * 0.5, 4), wz = z + 0.55 * fbm(x * 0.5 - 8, z * 0.5 + 5, 4);
        // A shore, foothills, then the range: highest a little right of the middle, falling away to a gap at the left.
        const shore = smooth(1.5, 3.4, z + 0.5 * fbm(x * 0.8, 4.2, 3));
        const range = smooth(2.6, 6.8, z + 0.25 * x) * (1 - 0.35 * smooth(8.5, 13, z));
        const peak = Math.exp(-(((x - 0.55) / 2.1) ** 2) - ((z - 7.3) / 2.6) ** 2);
        const second = Math.exp(-(((x + 2.7) / 1.3) ** 2) - ((z - 8.6) / 2.2) ** 2);
        const r = ridged(wx * 0.42, wz * 0.42, 9);
        H[j * N + i] = Math.max(-0.02, shore * (0.05 + 0.22 * r) + range * r * (0.7 + 1.0 * peak + 0.62 * second) + 0.5 * peak + 0.22 * second + 0.02 * fbm(x * 6, z * 6, 4) - 0.06);
    }
}

/** Ground steeper than it can stand slides down: summits come to a point, and faces lean back from the vertical. */
function slides(times: number, stand: number) {
    const near: [number, number][] = [[1, 1], [-1, 1], [N, 1], [-N, 1], [N + 1, Math.SQRT2], [N - 1, Math.SQRT2], [-N + 1, Math.SQRT2], [-N - 1, Math.SQRT2]];
    for (let t = 0; t < times; t++) for (let j = 1; j < N - 1; j++) for (let i = 1; i < N - 1; i++) {
        const k = j * N + i;
        let worst = 0, to = 0;
        for (const [o, far] of near) {
            const over = H[k]! - H[k + o]! - stand * cell * far;
            if (over > worst) (worst = over), (to = o);
        }
        if (worst) (H[k]! -= worst * 0.45), (H[k + to]! += worst * 0.45);
    }
}
slides(QUICK ? 40 : 150, 1.15);

// Rain: each drop runs downhill, taking ground where it's fast and leaving it where it slows.
{
    const drops = QUICK ? 200_000 : 800_000, life = 64;
    const scale = 1 / cell;
    for (let k = 0; k < N * N; k++) H[k]! *= scale;
    const R = 2;
    const brush: [number, number, number][] = [];
    let sum = 0;
    for (let b = -R; b <= R; b++) for (let a = -R; a <= R; a++) {
        const w = Math.max(0, R + 0.5 - Math.hypot(a, b));
        if (w) brush.push([a, b, w]), (sum += w);
    }
    for (let d = 0; d < drops; d++) {
        let px = 3 + rnd() * (N - 7), py = 3 + rnd() * (N - 7), dx = 0, dy = 0, sp = 1, water = 1, sed = 0;
        for (let l = 0; l < life; l++) {
            const i = px | 0, j = py | 0, u = px - i, v = py - j, k = j * N + i;
            const a = H[k]!, b = H[k + 1]!, c = H[k + N]!, e = H[k + N + 1]!;
            const gx = (b - a) * (1 - v) + (e - c) * v, gy = (c - a) * (1 - u) + (e - b) * u;
            const h = a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + e * u * v;
            dx = dx * 0.06 - gx * 0.94;
            dy = dy * 0.06 - gy * 0.94;
            const len = Math.hypot(dx, dy);
            if (len < 1e-6) break;
            dx /= len;
            dy /= len;
            px += dx;
            py += dy;
            if (px < 3 || py < 3 || px >= N - 4 || py >= N - 4) break;
            const i2 = px | 0, j2 = py | 0, u2 = px - i2, v2 = py - j2, k2 = j2 * N + i2;
            const h2 = H[k2]! * (1 - u2) * (1 - v2) + H[k2 + 1]! * u2 * (1 - v2) + H[k2 + N]! * (1 - u2) * v2 + H[k2 + N + 1]! * u2 * v2;
            const dh = h2 - h;
            const cap = Math.max(-dh * sp * water * 4, 0.01);
            if (sed > cap || dh > 0) {
                const drop = dh > 0 ? Math.min(dh, sed) : (sed - cap) * 0.3;
                sed -= drop;
                H[k]! += drop * (1 - u) * (1 - v);
                H[k + 1]! += drop * u * (1 - v);
                H[k + N]! += drop * (1 - u) * v;
                H[k + N + 1]! += drop * u * v;
            } else {
                const take = Math.min((cap - sed) * 0.3, -dh);
                for (const [a, b, w] of brush) H[k + b * N + a]! -= (take * w) / sum;
                sed += take;
            }
            sp = Math.sqrt(Math.max(0, sp * sp - dh * 4));
            water *= 0.985;
        }
    }
    for (let k = 0; k < N * N; k++) H[k]! /= scale;
}

slides(QUICK ? 4 : 8, 1.45);

const at = (F: Float32Array, fx: number, fy: number) => {
    const x = clamp(fx, 0, N - 1.001), y = clamp(fy, 0, N - 1.001);
    const i = x | 0, j = y | 0, u = x - i, v = y - j, k = j * N + i;
    return (F[k]! * (1 - u) + F[k + 1]! * u) * (1 - v) + (F[k + N]! * (1 - u) + F[k + N + 1]! * u) * v;
};

// How each point takes the light.
const lit = new Float32Array(N * N), sky = new Float32Array(N * N);
{
    // Low, from the left and a little towards the viewer's side, so faces turn from bright to dark across a ridge.
    const lx = -0.72, lz = -0.42, ly = 0.5;
    const flat = Math.hypot(lx, lz);
    // Hollows: lower than their surroundings, at three sizes.
    const blur = (r: number) => {
        const t = new Float32Array(N * N), o = new Float32Array(N * N), n = 2 * r + 1;
        for (let j = 0; j < N; j++) {
            let s = 0;
            for (let i = -r; i <= r; i++) s += H[j * N + clamp(i, 0, N - 1)]!;
            for (let i = 0; i < N; i++) (t[j * N + i] = s / n), (s += H[j * N + Math.min(N - 1, i + r + 1)]! - H[j * N + Math.max(0, i - r)]!);
        }
        for (let i = 0; i < N; i++) {
            let s = 0;
            for (let j = -r; j <= r; j++) s += t[clamp(j, 0, N - 1) * N + i]!;
            for (let j = 0; j < N; j++) (o[j * N + i] = s / n), (s += t[Math.min(N - 1, j + r + 1) * N + i]! - t[Math.max(0, j - r) * N + i]!);
        }
        return o;
    };
    const b1 = blur(4), b2 = blur(14), b3 = blur(46);
    for (let j = 1; j < N - 1; j++) for (let i = 1; i < N - 1; i++) {
        const k = j * N + i, h = H[k]!;
        const nx = -(H[k + 1]! - H[k - 1]!) / (2 * cell), nz = -(H[k + N]! - H[k - N]!) / (2 * cell);
        const nl = Math.hypot(nx, 1, nz), steep = 1 / nl;
        const x = (i / N - 0.5) * X, z = Z0 + (j / N) * Z;
        // Snow lies on what isn't steep, above a ragged line; rock shows through on faces and ribs.
        const line = 0.62 + 0.16 * fbm(x * 1.3, z * 1.3, 4);
        const snow = smooth(line - 0.12, line + 0.22, h) * smooth(0.45, 0.63, steep + 0.1 * fbm(x * 14, z * 14, 3));
        const albedo = mix(0.17 + 0.07 * fbm(x * 9, z * 22, 4), 0.95, snow);
        let shade = 1;
        for (let s = 1.5, d = 0; d < 3.2; s *= 1.06) {
            d += (cell * s) / 2;
            const y = h + (d / flat) * ly * 0.86 + 0.004;
            if (y > 3) break;
            const over = at(H, i + (lx / flat) * (d / cell), j + (lz / flat) * (d / cell)) - y;
            if (over > 0) shade = Math.min(shade, 1 - smooth(0, 0.015 + 0.02 * d, over));
            if (shade < 0.01) break;
        }
        const ndl = Math.max(0, (nx * lx + ly + nz * lz) / nl / Math.hypot(lx, ly, lz));
        lit[k] = albedo * ndl * shade;
        const ao = clamp(1 + 6 * (h - b1[k]!) + 2.2 * (h - b2[k]!) + 0.7 * (h - b3[k]!), 0.25, 1.35);
        sky[k] = albedo * ao * (0.55 + 0.45 * steep);
    }
}

// Seen across the lake: each column of the picture is walked away from the viewer, what's higher in view covering
// what's behind it. Drawn three times as fine and averaged down.
const W = QUICK ? 1024 : 2048, HT = W * 0.34375, SS = QUICK ? 2 : 3;
const w = W * SS, h = HT * SS;
const L = new Float32Array(w * h), S = new Float32Array(w * h), D = new Float32Array(w * h);
const EYE = 0.05, SPAN = 1.12; // the picture's width at 1 km, in km
const px = SPAN / w; // one fine pixel at 1 km
const FAR = Z0 + Z;
/** 0 near, 1 far; what's there starts at 0.12, so its edge with the sky stays an edge. */
const depth = (z: number) => 0.12 + 0.88 * clamp((z - 1.4) / 11);
for (let c = 0; c < w; c++) {
    const sx = (c / w - 0.5) * SPAN;
    let top = 0;
    for (let z = Z0; z < FAR - 0.05; z += z * 0.0011) {
        const fx = ((sx * z) / X + 0.5) * N, fz = ((z - Z0) / Z) * N;
        const y = at(H, fx, fz);
        if (y <= 0) continue;
        const row = Math.min(h - 1, Math.floor((y - EYE) / z / px + EYE / 2.4 / px));
        if (row < top) continue;
        const a = at(lit, fx, fz), b = at(sky, fx, fz), d = depth(z);
        for (let r = top; r <= row; r++) {
            const k = (h - 1 - r) * w + c;
            L[k] = a;
            S[k] = b;
            D[k] = d;
        }
        top = row + 1;
    }
}

// Firs along the near shore and up the first slopes, far to near.
{
    const trees = Array.from({ length: 26000 }, () => ({ x: (rnd() - 0.5) * 1.3, z: 1.45 + rnd() ** 1.5 * 2.1, s: rnd() }))
        // In stands that thin out at their edges, and up the slope.
        .filter((t) => rnd() < smooth(-0.22, 0.2, fbm(t.x * 2.3 + 5.3, t.z * 1.1 + 2.7, 3) - 0.13 * (t.z - 1.5)))
        .sort((a, b) => b.z - a.z);
    for (const t of trees) {
        const wx = t.x * t.z, fx = (wx / X + 0.5) * N, fz = ((t.z - Z0) / Z) * N;
        const g = at(H, fx, fz);
        if (g < 0.004 || g > 0.42) continue;
        const base = (g - EYE) / t.z / px + EYE / 2.4 / px;
        const tall = (0.017 + 0.019 * t.s) / t.z / px, wide = tall * (0.17 + 0.05 * rnd());
        const cx = (t.x / SPAN + 0.5) * w, tiers = 7 + Math.floor(rnd() * 4), lean = (rnd() - 0.5) * 0.05;
        for (let r = -4; r < tall; r++) {
            const f = Math.max(0, r / tall), tier = (f * tiers) % 1;
            const half = wide * (1 - f) ** 0.86 * (0.66 + 0.5 * (1 - tier)) + 0.6;
            const row = Math.floor(base + r);
            if (row < 0 || row >= h) continue;
            for (let c = Math.ceil(cx + lean * r - half); c <= cx + lean * r + half; c++) {
                if (c < 0 || c >= w) continue;
                const side = (c - cx - lean * r) / half, k = (h - 1 - row) * w + c;
                L[k] = 0.1 * clamp(0.35 - side * 0.8) * (0.4 + 0.6 * (1 - tier));
                S[k] = 0.075 * (0.55 + 0.45 * f) * (1 - 0.4 * tier);
                D[k] = depth(t.z);
            }
        }
    }
}

const px8 = new Uint8Array(W * HT * 3);
const gamma = (x: number) => Math.round(255 * clamp(x) ** (1 / 1.8));
for (let y = 0; y < HT; y++) for (let x = 0; x < W; x++) {
    let l = 0, s = 0, d = 0, n = 0;
    for (let b = 0; b < SS; b++) for (let a = 0; a < SS; a++) {
        const k = (y * SS + b) * w + x * SS + a;
        if (D[k]! > 0) (l += L[k]!), (s += S[k]!), (d += D[k]!), n++;
    }
    const k = y * W + x;
    // Light is averaged over what's there; how much of the pixel that is, is in its distance (an edge fades to sky).
    px8[k] = n ? gamma(l / n / 0.95) : 0;
    px8[k + W * HT] = n ? gamma(s / n / 1.2) : 0;
    px8[k + 2 * W * HT] = Math.round((d / (SS * SS)) * 255);
}
// The light runs on past the mountains' edge into the sky (where it's never drawn), so the edge isn't mixed with black.
for (const strip of [0, W * HT]) for (let x = 0; x < W; x++) {
    let last = 0;
    for (let y = HT - 1; y >= 0; y--) {
        const k = y * W + x;
        // The edge's own pixels are the ground's too: taken from just inside it.
        if (px8[k + 2 * W * HT]! > 40) last = px8[strip + k]!;
        else px8[strip + k] = last;
    }
}
writeFileSync(out, Buffer.concat([Buffer.from(`P5\n${W} ${HT * 3}\n255\n`), px8]));
console.log(`${out}: ${W}x${HT * 3}`);
