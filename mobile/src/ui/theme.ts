// Cavvy's look on a phone: one warm page (off-white, or near black) that the
// list and the conversation sit straight on; what belongs together is a card
// with a hairline; code sits in a well. Bars at the top and the bottom are
// solid, on the page's tone, with a hairline. The one filled control is ink, as
// on the desktop: the thing to do (New, Send, Allow once). Colour only says a
// state or marks what's selected. The palette, the type (Geist, Geist Mono) and
// the status colours are the desktop's (gui/src/styles/tokens.css).

import { useColorScheme, type TextStyle } from "react-native";

export interface Palette {
    scheme: "light" | "dark";
    /** The page: one flat, warm tone everything sits on. */
    base: string;
    /** A sheet, and what else is raised over the page (a menu, a banner). */
    sheet: string;
    /** A quiet fill that reads on the page and on a card alike: chips, tiles, quiet buttons. */
    sheet2: string;
    /** The quiet fills, solid: 1 at rest, 2 pressed, 3 a step stronger (a switch's track, a grabber). */
    fill1: string;
    fill2: string;
    fill3: string;
    /** A session's changes, a group of settings: a card with a hairline. */
    card: string;
    cardStroke: string;
    /** Code and diffs. */
    well: string;
    wellStroke: string;
    /** A quiet fill inside a card (an option, a tile). */
    inset: string;
    /** Your messages. */
    bubble: string;
    /** What floats over the page (the message box, a menu, a toast's twin): a card with a stronger edge. */
    ctl: string;
    ctlSolid: string;
    ctlStroke: string;
    ink: string;
    inkFg: string;
    fg: string;
    fg2: string;
    fg3: string;
    /** Glyphs and rules only, never text. */
    fg4: string;
    line: string;
    lineStrong: string;
    press: string;
    /** Links, what's selected, focus. */
    accent: string;
    accentSoft: string;
    accentText: string;
    /** The accent as it reads on ink (a toast's Undo). */
    onInkAccent: string;
    ok: string;
    okBg: string;
    working: string;
    workingBg: string;
    warn: string;
    warnBg: string;
    danger: string;
    dangerBg: string;
    plan: string;
    auto: string;
    stop: string;
    addFg: string;
    addBg: string;
    delFg: string;
    delBg: string;
    /** The dimming behind a dialog. */
    scrim: string;
    /** A segmented control's thumb. */
    segThumb: string;
    /** The Cavvy mark's stroke and dot. */
    markInk: string;
    markDot: string;
    syn: { keyword: string; string: string; fn: string; comment: string; type: string; number: string };
    shadow: string;
    shadowOpacity: number;
}

const light: Palette = {
    scheme: "light",
    base: "#fdfcfa",
    sheet: "#ffffff",
    sheet2: "rgba(29, 28, 26, 0.055)",
    fill1: "#f1eeea",
    fill2: "#e9e5df",
    fill3: "#ddd8d0",
    card: "#ffffff",
    cardStroke: "#e7e3dc",
    well: "#f7f5f1",
    wellStroke: "#e7e3dc",
    inset: "#f1eeea",
    bubble: "#efece6",
    ctl: "#ffffff",
    ctlSolid: "#ffffff",
    ctlStroke: "#d3cdc3",
    ink: "#1d1c1a",
    inkFg: "#fdfcfa",
    fg: "#1d1c1a",
    fg2: "#56524c",
    fg3: "#8a857c",
    fg4: "#b0aba2",
    line: "#e7e3dc",
    lineStrong: "#d3cdc3",
    press: "rgba(29, 28, 26, 0.07)",
    accent: "#2f55e8",
    accentSoft: "#e9eeff",
    accentText: "#2444c4",
    onInkAccent: "#a6b7ff",
    ok: "#1c8651",
    okBg: "rgba(28, 134, 81, 0.1)",
    working: "#2444c4",
    workingBg: "rgba(36, 68, 196, 0.08)",
    warn: "#a86200",
    warnBg: "rgba(217, 138, 11, 0.14)",
    danger: "#c7372a",
    dangerBg: "rgba(199, 55, 42, 0.09)",
    plan: "#7c4dff",
    auto: "#7b3e00",
    stop: "#c7372a",
    addFg: "#1c8651",
    addBg: "rgba(28, 134, 81, 0.1)",
    delFg: "#c7372a",
    delBg: "rgba(199, 55, 42, 0.09)",
    scrim: "rgba(29, 28, 26, 0.36)",
    segThumb: "#ffffff",
    markInk: "#17181b",
    markDot: "#2a6bff",
    syn: { keyword: "#2444c4", string: "#1c7049", fn: "#7b3e00", comment: "#8a857c", type: "#6a3fd6", number: "#a86200" },
    shadow: "#1d1c1a",
    shadowOpacity: 0.14,
};

const dark: Palette = {
    scheme: "dark",
    base: "#181716",
    sheet: "#211f1e",
    sheet2: "rgba(237, 235, 231, 0.06)",
    fill1: "#232120",
    fill2: "#2c2a28",
    fill3: "#393633",
    card: "#211f1e",
    cardStroke: "#2b2927",
    well: "#1e1d1b",
    wellStroke: "#2b2927",
    inset: "#2c2a28",
    bubble: "#2a2826",
    ctl: "#211f1e",
    ctlSolid: "#211f1e",
    ctlStroke: "#3d3a37",
    ink: "#edebe7",
    inkFg: "#181716",
    fg: "#edebe7",
    fg2: "#b5b0a8",
    fg3: "#86817a",
    fg4: "#5f5b55",
    line: "#2b2927",
    lineStrong: "#3d3a37",
    press: "rgba(237, 235, 231, 0.08)",
    accent: "#7b95ff",
    accentSoft: "#212945",
    accentText: "#a6b7ff",
    onInkAccent: "#2444c4",
    ok: "#52c48c",
    okBg: "rgba(82, 196, 140, 0.12)",
    working: "#a6b7ff",
    workingBg: "rgba(166, 183, 255, 0.1)",
    warn: "#f0b04a",
    warnBg: "rgba(240, 176, 74, 0.13)",
    danger: "#ff7b69",
    dangerBg: "rgba(255, 123, 105, 0.12)",
    plan: "#a78bfa",
    auto: "#f0a24a",
    stop: "#ff7b69",
    addFg: "#52c48c",
    addBg: "rgba(82, 196, 140, 0.12)",
    delFg: "#ff7b69",
    delBg: "rgba(255, 123, 105, 0.12)",
    scrim: "rgba(0, 0, 0, 0.56)",
    segThumb: "#4a4642",
    markInk: "#ffffff",
    markDot: "#5b8cff",
    syn: { keyword: "#a6b7ff", string: "#7fd3a6", fn: "#f0c58a", comment: "#86817a", type: "#c2b0ff", number: "#f0b04a" },
    shadow: "#000000",
    shadowOpacity: 0.55,
};

export function usePalette(): Palette {
    return useColorScheme() === "light" ? light : dark;
}

export const palettes = { light, dark };

/** Shape: controls 14, cards 16, wells 14, the message box and what docks over it 24, chips are pills. */
export const radius = { card: 16, well: 14, control: 14, row: 14, float: 24, sheet: 24, tile: 11, chip: 999 } as const;

/**
 * Geist and Geist Mono, one file per weight (assets/fonts, loaded in app/_layout.tsx). iOS takes a file by its
 * own name and doesn't pick a weight from it, so a text's weight chooses the file: `ui("600")`, `mono("500")`.
 */
export const FONTS = {
    "Geist-Regular": require("../../assets/fonts/Geist-Regular.ttf"),
    "Geist-Italic": require("../../assets/fonts/Geist-Italic.ttf"),
    "Geist-Medium": require("../../assets/fonts/Geist-Medium.ttf"),
    "Geist-SemiBold": require("../../assets/fonts/Geist-SemiBold.ttf"),
    "Geist-Bold": require("../../assets/fonts/Geist-Bold.ttf"),
    "GeistMono-Regular": require("../../assets/fonts/GeistMono-Regular.ttf"),
    "GeistMono-Italic": require("../../assets/fonts/GeistMono-Italic.ttf"),
    "GeistMono-Medium": require("../../assets/fonts/GeistMono-Medium.ttf"),
    "GeistMono-SemiBold": require("../../assets/fonts/GeistMono-SemiBold.ttf"),
} as const;

type Weight = TextStyle["fontWeight"];

const step = (w: Weight): 400 | 500 | 600 | 700 => {
    if (w === undefined || w === "normal") return 400;
    if (w === "bold") return 700;
    const n = Number(w);
    return n >= 700 ? 700 : n >= 600 ? 600 : n >= 500 ? 500 : 400;
};

const UI = { 400: "Geist-Regular", 500: "Geist-Medium", 600: "Geist-SemiBold", 700: "Geist-Bold" } as const;
const MONO = { 400: "GeistMono-Regular", 500: "GeistMono-Medium", 600: "GeistMono-SemiBold", 700: "GeistMono-SemiBold" } as const;

/** The Geist file for a weight (and italic, which only the regular has). */
export const uiFace = (w?: Weight, italic?: boolean): string => (italic ? "Geist-Italic" : UI[step(w)]);
export const monoFace = (w?: Weight, italic?: boolean): string => (italic ? "GeistMono-Italic" : MONO[step(w)]);

/** A text style's family and weight together: `{ ...ui("600") }`. */
export const ui = (w?: Weight) => ({ fontFamily: uiFace(w), fontWeight: String(step(w)) as Weight });
export const mono = (w?: Weight) => ({ fontFamily: monoFace(w), fontWeight: String(step(w)) as Weight });

export const font = { ui: UI[400], mono: MONO[400] };

/** Whether a family is one of the mono files (so a weight set beside it picks the right one). */
export const isMono = (family?: string) => !!family && family.startsWith("GeistMono");

/** Type sizes: reading text and row titles at 16, what sits under them at 13.5, section labels at 13. */
export const type = {
    /** A page's own name (Sessions). */
    h1: { fontSize: 28, lineHeight: 34, fontWeight: "600" as const, letterSpacing: -0.8 },
    /** A sheet's title. */
    h2: { fontSize: 20, lineHeight: 26, fontWeight: "600" as const, letterSpacing: -0.36 },
    /** A pushed screen's title, in its bar. */
    title: { fontSize: 17, lineHeight: 22, fontWeight: "600" as const, letterSpacing: -0.2 },
    heading: { fontSize: 16.5, lineHeight: 22, fontWeight: "600" as const, letterSpacing: -0.13 },
    body: { fontSize: 16, lineHeight: 25 },
    row: { fontSize: 16, lineHeight: 22, letterSpacing: -0.08 },
    small: { fontSize: 14.5, lineHeight: 20 },
    sub: { fontSize: 13.5, lineHeight: 18 },
    meta: { fontSize: 13, lineHeight: 17 },
    /** A group's label over it (Machines, Today). */
    label: { fontSize: 13, lineHeight: 17, fontWeight: "600" as const },
    tiny: { fontSize: 12, lineHeight: 15 },
    code: { fontSize: 13, lineHeight: 21 },
};

export const hairline = 1;
