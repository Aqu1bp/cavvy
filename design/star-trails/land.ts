// Draws the mountains and the lake of the Star Trails theme (src/themes/builtin/star-trails.ts): the setup screen's
// terrain (design/setup/terrain.ts), lit for its moonlit hour as the setup screen's shader lights it
// (gui/src/components/SetupSky.tsx), wide enough for a whole window. The sky is left clear: the theme's stars turn
// behind it. The lake mirrors the land and a blur of the trails.
//
//   bun design/setup/terrain.ts && bun design/star-trails/land.ts
//
// Writes src/themes/builtin/star-trails-land.ts. Needs cwebp (brew install webp).

import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { HOUR, LAND, POLE, SHORE, skyAt, W } from "../../src/themes/builtin/star-trails-sky";

const terrain = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "/tmp/setup-terrain.pgm";
const pgm = readFileSync(terrain);
const head = /^P5\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(pgm.subarray(0, 64).toString("latin1"))!;
const TW = Number(head[1]);
const STRIP = Number(head[2]) / 3;
const land = pgm.subarray(head[0].length);

type Rgb = [number, number, number];
const TAU = Math.PI * 2;
const clamp = (x: number, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
const smooth = (a: number, b: number, x: number) => {
    const t = clamp((x - a) / (b - a));
    return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const mix3 = (a: Rgb, b: Rgb, t: number): Rgb => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
const fract = (x: number) => x - Math.floor(x);
const hash2 = (x: number, y: number) => fract(Math.sin(x * 127.1 + y * 311.7) * 43758.5453);
function noise(x: number, y: number) {
    const ix = Math.floor(x), iy = Math.floor(y);
    let fx = x - ix, fy = y - iy;
    fx = fx * fx * (3 - 2 * fx);
    fy = fy * fy * (3 - 2 * fy);
    return mix(mix(hash2(ix, iy), hash2(ix + 1, iy), fx), mix(hash2(ix, iy + 1), hash2(ix + 1, iy + 1), fx), fy);
}
const fbm = (x: number, y: number) => noise(x, y) * 0.5 + noise(x * 2.1 + 3.7, y * 2.1 + 3.7) * 0.3 + noise(x * 4.3 + 9.1, y * 4.3 + 9.1) * 0.2;

/** One strip of the terrain at u, v (0–1), between its pixels. */
function strip(n: number, u: number, v: number) {
    const x = clamp(u * TW - 0.5, 0, TW - 1), y = clamp(v * STRIP - 0.5, 0, STRIP - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(TW - 1, x0 + 1), y1 = Math.min(STRIP - 1, y0 + 1);
    const at = (i: number, j: number) => land[(n * STRIP + j) * TW + i]! / 255;
    return mix(mix(at(x0, y0), at(x1, y0), x - x0), mix(at(x0, y1), at(x1, y1), x - x0), y - y0);
}

/** The land at a point of the stage, and how much of it is there. */
function ground(x: number, y: number): { c: Rgb; there: number } {
    // Past its left edge the land goes on as its own mirror image, wider and lower so it doesn't look it.
    const on = (x - LAND.x) / LAND.wide + 0.5;
    const u = on < 0 ? -on * 0.62 : on;
    const tall = LAND.tall * (on < 0 ? mix(1, 0.7, smooth(0, 0.13, -on)) : 1);
    const v = (y - (SHORE - tall)) / tall;
    if (v <= 0 || u >= 1) return { c: [0, 0, 0], there: 0 };
    const vv = clamp(v, 0.002, 0.998);
    const far = strip(2, u, vv);
    const there = smooth(0.03, 0.12, far);
    if (there <= 0) return { c: [0, 0, 0], there: 0 };
    const l = strip(0, u, vv) ** 1.8, s = strip(1, u, vv) ** 1.8;
    const cool = mix3([0.74, 0.9, 0.98], [1, 1, 1], smooth(0.12, 0.5, s));
    let c = HOUR.sun.map((q, i) => (q * l * 1.3 + HOUR.sky[i]! * s * 2.1) * cool[i]!) as Rgb;
    const air = mix3(HOUR.mid, HOUR.low, 0.42 + 0.3 * v);
    c = mix3(c, air, 1 - Math.exp(-clamp((far - 0.12) / 0.88) * 0.95));
    const mist = Math.exp(-(SHORE - y) / (LAND.tall * 0.075)) * (0.55 + 0.7 * fbm(x * 0.008, y * 0.03));
    return { c: mix3(c, air, clamp(mist * 0.62, 0, 0.8)), there };
}

/** The trails as the lake needs them: rings of light, broken here and there. */
function glints(x: number, y: number) {
    const r = Math.hypot(x - POLE.x, y - POLE.y), a = Math.atan2(y - POLE.y, x - POLE.x);
    const ring = Math.floor(r / 9);
    const lit = hash2(ring, 3) ** 3 * smooth(0.35, 0.6, noise(ring * 7.7, (a / TAU) * 9 + 20));
    return lit * (1 - smooth(0.25, 0.4, Math.abs(r / 9 - ring - 0.5))) * (1 - 0.92 * smooth(0.55, 0.98, y / SHORE));
}
function scene(x: number, y: number): Rgb {
    const g = ground(x, y);
    const s = glints(x, y);
    const sky = skyAt(y).map((q, i) => q + s * [0.75, 0.86, 1][i]!) as Rgb;
    return mix3(sky, g.c, g.there);
}
function water(x: number, y: number): Rgb {
    const d = y - SHORE, deep = d / (1000 - SHORE);
    // Ripples: closer together and flatter the farther off.
    const q = Math.log(d + 6);
    const w1 = noise((x - 800) * (0.5 / (d + 14)) + 40, q * 17), w2 = noise((x - 800) * (1.3 / (d + 14)) + 90, q * 41);
    const wob = (w1 - 0.5) * 1.4 + (w2 - 0.5) * 0.8;
    const reach = 1 + d * 0.042;
    let c: Rgb = [0, 0, 0];
    const n = 12;
    for (let k = 0; k < n; k++) {
        const o = (k - (n - 1) / 2 + hash2(x + k, y) - 0.5) * (0.35 + d * 0.062) * (8 / n);
        const m = scene(x + wob * reach * 1.1, SHORE - d * LAND.mirror - wob * reach * 2.1 + o);
        c = [c[0] + m[0] / n, c[1] + m[1] / n, c[2] + m[2] / n];
    }
    c = mix3([c[0] * 0.92, c[1] * 0.97, c[2]], mix3(HOUR.top, HOUR.mid, 0.5), 0.06 + 0.34 * deep);
    const shine = 0.05 * smooth(0.62, 0.9, w1) * (1 - deep);
    c = c.map((v, i) => v + HOUR.low[i]! * shine) as Rgb;
    return mix3(c, mix3(HOUR.mid, HOUR.low, 0.6), 0.32 * Math.exp(-d / 3.2));
}

const S = LAND.scale;
const w = Math.round(W * S), h = Math.round((1000 - LAND.top) * S);
const px = new Uint8Array(w * h * 4);
for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
        const x = (i + 0.5) / S, y = LAND.top + (j + 0.5) / S;
        const g = y <= SHORE ? ground(x, y) : { c: water(x, y), there: 1 };
        const o = (j * w + i) * 4;
        for (let k = 0; k < 3; k++) px[o + k] = Math.round(clamp(g.c[k]!) * 255);
        px[o + 3] = Math.round(g.there * 255);
    }
}
if (process.argv.includes("--preview")) {
    // With its sky, to look at.
    const all = new Uint8Array(w * Math.round(1000 * S) * 3);
    for (let j = 0; j < all.length / 3 / w; j++) {
        const sky = skyAt((j + 0.5) / S), at = (j - Math.round(LAND.top * S)) * w;
        for (let i = 0; i < w; i++) {
            const o = (at + i) * 4, a = at >= 0 ? px[o + 3]! / 255 : 0;
            for (let k = 0; k < 3; k++) all[(j * w + i) * 3 + k] = Math.round(sky[k]! * 255 * (1 - a) + (a ? px[o + k]! * a : 0));
        }
    }
    writeFileSync("/tmp/star-trails.ppm", Buffer.concat([Buffer.from(`P6\n${w} ${Math.round(1000 * S)}\n255\n`), all]));
}
writeFileSync("/tmp/star-trails-land.pam", Buffer.concat([Buffer.from(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`), px]));
const run = Bun.spawnSync(["cwebp", "-quiet", "-q", String(LAND.quality), "-alpha_q", "60", "-m", "6", "/tmp/star-trails-land.pam", "-o", "/tmp/star-trails-land.webp"]);
if (!run.success) throw new Error(run.stderr.toString());
const data = readFileSync("/tmp/star-trails-land.webp").toString("base64");
writeFileSync(
    join(import.meta.dir, "../../src/themes/builtin/star-trails-land.ts"),
    `// Drawn by design/star-trails/land.ts: the mountains and the lake, ${w} × ${h}, with the sky left clear.\n\nexport const LAND_WEBP =\n    "${data}";\n`,
);
console.log(`${w} × ${h}, ${data.length} characters`);
