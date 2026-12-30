import { expect, test } from "bun:test";
import { parseRules } from "./helpers/contrast";

const read = (path: string) => Bun.file(new URL(`../gui/src/${path}`, import.meta.url)).text();

// The window is glass and the dock's pieces are cards on it: a fill and a hairline. The conversation fades out
// before it reaches them (stage.css), so there is never anything behind one to blur, following the end or not.

test("the dock's pieces are cards, not floating glass: none of them blurs what's behind it", async () => {
    for (const [file, piece] of [
        ["components/Composer.tsx", 'class="composer-box card-surface"'],
        ["components/InteractionDock.tsx", "class={`ask card-surface itab"],
        ["components/QueueTab.tsx", 'class="tray tray-queue"'],
        ["components/Home.tsx", 'class="home-card card-surface'],
    ] as const) expect(await read(file)).toContain(piece);
    const base = parseRules(await read("styles/base.css"));
    const card = base.filter((r) => r.selectors.includes(".card-surface"));
    expect(card.length).toBe(1);
    expect([...card[0]!.decls.keys()].some((k) => k.includes("backdrop-filter"))).toBe(false);
    // And nothing gives a card one elsewhere.
    for (const file of ["composer.css", "composer-trays.css", "home.css", "stage.css", "header.css"]) {
        const blurred = parseRules(await read(`styles/${file}`)).filter((r) => [...r.decls.keys()].some((k) => k.includes("backdrop-filter")) && r.selectors.some((s) => /\.(composer-box|ask|tray|hcard|cap|needs)\b/.test(s)));
        expect(blurred.map((r) => r.selectors.join(", "))).toEqual([]);
    }
});

test("the steps, open, lie over the conversation: only then do they float", async () => {
    // StepsTray.tsx: the dock keeps room for their one line only; the whole list opens in a menu over the conversation.
    const steps = await read("components/StepsTray.tsx");
    expect(steps).toContain('<div class="tray tray-steps">');
    expect(steps).toMatch(/<Popover open=\{open\(\)\}.*class="menu steps-list"/);
});

test("the conversation fades out under the title bar and before the dock, so nothing passes behind either", async () => {
    const css = await read("styles/stage.css");
    const stage = parseRules(css);
    const mask = stage.findLast((r) => r.selectors.includes(".stage .transcript") && r.decls.has("mask-image"))?.decls.get("mask-image") ?? "";
    expect(mask).toContain("var(--bar-h");
    expect(mask).toContain("var(--dock-h)");
    // The scrolled area stays paint-contained through the crossfade in either direction.
    const scroller = stage.find((r) => r.selectors.includes(".transcript-hold > .transcript"));
    expect(scroller?.decls.get("contain")).toBe("layout size paint");
    // Over a solid sheet only the edges need painting. The fades leave the scrollbar and pointer alone.
    expect(css).toContain("@media (forced-colors: none)");
    const solid = (part: string, prop: string) => stage.find((r) => r.selectors.includes(`:root:not([data-themed="scene"]) ${part}`) && r.decls.has(prop))?.decls.get(prop);
    expect(solid(".transcript-hold > .transcript", "mask-image")).toBe("none");
    expect(solid(".transcript-hold > .transcript", "will-change")).toBe("scroll-position");
    for (const edge of [".transcript-hold::after", ".transcript-fade"]) {
        expect(solid(edge, "pointer-events")).toBe("none");
        expect(solid(edge, "right")).toBe("var(--scrollbar-w)");
        expect(solid(edge, "background")).toContain("var(--sheet)");
    }
    // Both treatments end at the same height, including in the side chat with its zero-height bar.
    expect(stage.find((r) => r.selectors.includes(".stage") && r.decls.has("--bar-fade-h"))?.decls.get("--bar-fade-h")).toBe("calc(var(--bar-h, 52px) + 18px)");
    expect(mask).toContain("#000 var(--bar-fade-h)");
    expect(solid(".transcript-hold::after", "height")).toBe("var(--bar-fade-h)");
    expect(solid(".transcript-fade", "height")).toBe("var(--fade-h)");
    expect(solid(".transcript-fade", "--fade-h")).toContain("var(--dock-h)");
    // No ground or blur under the title bar for it to scroll behind.
    const header = await read("styles/header.css");
    expect(header).not.toContain(".header::before");
    expect(header).not.toContain("backdrop-filter");
});
