// Settings → Appearance → Text size (12–18, default 16) scales the interface, not only the prose (#350).
// Sizes that sit with text are written calc(N * var(--sp)) (gui/src/styles/tokens.css): N px at 14,
// N × size / 14 px at another size. The window's frame (the traffic lights' line and the title bar on it,
// the rail's top row, the window's inset, resize handles, scrollbars) stays in px.
// These read the stylesheets. In WebKit (the app's WKWebView) every element's box was measured at 14 before
// and after the change, across the views, and none moved.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { parseRules } from "./helpers/contrast";
import { appearanceOf, PREF_DEFAULTS } from "../gui/src/state/prefs-core";
import { scaled, terminalFontSize } from "../gui/src/lib/text-size";

const dir = join(import.meta.dir, "../gui/src/styles");
const files = readdirSync(dir).filter((f) => f.endsWith(".css"));
const sheets = Object.fromEntries(files.map((f) => [f, parseRules(readFileSync(join(dir, f), "utf8"))]));
const decl = (file: string, selector: string, property: string) => sheets[file]!.findLast((r) => r.selectors.includes(selector) && r.decls.has(property))?.decls.get(property);

/** A declaration's value at a text size, for values made of px, 0 and calc(N * var(--sp)) only. */
function at(value: string | undefined, size: number): string {
    if (value === undefined) throw new Error("no such declaration");
    return value.replace(/calc\((-?[\d.]+) \* var\(--sp\)\)/g, (_m, n) => `${+scaled(Number(n), size).toFixed(3)}px`);
}

// Rows, controls and icons people read and click: their px at 14 (as before the change), and the same at 18.
const KEY: [file: string, selector: string, property: string, at14: string][] = [
    ["base.css", ".hb", "height", "28px"],
    ["kit.css", ".btn", "height", "32px"],
    ["kit.css", ".menu-item", "padding", "5px 9px"],
    ["kit.css", ".switch[aria-checked=\"true\"] .switch-knob", "transform", "translateX(14px)"],
    ["sidebar.css", ".nav-row", "height", "32px"],
    ["composer.css", ".send-btn", "width", "28px"],
    ["composer-trays.css", ".queue-row", "height", "30px"],
    ["remix-conversation.css", ".tool-row", "height", "30px"],
    ["remix-conversation.css", ".tools-head", "padding", "4px 7px"],
    ["remix-conversation.css", ".codeblock-body", "padding", "12px 14px"],
    ["overlays.css", ".pal-row", "min-height", "32px"],
    ["kit.css", ".toast", "padding", "8px 8px 8px 14px"],
    ["terminal.css", ".terminal-tab", "height", "26px"],
    ["tokens.css", ":root", "--radius-sm", "6px"],
];

test("--sp is a pixel at the text size: exactly 1px at 14", () => {
    expect(decl("tokens.css", ":root", "--sp")).toBe("calc(1px * var(--font-scale))");
    expect(decl("base.css", "html", "font-size")).toBe("calc(14px * var(--font-scale))");
    expect(appearanceOf({ ...PREF_DEFAULTS, fontSize: 14 }, false).style["--font-scale"]).toBe("1");
    expect(Number(appearanceOf({ ...PREF_DEFAULTS, fontSize: 18 }, false).style["--font-scale"])).toBeCloseTo(18 / 14, 12);
});

test("the default scales labels, icons and controls together", () => {
    const size = PREF_DEFAULTS.fontSize;
    expect(size).toBe(16);
    expect(Number(appearanceOf(PREF_DEFAULTS, false).style["--font-scale"])).toBeCloseTo(16 / 14, 12);
    expect(at(decl("base.css", "body", "font-size"), size)).toBe("14.857px");
    expect(at(decl("base.css", ".nav-row > svg", "width"), size)).toBe("18.286px");
    expect(at(decl("panel-picker.css", ".panel-choices button", "height"), size)).toBe("40px");
});

for (const [file, selector, property, at14] of KEY) {
    test(`${selector} ${property}: ${at14} at 14, scaled at 18 and 12`, () => {
        const value = decl(file, selector, property);
        expect(at(value, 14)).toBe(at14);
        const want = (size: number) => at14.replace(/(-?[\d.]+)px/g, (_m, n) => `${+scaled(Number(n), size).toFixed(3)}px`);
        expect(at(value, 18)).toBe(want(18));
        expect(at(value, 12)).toBe(want(12));
    });
}

test("an icon drawn at size={14} is 14px at 14 and 18px at 18, but not on the window's top line", () => {
    const icon = ':where(svg[width="14"])';
    for (const axis of ["width", "height"]) {
        expect([14, 18].map((size) => at(decl("base.css", icon, axis), size))).toEqual(["14px", "18px"]);
    }
    for (const axis of ["width", "height"]) expect(decl("base.css", ".panel-btn > .lucide", axis)).toBe("var(--frame-icon)");
    for (const frame of [".side-top", ".header", ".insp-lead"]) {
        expect(decl("base.css", frame === ".side-top" ? ".side-top svg" : frame + " .icon-btn svg", "--sp")).toBe("1px");
        for (const axis of ["width", "height"]) expect(decl("base.css", frame + " .icon-btn > .lucide", axis)).toBe("var(--frame-icon)");
    }
    expect(decl("tokens.css", ":root", "--frame-icon")).toBe("18px");
});

test("navigation, toolbars and tabs share one icon size, with the add buttons a step larger", () => {
    for (const axis of ["width", "height"]) {
        const standard = decl("base.css", ".nav-row > svg", axis);
        for (const selector of [".settings-tab > .lucide", ".icon-btn > .lucide", ".rail-tab > .lucide", ".panel-tab-icon > .lucide", ".panel-choices button > .lucide", ".select > .lucide:first-child"]) {
            expect(decl("base.css", selector, axis)).toBe(standard);
        }
        expect(decl("base.css", ".icon-btn-sm > .lucide", axis)).toBe("calc(14 * var(--sp))");
        for (const selector of [".rail-tab > .lucide-plus", ".bar-attach > .lucide-plus"]) {
            expect(decl("base.css", selector, axis)).toBe("calc(18 * var(--sp))");
        }
        expect(decl("panel.css", ".rail-tab", axis)).toBe(decl("panel.css", ".panel-tab", "height"));
    }
});

test("the column is as wide at 14 as before and as many characters wide at 18", () => {
    const column = appearanceOf({ ...PREF_DEFAULTS, chatWidth: "default" }, false).style["--column-w"];
    expect(column).toBe("calc(736 * var(--sp))");
    expect(at(column, 14)).toBe("736px");
    expect(at(column, 18)).toBe(`${+scaled(736, 18).toFixed(3)}px`);
    // The first paint sets it the same way (gui/public/theme-boot.js).
    expect(readFileSync(join(import.meta.dir, "../gui/public/theme-boot.js"), "utf8")).toContain('"calc(" + (COLUMNS[p.chatWidth] || COLUMNS["default"]) + " * var(--sp))"');
});

test("the terminal's text follows in whole pixels: 12px at 14", () => {
    expect([12, 14, 16, 18].map(terminalFontSize)).toEqual([10, 12, 14, 15]);
});

// The window's frame, deliberately fixed: the traffic lights are native and don't scale.
const FRAME: [file: string, selector: string, property: string, value: string][] = [
    ["tokens.css", ":root", "--top-line", "26px"],
    ["tokens.css", ":root", "--header-h", "52px"],
    ["tokens.css", ":root", "--r-window", "16px"],
    ["tokens.css", ":root", "--r-sheet", "12px"],
    ["tokens.css", ":root", "--gutter", "8px"],
    ["shell.css", ".app", "--win-pad", "0px"],
    ["header.css", ".header .icon-btn", "height", "28px"],
    ["sidebar.css", ".side-top .hb", "width", "28px"],
    ["sidebar.css", ".side-top .hb", "height", "28px"],
    ["sidebar.css", ".resize-handle", "width", "6px"],
    ["remix-conversation.css", ".findbar", "top", "calc(var(--header-h) + 10px)"],
    ["remix-conversation.css", ".findbar", "height", "36px"],
    // The scrollbar's width is a token: the title bar stops short of it (shell.css), and the fade leaves it out (stage.css).
    ["tokens.css", ":root", "--scrollbar-w", "10px"],
    ["base.css", "::-webkit-scrollbar", "width", "var(--scrollbar-w)"],
];

for (const [file, selector, property, value] of FRAME) {
    test(`the frame stays put: ${selector} ${property} is ${value} at any size`, () => {
        expect(decl(file, selector, property)).toBe(value);
    });
}

// What a guard needs: every px length of 2 or more in a size, spacing or radius is the frame's.
const SIZING = /^(width|height|min-width|min-height|max-width|max-height|padding(-[a-z-]+)?|margin(-[a-z-]+)?|gap|row-gap|column-gap|top|right|bottom|left|inset(-[a-z-]+)?|border(-[a-z]+)*-radius|line-height|font-size|font|flex|flex-basis|grid-template-columns|grid-template-rows|grid-auto-rows|contain-intrinsic-size)$/;
/** Selectors whose sizes are the window's frame, or depend on it, by file. */
const FRAME_RULES: Record<string, RegExp> = {
    "base.css": /^(html|::-webkit-scrollbar.*|\.inspector-head \.rail-tab > \.lucide-plus)$/,
    // The bar and the controls in it (the rail's, the tools, the changes and scripts buttons) are the frame's fixed size.
    "header.css": /^(\.main-head|\.header|\.header\.rail-off|\.header\.traffic\.rail-off|\[data-rail="overlay"\] \.header(\.traffic)?|\.bar-rail.*|\.header \.icon-btn|\.insp-lead \.icon-btn|(\.head-rail-btn )?\.rail-dot|\.head-tools( \.icon-btn)?|\.head-changes|\.scripts(-run|-more|-add)?)$/,
    // A floating or filling inspector is placed by lib/layout.ts's px (FLOAT_TOP, its gap, floatBottom).
    // Full screen with the sidebar hidden: the title bar's buttons and the rows after them clear the traffic lights.
    // The title bar over a session stops short of its scrollbar (its padding is the bar's, less the scrollbar's width).
    // The side panel's button is in the window's top corner, and the bars under it end before it.
    "shell.css": /^(\.panel-btn|\[data-panelbtn="bar"\] .*\.header|\[data-insp(mode="dock"|full="on")\] \.inspector-head|\[data-inspmode="(float|fill)"\] \.insp|(\.app\.electron )?\.insp-resizer|\[data-lead\] \.(insp-lead|inspector-head|rv-bar)|\.stage-pane > \.header)$/,
    // The side panel's tabs and buttons are on the title bar's line, at its tools' sizes.
    "panel.css": /^(\.inspector-head|\.panel-tabs(\[data-tight\] \.panel-tab(\.selected|:not\(\.selected\).*)|:not\(:empty\))?|\.panel-tab(\.selected)?( \[role="tab"\])?|\.tab-close|\.rail-tab)$/,
    "sidebar.css": /^(\.side-top( \.hb)?|\.resize-handle(\.left)?)$/,
    // Settings' bar with the sidebar hidden: its start clears the traffic lights, as the title bar's does.
    "settings.css": /^\.settings-sheet\.traffic(\.rail-off)? \.settings-top$/,
    // The Pull requests screen's bar, the same.
    "github.css": /^(\.gh\.traffic\.rail-off|\[data-rail="overlay"\] \.gh\.traffic) \.gh-bar$/,
    "terminal.css": /^(\.terminal-resizer(::after)?|\.app\.tauri\.os-macos(\.rail-off|\[data-rail="overlay"\]) \.terminal-panel\.max \.terminal-bar)$/,
    "remix-conversation.css": /^\.findbar$/,
    // A theme's stage: 1600 × 1000 units, the coordinates its layers are placed in, scaled whole to cover the window
    // or a tile (--tb-scale, the tile's own scale). No text sits on it.
    "theme-backdrop.css": /^\.tb-stage$/,
    "theme-gallery.css": /^\.tg-stage$/,
    // The bar between two sessions side by side: a hairline in a band to press, as the inspector's edge is.
    "stage.css": /^\.split-bar(::before|::after)?$/,
};

/** The px lengths in a value outside var() (a fallback there is another property's default). */
function fixedPx(value: string): number[] {
    let plain = "";
    for (let i = 0; i < value.length; ) {
        if (value.startsWith("var(", i)) {
            let depth = 0;
            for (; i < value.length; i++) {
                if (value[i] === "(") depth++;
                else if (value[i] === ")" && --depth === 0) break;
            }
            i++;
            plain += "0";
        } else plain += value[i++];
    }
    return [...plain.matchAll(/(?<![\w.#-])(-?\d+(?:\.\d+)?)px\b/g)].map((m) => Math.abs(Number(m[1]))).filter((n) => n > 1);
}

test("nothing that sits with text has a fixed px size (write calc(N * var(--sp)), or list it as the frame's here)", () => {
    const fixed: string[] = [];
    for (const [file, rules] of Object.entries(sheets)) {
        for (const r of rules) {
            for (const selector of r.selectors) {
                if (selector.startsWith("@") || /^(from|to|\d+%)$/.test(selector) || FRAME_RULES[file]?.test(selector)) continue;
                for (const [property, value] of r.decls) if (SIZING.test(property) && fixedPx(value).length) fixed.push(`${file}: ${selector} { ${property}: ${value} }`);
            }
        }
    }
    expect(fixed).toEqual([]);
});
