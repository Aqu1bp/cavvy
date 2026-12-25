// What a change must not bring back, read from the source. Each list only shrinks: a new entry is a choice to pay for
// the cost, made in the open (AGENTS.md, Performance).
import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const files = (dir: string, pattern: string) => [...new Glob(pattern).scanSync({ cwd: join(repo, dir) })].map((f) => join(dir, f)).sort();
const read = (f: string) => readFileSync(join(repo, f), "utf8");
/** The files under `dirs` whose code matches, and how often. */
function uses(dirs: string[], pattern: string, code: RegExp) {
    const found: Record<string, number> = {};
    for (const dir of dirs) for (const f of files(dir, pattern)) {
        const n = read(f).match(code)?.length ?? 0;
        if (n) found[f] = n;
    }
    return found;
}

test("the GUI's only timers that run for good are the clock's and the ones listed", () => {
    // One a second wakes every memo reading the time: lib/clock.ts is that one, and everything else shares it.
    expect(uses(["gui/src"], "**/*.{ts,tsx}", /\bsetInterval\(/g)).toEqual({
        "gui/src/components/PublishStatus.tsx": 1,
        "gui/src/lib/clock.ts": 1,
    });
});

test("the conversation's rows aren't holes in the window's drag strip", () => {
    // Chromium finds each hole again after every layout, for the whole page, and tells the main process when one has moved.
    const css = read("gui/src/styles/base.css");
    const rule = /\.app\.electron :is\(button[^{]*\{[^}]*no-drag/.exec(css)?.[0] ?? "";
    expect(rule).toContain(":not(.transcript *)");
    // Which is safe because the title bar covers the strip: it ends no lower than the bar does.
    expect(css).toContain("height: min(2 * var(--top-line) - var(--win-pad, 8px), var(--win-pad, 8px) + var(--header-h));");
});

test("nothing new blocks the server or an agent on a child process", () => {
    // A spawnSync there stops every session, and the socket, until it returns.
    expect(uses(["src/server", "src/agent", "src/git", "src/github", "src/util"], "**/*.ts", /\bspawnSync\(/g)).toEqual({
        "src/agent/turn-snapshots.ts": 1,
        "src/git/publish.ts": 1,
        "src/git/worktrees.ts": 1,
        "src/util/git.ts": 2,
    });
});

/** Each animation that runs for good: where, its keyframes' name and the whole declaration. */
function endless() {
    const out: { at: string; name: string; decl: string }[] = [];
    for (const f of files("gui/src/styles", "*.css")) {
        for (const m of read(f).matchAll(/animation:\s*([\w-]+)\s[^;]*\binfinite\b[^;]*;/g)) out.push({ at: f, name: m[1]!, decl: m[0] });
    }
    return out;
}

/** The properties a @keyframes block changes, by its name. */
function keyframes() {
    const out = new Map<string, Set<string>>();
    for (const f of files("gui/src/styles", "*.css")) {
        const css = read(f);
        for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
            let depth = 1, i = m.index + m[0].length;
            while (depth && i < css.length) depth += css[i] === "{" ? 1 : css[i] === "}" ? -1 : 0, i++;
            const props = out.get(m[1]!) ?? new Set<string>();
            for (const p of css.slice(m.index + m[0].length, i).matchAll(/([a-z-]+)\s*:/g)) props.add(p[1]!);
            out.set(m[1]!, props);
        }
    }
    return out;
}

test("what animates for as long as something waits changes only when it must, and only what the compositor can draw", () => {
    // On a refresh with no change the compositor has nothing to draw: steps() keep most refreshes that way, for as long
    // as a session runs. Anything but these properties is painted again by the page on every change.
    const kinds = keyframes();
    const found = endless();
    expect(found.length).toBeGreaterThan(0);
    for (const a of found) {
        expect(`${a.at}: ${a.decl}`).toMatch(/steps\(\d+\)/);
        for (const p of kinds.get(a.name) ?? []) expect(`${a.name}: ${p}`).toMatch(/: (transform|opacity|filter)$/);
    }
});

test("what animates for good stops when nobody can see it (lib/loops.ts)", async () => {
    // Its rule's play state is the gate's: paused while the window is minimized or hidden, out of view, or for the
    // decorative, while Cavvy hasn't the focus. A shorthand after it would set it running again.
    for (const f of files("gui/src/styles", "*.css")) {
        const css = read(f);
        for (const m of css.matchAll(/animation:\s*[\w-]+\s[^;]*\binfinite\b[^;]*;/g)) {
            const rule = css.slice(css.lastIndexOf("{", m.index) + 1, css.indexOf("}", m.index));
            const after = rule.slice(rule.indexOf(m[0]) + m[0].length);
            expect(`${f}: ${m[0]} ${after.trim()}`).toMatch(/animation-play-state: var\(--(loops|decor)\)/);
            expect(`${f}: ${m[0]} then:${after}`).not.toMatch(/then:[^]*\banimation:/);
        }
    }
    // A theme's scene, made in lib/theme-motion.ts rather than written here: decoration, so its play state is --decor's,
    // and paused too with nobody at the window (test/gui-away.test.ts). Each frame a layer moves at costs the window a
    // draw, whatever the layer's size (measured: 20 a second to 60 took Meadow's idle window from 190 to 293 million
    // instructions a second, and 120 to 371; resting, 86, as with no theme), so no faster than 60, three to each step.
    const { STEP_MS } = await import("../gui/src/lib/stream-clock");
    const { SMOOTH_MS, layerAnimation } = await import("../gui/src/lib/theme-motion");
    expect(SMOOTH_MS).toBe(STEP_MS / 3);
    const made = layerAnimation({ duration: 4, keyframes: [{ x: 0 }, { x: 400 }] }, "t", 1, SMOOTH_MS).animation;
    expect(made).toMatch(/ infinite .* var\(--scene-play\)$/);
    for (const f of ["gui/src/styles/theme-backdrop.css", "gui/src/styles/theme-gallery.css"]) expect(read(f)).toMatch(/\{\s*--scene-play: var\(--decor\);/);
    expect(read("gui/src/styles/theme-backdrop.css")).toMatch(/\.theme-backdrop\[data-away\] \{\s*--scene-play: paused;/);
    expect(read("gui/src/components/ThemeBackdrop.tsx")).toContain('data-away={resting() ? "" : undefined}');
});

test("what animates for good changes on the stream clock's grid, or the window is drawn again for each one out of step", async () => {
    const { STEP_MS } = await import("../gui/src/lib/stream-clock");
    const css = files("gui/src/styles", "*.css").map(read).join("\n");
    for (const a of endless()) {
        const m = /\s([\d.]+)(m?s)\s[^;]*steps\((\d+)\)/.exec(a.decl);
        expect(`${a.at}: ${a.decl}`).toMatch(/steps\(\d+\)/);
        // steps() counts within each stretch between keyframes, not over the whole of it.
        const block = css.slice(css.indexOf(`@keyframes ${a.name}`));
        const body = block.slice(0, block.indexOf("\n}"));
        const stops = [...new Set([0, 100, ...[...body.matchAll(/([\d.]+)%/g)].map((x) => Number(x[1]))])].sort((x, y) => x - y);
        const ms = Number(m![1]) * (m![2] === "s" ? 1000 : 1);
        for (let i = 1; i < stops.length; i++) {
            const every = (ms * (stops[i]! - stops[i - 1]!)) / 100 / Number(m![3]);
            expect(`${a.at}: ${a.decl}: ${Math.round(every * 100) / 100 % STEP_MS}`).toEndWith(": 0");
        }
    }
});

test("a blur doesn't come back over the end of a reply", () => {
    // Most of what a streaming reply cost the GPU. The dock's pieces and the title bar have no blur at all now,
    // following the end or not: they're cards on the window's glass, and the conversation fades out before it
    // reaches them (stage.css).
    const css = read("gui/src/styles/base.css");
    const card = css.slice(css.indexOf("\n.card-surface {"), css.indexOf("}", css.indexOf("\n.card-surface {")));
    expect(card).toContain("background: var(--card)");
    expect(card).not.toContain("backdrop-filter");
    expect(read("gui/src/components/Composer.tsx")).toContain('class="composer-box card-surface"');
    expect(read("gui/src/components/InteractionDock.tsx")).toContain("class={`ask card-surface itab");
    for (const file of ["composer.css", "stage.css", "header.css", "transcript.css"]) {
        const sheet = read(`gui/src/styles/${file}`);
        for (const m of sheet.matchAll(/([^{}]+)\{([^}]*backdrop-filter[^}]*)\}/g)) {
            if (/backdrop-filter: none/.test(m[2]!)) continue;
            expect(`${file}: ${m[1]!.trim()}`).not.toMatch(/\.(composer-box|ask|uq-tray|cap|header)(?![\w-])/);
        }
    }
});

test("the server ships on the Bun that's tested, and not on 1.3", () => {
    // 1.3 collects garbage on nearly every wake of the event loop: over ten times a reply's work in the server.
    const shipped = read("desktop-electron/pack.ts").match(/SERVER_BUN = "(.+?)"/)?.[1] ?? "";
    expect(shipped).toBe(read(".github/workflows/ci.yml").match(/BUN_VERSION: (\S+)/)?.[1] ?? "none");
    expect(Bun.semver.order(shipped, "1.4.0")).toBe(1);
});

test("a window whose page dies gets it back", () => {
    // Without this the window stays empty until the app's restarted, while the server carries on behind it.
    const main = read("desktop-electron/src/main.ts");
    const handler = main.slice(main.indexOf('"render-process-gone"'), main.indexOf('win.on("closed"'));
    expect(handler).toContain("pageGone()");
    expect(main.slice(main.indexOf("async function pageGone"), main.indexOf("function showWindow"))).toContain("webContents.reload()");
});

test("budgets only come down, and what's loaded at startup is read from index.html", async () => {
    const { eagerAssets, raised } = await import("../scripts/perf-budgets");
    expect(raised({ a: 2, b: 2 }, { a: 1, b: 2, c: 9 })).toEqual([]);
    expect(raised({ a: 2, b: 2 }, { a: 3 })).toEqual(["a: 2 -> 3", "b: removed (was 2)"]);
    expect(eagerAssets(`<script type="module" crossorigin src="./assets/index-x.js"></script><link rel="modulepreload" href="./assets/v.js"><link rel="stylesheet" href="./assets/index-x.css"><link rel="icon" href="./favicon.png">`)).toEqual({ js: ["assets/index-x.js", "assets/v.js"], css: ["assets/index-x.css"] });
});
