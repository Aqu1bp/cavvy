// Star Trails: the setup screen's night (gui/src/components/SetupSky.tsx) for a whole window. A long exposure over a
// mountain lake: the stars' trails turn about one point, a full turn in ten minutes. While the agent works, three
// brighter ones go round among them, in the colours the agents have there.
//
// The mountains and the lake are a picture (design/star-trails/land.ts draws it); the trails are drawn here.

import type { Layer, Theme } from "../format";
import { frames, moving, round, seeded, still, svg, vertical } from "./draw";
import { LAND_WEBP } from "./star-trails-land";
import { LAND, POLE, SHORE, skyAt, W } from "./star-trails-sky";

const TAU = Math.PI * 2;
/** The trails turn out to here; past it they're part of the sky, where a turn this slow isn't missed. */
const TURNS = 640;
const hex = (c: readonly number[]) => `#${c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;

/** An arc about `cx`, `cy` from `from` on by `by` radians. */
function arc(cx: number, cy: number, r: number, from: number, by: number): string {
    const p = (a: number) => `${round(cx + r * Math.cos(a))} ${round(cy + r * Math.sin(a))}`;
    return `M${p(from)}A${round(r)} ${round(r)} 0 ${by > Math.PI ? 1 : 0} 1 ${p(from + by)}`;
}

/** Trails from `r0` out to `r1`, each brightest at its head; the same brightness and colour share one path. */
function trails(seed: number, cx: number, cy: number, r0: number, r1: number): string {
    const rand = seeded(seed);
    const groups = new Map<string, string>();
    const add = (color: string, opacity: number, wide: number, d: string) => {
        const key = `stroke="${color}" stroke-opacity="${round(Math.max(0.04, opacity), 2)}" stroke-width="${wide}"`;
        groups.set(key, (groups.get(key) ?? "") + d);
    };
    for (let r = r0; r < r1; r += 2.6 + rand() * 3.8) {
        const n = 1 + Math.floor(rand() * 3);
        for (let k = 0; k < n; k++) {
            const from = rand() * TAU;
            const long = 0.55 + rand() * 0.6;
            const bright = Math.round((0.16 + 0.84 * rand() ** 3) * 8) / 8;
            const color = rand() > 0.8 ? "#ffdcb4" : "#b8d4ff";
            const wide = bright > 0.6 ? 1.3 : 0.9;
            // Fades towards its tail, in three steps.
            for (const [a, b, o] of [[0, 0.4, 0.42], [0.4, 0.75, 0.7], [0.75, 1, 1]] as const) add(color, bright * o * 0.8, wide, arc(cx, cy, r, from + long * a, long * (b - a)));
        }
    }
    return [...groups].map(([k, d]) => `<path ${k} d="${d}"/>`).join("");
}

/**
 * A bright trail going round while the agent works: its light fades out behind its head. Slow enough to step 20 times a
 * second, as the sky does: agents work for hours.
 */
function runner(r: number, color: string, head: number, long: number, seconds: number): Layer {
    const pad = 16;
    const size = 2 * (r + pad);
    const c = r + pad;
    const at = (a: number) => [round(c + r * Math.cos(a)), round(c + r * Math.sin(a))] as const;
    const [tx, ty] = at(head - long), [x, y] = at(head);
    // Under half a turn, so its light can run straight from its tail to its head.
    const light = `<linearGradient id="l" gradientUnits="userSpaceOnUse" x1="${tx}" y1="${ty}" x2="${x}" y2="${y}"><stop offset="0" stop-color="${color}" stop-opacity="0"/><stop offset=".55" stop-color="${color}" stop-opacity=".34"/><stop offset="1" stop-color="${color}"/></linearGradient>`;
    const d = arc(c, c, r, head - long, long);
    const body = `<g fill="none" stroke="url(#l)"><path stroke-width="9" stroke-opacity=".15" d="${d}"/><path stroke-width="2" d="${d}"/></g><circle cx="${x}" cy="${y}" r="8" fill="${color}" fill-opacity=".14"/><circle cx="${x}" cy="${y}" r="2.2" fill="${color}"/>`;
    return moving(svg(size, size, body, light), { x: POLE.x - c, y: POLE.y - c, width: size, height: size }, { duration: seconds, loop: "repeat", easing: "linear", delay: 0, keyframes: frames({ rotate: 0 }, { rotate: 360 }) }, { when: "working" });
}

export function starTrails(): Theme {
    const stops: [number, string][] = [];
    for (let i = 0; i <= 16; i++) stops.push([round((i / 16) * (SHORE / 1000), 4), hex(skyAt((i / 16) * SHORE))]);
    // The trails fade into the haze over the mountains, as stars do, and are fainter under the session list's text: the
    // sky's own colours laid over them. (A mask did the same for half as much drawing again.)
    const over = stops.map(([at, c]) => `<stop offset="${at}" stop-color="${c}" stop-opacity="${round(0.96 * Math.min(1, Math.max(0, (at * 1000) / SHORE - 0.45) / 0.45), 2)}"/>`).join("");
    const haze = `<linearGradient id="h" x1="0" y1="0" x2="0" y2="1">${over}</linearGradient>`;
    const list = [[0, 240, 0.6], [240, 30, 0.5], [270, 30, 0.4], [300, 30, 0.3], [330, 30, 0.2], [360, 30, 0.1]].map(([x, w, o]) => `<rect x="${x}" width="${w}" height="1000" fill="url(#s)" fill-opacity="${o}"/>`).join("");
    const sky = still(svg(W, 1000, `<rect width="${W}" height="1000" fill="url(#s)"/><g fill="none">${trails(5, POLE.x, POLE.y, TURNS + 4, 1080)}</g>${list}<rect width="${W}" height="1000" fill="url(#h)"/>`, vertical("s", stops) + haze));
    // Fainter than the sky's own: the conversation is read over these.
    const disc = moving(svg(TURNS * 2, TURNS * 2, `<g fill="none">${trails(11, TURNS, TURNS, 64, TURNS - 2)}</g>`), { x: POLE.x - TURNS, y: POLE.y - TURNS, width: TURNS * 2, height: TURNS * 2 }, { duration: 600, loop: "repeat", easing: "linear", delay: 0, keyframes: frames({ rotate: 0 }, { rotate: 360 }) }, { opacity: 0.74 });
    const land: Layer = {
        svg: svg(W, 1000 - LAND.top, `<image width="${W}" height="${1000 - LAND.top}" preserveAspectRatio="none" href="data:image/webp;base64,${LAND_WEBP}"/>`),
        x: 0, y: LAND.top, width: W, height: 1000 - LAND.top,
    };
    return {
        name: "Star Trails",
        dark: {
            colors: { background: "#0a0f1a", text: "#e9eff8", accent: "#7fa8ff" },
            layers: [sky, disc, runner(236, "#eb8766", 5.5, 2.1, 165), runner(330, "#5c9eff", 1.2, 1.7, 225), runner(424, "#eef2ff", 3.4, 1.4, 285), land],
        },
    };
}
