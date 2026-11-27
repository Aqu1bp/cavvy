// Cavvy's look on a phone: one quiet page (near black, or white) that the
// list and the conversation sit straight on, no cards; controls float over it
// as round buttons and pills, in reach of the thumb; choices open in sheets a
// step lighter than the page. The one filled control is ink, as on the
// desktop: the thing to do (New session, Send). The status colours and the
// accent are the desktop's (gui/src/styles/tokens.css).

import { Platform, useColorScheme } from "react-native";

export interface Palette {
    scheme: "light" | "dark";
    /** The page: one flat, warm tone everything sits on. */
    base: string;
    sheet: string;
    /** Quiet fills: chips, round icon buttons, the selected filter. */
    sheet2: string;
    /** A session, a group of choices: a white card with a hairline. */
    card: string;
    cardStroke: string;
    /** Code and diffs inside a card. */
    well: string;
    wellStroke: string;
    /** What the agent asks or said, set into a card. */
    inset: string;
    /** Your messages. */
    bubble: string;
    /** What floats over the page (the message box, round buttons, a toast): solid, with a soft shadow. */
    ctl: string;
    ctlSolid: string;
    ctlStroke: string;
    ink: string;
    inkFg: string;
    fg: string;
    fg2: string;
    fg3: string;
    fg4: string;
    line: string;
    lineStrong: string;
    press: string;
    accent: string;
    ok: string;
    okBg: string;
    working: string;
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
    syn: { keyword: string; string: string; fn: string; comment: string; type: string };
    shadow: string;
    shadowOpacity: number;
}

const dark: Palette = {
    scheme: "dark",
    base: "#0b0b0c",
    sheet: "#1b1b1d",
    sheet2: "rgba(255, 255, 255, 0.08)",
    card: "#1d1d1f",
    cardStroke: "rgba(255, 255, 255, 0.07)",
    well: "#19191b",
    wellStroke: "rgba(255, 255, 255, 0.07)",
    inset: "#242426",
    bubble: "#262628",
    ctl: "#252527",
    ctlSolid: "#252527",
    ctlStroke: "rgba(255, 255, 255, 0.1)",
    ink: "#f5f5f7",
    inkFg: "#0b0b0c",
    fg: "#f3f3f5",
    fg2: "#d3d5da",
    fg3: "#9a9ca2",
    fg4: "#5f6167",
    line: "rgba(255, 255, 255, 0.08)",
    lineStrong: "rgba(255, 255, 255, 0.16)",
    press: "rgba(255, 255, 255, 0.07)",
    accent: "#4a85ff",
    ok: "#6fd897",
    okBg: "rgba(111, 216, 151, 0.13)",
    working: "#8eaefc",
    warn: "#ffc15c",
    warnBg: "rgba(255, 179, 64, 0.15)",
    danger: "#ff8f87",
    dangerBg: "rgba(248, 81, 73, 0.15)",
    plan: "#b39dfc",
    auto: "#f0a24a",
    stop: "#ef4444",
    addFg: "#7fdb9b",
    addBg: "rgba(46, 160, 67, 0.15)",
    delFg: "#ff9f98",
    delBg: "rgba(248, 81, 73, 0.14)",
    syn: { keyword: "#ff8cbc", string: "#8fe0a6", fn: "#b9a3ff", comment: "#a6aab1", type: "#6cb6ff" },
    shadow: "#000000",
    shadowOpacity: 0.4,
};

const light: Palette = {
    scheme: "light",
    base: "#ffffff",
    sheet: "#f7f7f8",
    sheet2: "rgba(20, 22, 30, 0.06)",
    card: "#ffffff",
    cardStroke: "rgba(20, 22, 30, 0.08)",
    well: "#f6f6f7",
    wellStroke: "rgba(20, 22, 30, 0.07)",
    inset: "#f1f1f3",
    bubble: "#f0f0f2",
    ctl: "#f4f4f6",
    ctlSolid: "#f4f4f6",
    ctlStroke: "rgba(20, 22, 30, 0.07)",
    ink: "#1c1c1f",
    inkFg: "#ffffff",
    fg: "#17181b",
    fg2: "#3f4147",
    fg3: "#6b6e75",
    fg4: "#a3a6ad",
    line: "rgba(20, 22, 30, 0.08)",
    lineStrong: "rgba(20, 22, 30, 0.16)",
    press: "rgba(20, 22, 30, 0.05)",
    accent: "#2a6bff",
    ok: "#1f7a36",
    okBg: "#e8f3e4",
    working: "#1d4fc4",
    warn: "#8a5300",
    warnBg: "#fbeccd",
    danger: "#b4231c",
    dangerBg: "#fbe9e7",
    plan: "#6d3fe6",
    auto: "#7b3e00",
    stop: "#e5484d",
    addFg: "#11602f",
    addBg: "#e7f6ec",
    delFg: "#9c2622",
    delBg: "#fdeeee",
    syn: { keyword: "#c2185b", string: "#0b5a2b", fn: "#5b3fd0", comment: "#6a6e76", type: "#0b5fb0" },
    shadow: "#17181b",
    shadowOpacity: 0.08,
};

export function usePalette(): Palette {
    return useColorScheme() === "light" ? light : dark;
}

export const palettes = { light, dark };

/** Shape: soft and round. Cards 20, wells 12, controls and chips are pills, the floating message box 26. */
export const radius = { card: 20, well: 12, control: 22, row: 12, float: 26, chip: 999 } as const;

export const font = {
    ui: Platform.select({ ios: "System", default: "sans-serif" }),
    mono: Platform.select({ ios: "Menlo", default: "monospace" }),
};

/** Type sizes, phone-first: reading text and list titles at 17, what sits under them at 15. */
export const type = {
    title: { fontSize: 17, fontWeight: "600" as const, letterSpacing: -0.2 },
    heading: { fontSize: 16, fontWeight: "600" as const, letterSpacing: -0.1 },
    body: { fontSize: 17, lineHeight: 26, letterSpacing: -0.2 },
    row: { fontSize: 17, letterSpacing: -0.2 },
    sub: { fontSize: 15, lineHeight: 20, letterSpacing: -0.1 },
    small: { fontSize: 15, lineHeight: 20 },
    meta: { fontSize: 14, lineHeight: 18 },
    tiny: { fontSize: 12, lineHeight: 15 },
    code: { fontSize: 13, lineHeight: 19 },
};

export const hairline = Platform.select({ ios: 0.5, default: 0.75 }) ?? 0.5;
