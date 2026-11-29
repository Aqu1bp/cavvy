// Orbit: a blue giant's limb rising out of the bottom right corner, a moon going slowly round it, and stars. The sun
// is up to the left and a little behind the scene, so the planet and the moon each show a lit edge and a night side.
// While the agent works, an aurora shimmers on the planet's edge and a meteor crosses now and then.

import type { Layer, Theme } from "../format";
import { BLACK, mix, parseHex, toHex, type Rgb } from "../color";
import { blurDef, frames, glow, moving, pick, round, seeded, still, svg, svgPart, vertical } from "./draw";

const W = 1600;
const H = 1000;
/** The planet's centre and radius: most of it is below the window. */
const PX = 1480;
const PY = 1330;
const PR = 640;
/** Where the sunlight comes from across the screen (up and to the left), as a unit step on the stage. */
const SUN = (128 * Math.PI) / 180;
const UX = Math.cos(SUN);
const UY = -Math.sin(SUN);
/** How far behind the scene the sun is: 0 beside it (half of each ball lit), 1 straight behind (none). */
const BEHIND = 0.2;
/** The planet's bands lean this many degrees from level. */
const TILT = 12;
/** The moon's box: the moon and a little room. */
const MOON = 38;

const stop = (at: number, color: string, alpha = 1) => `<stop offset="${round(at, 4)}" stop-color="${color}"${alpha < 1 ? ` stop-opacity="${round(alpha, 3)}"` : ""}/>`;

/** How brightly the sun lights a ball's face `along` of the way (0–1) from its middle to its sunward edge. */
const lit = (along: number) => Math.max(0, Math.sqrt(1 - BEHIND ** 2) * along - BEHIND * Math.sqrt(Math.max(0, 1 - along ** 2))) / Math.sqrt(1 - BEHIND ** 2);

/**
 * A ball's night side, as a gradient to fill its disc with over its surface: `night` where the sun doesn't reach,
 * thinning to nothing at the sunward edge the way the light falls off across a ball. `depth` is how much of `night`
 * the dark side takes; `dusk` over 1 brings the dark further round, as thick air does.
 */
function shade(id: string, cx: number, cy: number, r: number, night: string, depth: number, dusk = 1): string {
    // The edge of the dark is nearly a circle the ball's size, set back from the sun.
    const back = r * (1 - BEHIND);
    let stops = stop(0, night, depth) + stop(r / (r + back), night, depth);
    for (let i = 1; i <= 12; i++) {
        const q = r + (back * i) / 12;
        stops += stop(q / (r + back), night, depth * (1 - lit((q - back) / r) ** dusk));
    }
    return `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${round(cx - back * UX)}" cy="${round(cy - back * UY)}" r="${round(r + back)}">${stops}</radialGradient>`;
}

/** The planet's cloud tops before the light falls on them: bands along its lines of latitude and wisps of high cloud, pulled about by the wind. */
function clouds(rand: () => number, box: { x: number; y: number; w: number; h: number }): { body: string; defs: string } {
    // Drawn level, then leaned: a band is a line straight across a ball seen from over its equator.
    const turn = (-TILT * Math.PI) / 180;
    const level = ([x, y]: [number, number]): [number, number] => [PX + (x - PX) * Math.cos(turn) - (y - PY) * Math.sin(turn), PY + (x - PX) * Math.sin(turn) + (y - PY) * Math.cos(turn)];
    const corners = ([[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]] as [number, number][]).map(level);
    // Room round what shows for the wind to pull cloud in from.
    const pad = 36;
    const x0 = Math.min(...corners.map((c) => c[0])) - pad;
    const x1 = Math.max(...corners.map((c) => c[0])) + pad;
    const y0 = Math.max(PY - PR, Math.min(...corners.map((c) => c[1])) - pad);
    const y1 = Math.max(...corners.map((c) => c[1])) + pad;
    // From the pole down: a dusky cap, then dark belts and brighter zones, each a few degrees of latitude.
    const zones = ["#3d4fe0", "#4a60f0", "#3a44d4", "#5a50ea", "#3f5ae6"].map(parseHex);
    const belts = ["#262a9a", "#2c30aa", "#35269a", "#232f92", "#30228f"].map(parseHex);
    const wide: { from: number; color: Rgb }[] = [{ from: 90, color: parseHex("#2f34a8") }];
    for (let lat = 72, i = 0; lat > -30; i++) {
        wide.push({ from: lat, color: pick(rand, i % 2 ? belts : zones) });
        lat -= 4 + rand() * 7;
    }
    // Within them, lanes a degree or so wide, a little lighter or darker: what gives a giant its grain.
    const across = (lat: number) => (1 - Math.sin((lat * Math.PI) / 180)) / 2;
    let bands = "";
    for (let lat = 90; lat > -30; lat -= 0.5 + rand() * 1.5) {
        const i = wide.findIndex((b) => b.from < lat);
        const band = wide[(i < 0 ? wide.length : i) - 1]!;
        const next = wide[i < 0 ? wide.length - 1 : i]!;
        // A band's colour runs into the next over its last degree and a half.
        const base = mix(next.color, band.color, Math.max(0, 1 - (lat - next.from) / 1.5) * (i < 0 ? 0 : 0.5));
        const lane = rand();
        bands += stop(across(lat), toHex(lane < 0.5 ? mix(BLACK, base, (0.5 - lane) * 0.44) : mix(parseHex("#8d9bff"), base, (lane - 0.5) ** 2 * 1.2)));
    }
    // High cloud: thin bright streaks along the bands, a few together, soft at their ends.
    let wisps = "";
    for (let i = 0; i < 18; i++) {
        const cx = x0 + rand() * (x1 - x0);
        const cy = y0 + 30 + rand() * (y1 - y0 - 60);
        const n = 1 + Math.floor(rand() * 4);
        for (let j = 0; j < n; j++) {
            wisps += `<ellipse cx="${round(cx + (rand() - 0.5) * 140)}" cy="${round(cy + (rand() - 0.5) * 26)}" rx="${round(50 + rand() * 150)}" ry="${round(2 + rand() * 4, 2)}" fill="url(#wisp)" opacity="${round(0.15 + rand() * 0.3, 2)}"/>`;
        }
    }
    const defs =
        `<linearGradient id="bands" gradientUnits="userSpaceOnUse" x1="0" y1="${PY - PR}" x2="0" y2="${PY + PR}">${bands}</linearGradient>` +
        glow("wisp", "#c4ceff", 0.8, 0.3) +
        // The wind: the bands meander, and fine streaks run along them. Noise is the dear part of this scene, so there
        // are two passes of it, over only the part of the planet that shows: drawn at a 2x window's size without the
        // GPU, the layer took 59 ms (a third pass, curling the bands' edges, took 16 more and didn't show).
        `<filter id="wind" filterUnits="userSpaceOnUse" x="${round(x0)}" y="${round(y0)}" width="${round(x1 - x0)}" height="${round(y1 - y0)}" color-interpolation-filters="sRGB">` +
        `<feTurbulence type="fractalNoise" baseFrequency="0.0032 0.012" numOctaves="2" seed="4" result="gust"/>` +
        `<feDisplacementMap in="SourceGraphic" in2="gust" scale="46" xChannelSelector="R" yChannelSelector="G" result="blown"/>` +
        `<feTurbulence type="fractalNoise" baseFrequency="0.005 0.045" numOctaves="3" seed="11"/>` +
        `<feColorMatrix type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1" result="grain"/>` +
        `<feComposite in="blown" in2="grain" operator="arithmetic" k1="0.56" k2="0.72" k3="0" k4="0"/>` +
        `<feGaussianBlur stdDeviation="0.5"/>` +
        `</filter>`;
    const body = `<g transform="rotate(${TILT} ${PX} ${PY})"><g filter="url(#wind)"><rect x="${round(x0)}" y="${round(y0)}" width="${round(x1 - x0)}" height="${round(y1 - y0)}" fill="url(#bands)"/>${wisps}</g></g>`;
    return { body, defs };
}

/** The moon: grey rock with seas and craters, its sunward side lit and the rest faintly, by the planet. */
function moonArt(rand: () => number): string {
    const C = MOON / 2;
    const R = MOON / 2 - 2;
    let seas = "";
    let craters = "";
    // On the sunward side, where they show: `along` toward the sun, `side` across it.
    const place = (along: number, side: number) => ({ x: C + R * (along * UX - side * UY), y: C + R * (along * UY + side * UX), far: Math.hypot(along, side) });
    for (let i = 0; i < 5; i++) {
        const p = place(0.1 + rand() * 0.7, (rand() - 0.5) * 1.3);
        seas += `<ellipse cx="${round(p.x)}" cy="${round(p.y)}" rx="${round((0.2 + rand() * 0.25) * R)}" ry="${round((0.16 + rand() * 0.17) * R)}" fill="url(#sea)"/>`;
    }
    const dug: { x: number; y: number; r: number }[] = [];
    for (let i = 0; i < 16; i++) {
        const p = place(0.2 + rand() * 0.75, (rand() - 0.5) * 1.6);
        const r = (0.03 + rand() ** 2 * 0.09) * R;
        if (p.far > 0.93 || dug.some((d) => Math.hypot(d.x - p.x, d.y - p.y) < d.r + r + 0.03 * R)) continue;
        dug.push({ x: p.x, y: p.y, r });
        // Seen edge on toward the limb: narrower along the line out from the middle.
        const turn = round((Math.atan2(p.y - C, p.x - C) * 180) / Math.PI);
        const thin = round(r * Math.sqrt(1 - p.far ** 2), 2);
        const at = (dx: number) => `cx="${round(p.x + dx * UX, 2)}" cy="${round(p.y + dx * UY, 2)}" rx="${thin}" ry="${round(r, 2)}" transform="rotate(${turn} ${round(p.x + dx * UX, 2)} ${round(p.y + dx * UY, 2)})"`;
        // Its sunward wall in shadow, its far wall catching the light.
        craters += `<ellipse ${at(r * 0.16)} fill="#57525e" opacity="0.5"/><ellipse ${at(-r * 0.2)} fill="none" stroke="#fffaf0" stroke-width="${round(0.2 + r * 0.1, 2)}" opacity="0.34"/>`;
    }
    const defs =
        `<clipPath id="disc"><circle cx="${C}" cy="${C}" r="${R}"/></clipPath>` +
        `<radialGradient id="rock" gradientUnits="userSpaceOnUse" cx="${round(C + R * 0.5 * UX)}" cy="${round(C + R * 0.5 * UY)}" r="${R * 1.5}">${stop(0, "#efeae0")}${stop(0.6, "#cdc7c2")}${stop(1, "#a9a4ab")}</radialGradient>` +
        glow("sea", "#6b6672", 0.5, 0.55) +
        shade("night", C, C, R, "#080b1a", 0.93, 1.1) +
        // The planet's light on the dark side, from below and to the right.
        `<radialGradient id="shine" gradientUnits="userSpaceOnUse" cx="${C + R * 0.75}" cy="${C + R * 0.85}" r="${R * 1.5}">${stop(0, "#5f7dff", 0.2)}${stop(1, "#5f7dff", 0)}</radialGradient>` +
        `<filter id="dust" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="0.16" numOctaves="4" seed="7"/><feColorMatrix type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1" result="grain"/><feComposite in="SourceGraphic" in2="grain" operator="arithmetic" k1="0.75" k2="0.62" k3="0" k4="0"/></filter>`;
    const disc = `cx="${C}" cy="${C}" r="${R}"`;
    return svg(MOON, MOON, `<g clip-path="url(#disc)"><g filter="url(#dust)"><rect width="${MOON}" height="${MOON}" fill="url(#rock)"/>${seas}${craters}</g><circle ${disc} fill="url(#night)"/><circle ${disc} fill="url(#shine)"/></g>`, defs);
}

/** Where the aurora shows: the sky over the planet's edge, to the left of its pole. */
const GLOW = { x: 1030, y: 600, w: 570, h: 270 };

/**
 * One curtain of an aurora standing on the planet's edge: rays of light side by side, rose where they meet the air and
 * violet higher up, brighter and taller where the curtain folds. (Not green: under the cover the window lays over a
 * scene for text, a green that bright dims the whole planet, and itself; these hues are as dark as the planet's own.) Two of them, folded differently and brightening in
 * turn, shimmer.
 */
function curtain(rand: () => number): string {
    // Each ray takes its colour from how high it is: the same fall of light at a few heights. It starts just inside the
    // planet's edge, as a curtain on the near side would.
    const falls = [20, 27, 35, 44, 54, 65];
    const fall = (id: string, h: number, peak: number) =>
        `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${PX}" cy="${PY}" r="${PR + h}">${stop((PR - 5) / (PR + h), "#f268e0", 0)}${stop((PR + 1) / (PR + h), "#f268e0", peak)}${stop((PR + h * 0.22) / (PR + h), "#d55cf0", peak * 0.72)}${stop((PR + h * 0.55) / (PR + h), "#9a5cff", peak * 0.36)}${stop(1, "#6a5cff", 0)}</radialGradient>`;
    const defs = falls.map((h, i) => fall(`fall${i}`, h, 0.85)).join("") + fall("low", 16, 0.4) + blurDef("soft", 1.5);
    const rays = falls.map(() => "");
    let low = "";
    const [p1, p2, p3] = [rand() * 6, rand() * 6, rand() * 6];
    const at = (deg: number, r: number) => `${round(PX + r * Math.cos((deg * Math.PI) / 180))} ${round(PY - r * Math.sin((deg * Math.PI) / 180))}`;
    // From past the pole (off the right of the window) round to the left, strongest between.
    const step = 0.4;
    let held = 0;
    let streak = 1;
    for (let deg = 76; deg < 134; deg += step) {
        const along = (deg - 76) / 58;
        const reach = Math.sin(Math.PI * along) ** 0.8;
        const fold = Math.sin(along * 19 + p1) * 0.5 + Math.sin(along * 43 + p2) * 0.3 + Math.sin(along * 7 + p3) * 0.2;
        // A low glow under the rays, all the way along.
        low += `<path d="M${at(deg, PR - 5)} L${at(deg, PR + 16)}" opacity="${round(reach * (0.6 + 0.4 * fold), 2)}"/>`;
        // A streak is a few rays wide.
        if (--held < 0) {
            held = Math.floor(rand() * 4);
            streak = 0.55 + rand() * 0.45;
        }
        const bright = reach * Math.max(0, 0.3 + 0.7 * fold) * streak;
        if (bright < 0.04) continue;
        const tall = Math.max(0, Math.min(falls.length - 1, Math.round((fold + 0.35) * 4.6)));
        rays[tall] += `<path d="M${at(deg, PR - 5)} L${at(deg, PR + falls[tall]!)}" opacity="${round(bright, 2)}"/>`;
    }
    // Rays as wide as they are apart, then blurred a little: one soft sheet, streaked, with no seams.
    const wide = round((PR * step * Math.PI) / 180 + 0.3, 2);
    return svgPart(GLOW.x, GLOW.y, GLOW.w, GLOW.h, `<g stroke-width="${wide}" filter="url(#soft)"><g stroke="url(#low)">${low}</g>${rays.map((r, i) => `<g stroke="url(#fall${i})">${r}</g>`).join("")}</g>`, defs);
}

export function orbit(): Theme {
    const rand = seeded(9);
    const starsOf = (n: number, bright: number) => {
        let out = "";
        for (let i = 0; i < n; i++) {
            const x = rand() * W;
            const y = rand() * H;
            // None on the planet.
            if (Math.hypot(x - PX, y - PY) < PR + 10) continue;
            const r = 0.5 + rand() ** 3 * 1.6;
            out += `<circle cx="${round(x)}" cy="${round(y)}" r="${round(r, 2)}" fill="${rand() < 0.2 ? "#cfd8ff" : "#fff6ea"}" opacity="${round(bright * (0.25 + rand() * 0.75), 2)}"/>`;
        }
        return out;
    };
    const space = svg(
        W,
        H,
        `<rect width="${W}" height="${H}" fill="url(#space)"/><ellipse cx="260" cy="180" rx="520" ry="260" fill="url(#neb1)"/><ellipse cx="560" cy="80" rx="380" ry="180" fill="url(#neb2)"/>${starsOf(260, 0.8)}`,
        vertical("space", [[0, "#05060d"], [1, "#0a0c1a"]]) + glow("neb1", "#3b2a6e", 0.35, 0.3) + glow("neb2", "#1d3a6a", 0.3, 0.3),
    );
    // The sky's stars are where they have always been: the twinkling ones come 27 draws after the still ones.
    for (let i = 0; i < 27; i++) rand();
    const twinkle = (delay: number): Layer => moving(svg(W, H, starsOf(40, 1)), { x: 0, y: 0, width: W, height: H }, { duration: 6 + rand() * 5, delay, keyframes: frames({ opacity: 0.15 }, { opacity: 1 }) });
    const twinkles = [twinkle(-1), twinkle(-4)];

    // The air above the planet's sunward edge: a thin bright line of it against the sky, and a wider, fainter haze.
    // A disc the planet's size set toward the sun, behind the planet: what shows of it is widest where the sun is.
    const reach = 58;
    let haze = stop(0, "#8f9dff", 0) + stop((PR - reach - 1) / PR, "#8f9dff", 0);
    for (let i = 0; i <= 10; i++) {
        const out = i / 10;
        haze += stop((PR - reach + reach * out) / PR, out < 0.2 ? "#8f9dff" : "#5a5ef2", 0.5 * Math.exp(-out / 0.06) + 0.16 * (1 - out) ** 2);
    }
    const sky = { x: 840, y: 600, w: 760, h: 400 };
    const air = svgPart(
        sky.x,
        sky.y,
        sky.w,
        sky.h,
        `<circle cx="${round(PX + reach * UX)}" cy="${round(PY + reach * UY)}" r="${PR}" fill="url(#haze)"/>`,
        `<radialGradient id="haze" gradientUnits="userSpaceOnUse" cx="${round(PX + reach * UX)}" cy="${round(PY + reach * UY)}" r="${PR}">${haze}</radialGradient>`,
    );

    // The planet itself: its clouds, the night falling across them, and the sunlit air along its edge.
    const part = { x: 920, y: 680, w: 680, h: 320 };
    const tops = clouds(seeded(21), part);
    const disc = `cx="${PX}" cy="${PY}" r="${PR}"`;
    const planet = svgPart(
        part.x,
        part.y,
        part.w,
        part.h,
        `<g clip-path="url(#clip)">${tops.body}<circle ${disc} fill="url(#night)"/><circle ${disc} fill="url(#limb)" mask="url(#sunward)"/></g>`,
        tops.defs +
            `<clipPath id="clip"><circle ${disc}/></clipPath>` +
            shade("night", PX, PY, PR, "#03040b", 0.97, 2.2) +
            // Seen edge on, the air is at its thickest and brightest.
            `<radialGradient id="limb" gradientUnits="userSpaceOnUse" cx="${PX}" cy="${PY}" r="${PR}">${stop(0.8, "#5f6cff", 0)}${stop(0.93, "#5f6cff", 0.08)}${stop(0.972, "#6674ff", 0.2)}${stop(0.99, "#7482ff", 0.36)}${stop(0.997, "#a3b4ff", 0.55)}${stop(1, "#dbe6ff", 0.9)}</radialGradient>` +
            `<linearGradient id="toSun" gradientUnits="userSpaceOnUse" x1="${round(PX + 0.25 * PR * UX)}" y1="${round(PY + 0.25 * PR * UY)}" x2="${round(PX + PR * UX)}" y2="${round(PY + PR * UY)}">${stop(0, "#000000")}${stop(1, "#ffffff")}</linearGradient>` +
            `<mask id="sunward" maskUnits="userSpaceOnUse" x="${PX - PR}" y="${PY - PR}" width="${2 * PR}" height="${2 * PR}"><rect x="${PX - PR}" y="${PY - PR}" width="${2 * PR}" height="${2 * PR}" fill="url(#toSun)"/></mask>`,
    );

    // The moon: a small layer walked along its orbit over the top of the planet, which takes three minutes, then
    // round the far side (unseen) back to the start.
    const R = PR + 230;
    const start = { x: PX + R * Math.cos((165 * Math.PI) / 180), y: PY - R * Math.sin((165 * Math.PI) / 180) };
    const arc = Array.from({ length: 14 }, (_, i) => {
        const th = ((165 - (i * 95) / 13) * Math.PI) / 180;
        return { at: round((i / 13) * 0.94, 3), x: round(PX + R * Math.cos(th) - start.x), y: round(PY - R * Math.sin(th) - start.y), opacity: 1 };
    });
    const moon: Layer = moving(
        moonArt(seeded(5)),
        { x: round(start.x - MOON / 2), y: round(start.y - MOON / 2), width: MOON, height: MOON },
        { duration: 200, loop: "repeat", easing: "linear", keyframes: [...arc, { ...arc[arc.length - 1]!, at: 1, opacity: 0 }] },
    );
    // While working: an aurora stands on the planet's edge, its two curtains brightening in turn.
    const glowRand = seeded(33);
    const aurora = [
        { duration: 5.5, delay: 0 },
        { duration: 7.5, delay: -3 },
    ].map(({ duration, delay }): Layer => ({ ...moving(curtain(glowRand), { x: GLOW.x, y: GLOW.y, width: GLOW.w, height: GLOW.h }, { duration, delay, keyframes: frames({ opacity: 0.3 }, { opacity: 1 }) }), when: "working" }));
    // And a meteor streaks across the top every few seconds. A white-hot head, and a tail that widens and cools
    // behind it.
    const tail = (id: string, color: string, peak: number) => `<linearGradient id="${id}">${stop(0, color, 0)}${stop(0.55, color, peak * 0.3)}${stop(1, color, peak)}</linearGradient>`;
    const meteor: Layer = {
        ...moving(
            svg(
                260,
                40,
                `<path d="M0 20 L238 13.5 Q247 20 238 26.5 Z" fill="url(#wake)"/><path d="M50 20 L239 17.2 Q244 20 239 22.8 Z" fill="url(#trail)"/><path d="M120 20 L240 19.1 L240 20.9 Z" fill="url(#core)"/><circle cx="240" cy="20" r="13" fill="url(#head)"/><circle cx="240.5" cy="20" r="2.3" fill="#ffffff"/>`,
                tail("wake", "#7f9dff", 0.2) + tail("trail", "#b8ccff", 0.5) + tail("core", "#ffffff", 0.95) + glow("head", "#cfdcff", 0.75, 0.25),
            ),
            { x: 200, y: 120, width: 260, height: 40 },
            { duration: 7, loop: "repeat", easing: "linear", keyframes: frames({ at: 0, x: 0, y: 0, rotate: 14, opacity: 0 }, { at: 0.05, x: 40, y: 10, rotate: 14, opacity: 1 }, { at: 0.3, x: 900, y: 230, rotate: 14, opacity: 0 }, { at: 1, x: 900, y: 230, rotate: 14, opacity: 0 }) },
        ),
        when: "working",
    };
    return {
        name: "Orbit",
        dark: {
            colors: { background: "#080a15", text: "#eceaf7", accent: "#a394ff" },
            layers: [still(space), ...twinkles, { svg: air, x: sky.x, y: sky.y, width: sky.w, height: sky.h }, { svg: planet, x: part.x, y: part.y, width: part.w, height: part.h }, ...aurora, moon, meteor],
        },
    };
}
