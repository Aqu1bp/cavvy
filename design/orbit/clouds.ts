// Draws the cloud tops of the Orbit theme's planet (src/themes/builtin/orbit.ts), before the light falls on them. Their
// wind is SVG noise, which only a browser draws, and which is too dear to draw again at every size as the window is
// resized (in the app, dragging its edge ran at half the frames): so it's drawn once, here, into a picture.
//
//   bun design/orbit/clouds.ts      then open the address it prints in Chrome; it writes the file and stops
//
// Writes src/themes/builtin/orbit-clouds.ts. Needs cwebp (brew install webp).

import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { BLACK, mix, parseHex, toHex, type Rgb } from "../../src/themes/color";
import { glow, pick, round, seeded, svgPart } from "../../src/themes/builtin/draw";
import { PART, PR, PX, PY } from "../../src/themes/builtin/orbit";

/** The planet's bands lean this many degrees from level. */
const TILT = 12;
/** Pixels to a stage unit. */
const SCALE = 2;
const stop = (at: number, color: string) => `<stop offset="${round(at, 4)}" stop-color="${color}"/>`;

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
        // The wind: the bands meander, and fine streaks run along them.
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

const tops = clouds(seeded(21), PART);
const art = svgPart(PART.x, PART.y, PART.w, PART.h, tops.body, tops.defs);
const page = `<!doctype html><title>Orbit's clouds</title><canvas></canvas><script type="module">
const img = new Image();
img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(${JSON.stringify(art)});
await img.decode();
const c = document.querySelector("canvas");
c.width = ${PART.w * SCALE}; c.height = ${PART.h * SCALE};
c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
const png = await new Promise((r) => c.toBlob(r, "image/png"));
document.title = await (await fetch("/", { method: "POST", body: png })).text();
</script>`;
const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
        if (req.method !== "POST") return new Response(page, { headers: { "content-type": "text/html" } });
        writeFileSync("/tmp/orbit-clouds.png", new Uint8Array(await req.arrayBuffer()));
        const run = Bun.spawnSync(["cwebp", "-quiet", "-q", "84", "-m", "6", "/tmp/orbit-clouds.png", "-o", "/tmp/orbit-clouds.webp"]);
        if (!run.success) return new Response(run.stderr.toString(), { status: 500 });
        const data = readFileSync("/tmp/orbit-clouds.webp").toString("base64");
        writeFileSync(
            join(import.meta.dir, "../../src/themes/builtin/orbit-clouds.ts"),
            `// Drawn by design/orbit/clouds.ts: the planet's cloud tops, ${PART.w * SCALE} × ${PART.h * SCALE}.\n\nexport const CLOUDS_WEBP =\n    "${data}";\n`,
        );
        console.log(`${data.length} characters`);
        setTimeout(() => server.stop(true), 200);
        return new Response("Done");
    },
});
console.log(`Open http://127.0.0.1:${server.port}`);
