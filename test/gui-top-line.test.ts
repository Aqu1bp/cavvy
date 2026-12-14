// One centre line across the top of the window (--top-line, gui/src/styles/tokens.css): the macOS
// traffic lights, the rail's two buttons and the title bar sit on it, at either density.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRules } from "./helpers/contrast";

const root = join(import.meta.dir, "..");
const css = (file: string) => parseRules(readFileSync(join(root, "gui/src/styles", file), "utf8"));
const decl = (rules: ReturnType<typeof css>, selector: string, property: string) => rules.findLast((r) => r.selectors.includes(selector) && r.decls.has(property))?.decls.get(property);
const px = (v: string | undefined) => Number(/^(\d+(?:\.\d+)?)px$/.exec(v ?? "")?.[1] ?? NaN);

const tokens = css("tokens.css");
const line = px(decl(tokens, ":root", "--top-line"));
const winPad = px(decl(css("shell.css"), ".app", "--win-pad"));

test("the traffic lights are placed on the line", () => {
    const conf = JSON.parse(readFileSync(join(root, "desktop/src-tauri/tauri.conf.json"), "utf8"));
    const { y } = conf.app.windows[0].trafficLightPosition;
    // Measured in the app (WKWebView, macOS 27): the lights' centre is 2pt above trafficLightPosition.y.
    expect(y - 2).toBe(line);
});

test("the title bar's content is centred on the line at both densities", () => {
    const padding = decl(css("header.css"), ".header", "padding")!;
    // padding-top: max(0px, 2 * (L - win-pad) - header-h): with align-items: center the content's
    // centre is (h + padding-top) / 2 below the bar's top, which is win-pad below the window's.
    expect(padding).toBe("max(0px, 2 * (var(--top-line) - var(--win-pad, 8px)) - var(--header-h)) 10px 0 20px");
    for (const mode of ['[data-inspmode="dock"]', '[data-inspfull="on"]']) {
        expect(decl(css("shell.css"), mode + " .inspector-head", "padding-top")).toBe(padding.split(" 10px")[0]);
    }
    for (const selector of [":root", '[data-density="compact"]']) {
        const h = px(decl(tokens, selector, "--header-h"));
        const top = Math.max(0, 2 * (line - winPad) - h);
        expect({ selector, centre: winPad + (h + top) / 2 }).toEqual({ selector, centre: line });
    }
});

test("the rail's top row is centred on the line", () => {
    expect(decl(css("sidebar.css"), ".side-top", "height")).toBe("calc(2 * (var(--top-line) - var(--win-pad, 8px)))");
    expect(winPad + (2 * (line - winPad)) / 2).toBe(line);
});

test("full screen keeps the panel tabs and terminal below or clear of the traffic lights", () => {
    const shell = css("shell.css");
    expect(decl(shell, '[data-inspfull="on"] .inspector-head', "padding-top")).toContain("var(--top-line)");
    expect(decl(css("terminal.css"), ".terminal-panel", "grid-area")).toBe("2 / 1");
    const titleBar = decl(css("header.css"), ".header.traffic.rail-off", "padding-left");
    expect(decl(shell, "[data-lead] .insp-lead", "left")).toBe(titleBar);
    expect(decl(shell, "[data-lead] .inspector-head", "padding-left")).toBe("calc(92px - var(--win-pad, 8px) + 76px)");
    // The lights end 78px from the window's left (header.css). The work has no frame (shell.css): it starts
    // win-pad in, 0, and the buttons 92px less that in from it.
    expect(winPad).toBe(0);
    expect(titleBar).toBe("calc(92px - var(--win-pad, 8px))");
    expect(winPad + (92 - winPad)).toBeGreaterThan(78);
});
