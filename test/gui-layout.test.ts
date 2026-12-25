import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
    clampInspectorWidth, clampTerminalHeight, closesOnShrink, coversComposer, coversConversation, docksInPlace, floatBottom, floatShort, inspectorMode, railMode,
    requestCloses, sheetSize, terminalHeight, WINDOW_PAD, windowLayout,
} from "../gui/src/lib/layout";

const base = {
    win: { w: 1360, h: 880 }, rail: true, railOpen: false, railWidth: 260, panel: false, review: false, full: false,
    reviewBase: 720, inspectorWidth: 360, terminalShown: false, terminalPreferred: 260, terminalMax: false, dock: 140,
};

test("the rail docks from a 900px window and is a drawer below it", () => {
    expect(railMode(900)).toBe("dock");
    expect(railMode(899)).toBe("overlay");
    expect(windowLayout({ ...base, win: { w: 1024, h: 700 } }).railShown).toBe(true);
    // Docked, the preference decides; as a drawer, whether it's open (the preference doesn't).
    expect(windowLayout({ ...base, rail: false }).railShown).toBe(false);
    expect(windowLayout({ ...base, win: { w: 720, h: 480 } }).railShown).toBe(false);
    expect(windowLayout({ ...base, win: { w: 720, h: 480 }, rail: false, railOpen: true }).railShown).toBe(true);
    expect(windowLayout({ ...base, railOpen: true, rail: false }).railShown).toBe(false);
});

test("beside a docked rail the sheet is the window less the rail, edge to edge; with no rail beside it, the whole window", () => {
    expect(sheetSize({ w: 1360, h: 880 }, true, 260)).toEqual({ w: 1100, h: 880 });
    // The rail hidden, or a drawer over the sheet.
    expect(sheetSize({ w: 1360, h: 880 }, false, 260)).toEqual({ w: 1360, h: 880 });
    expect(windowLayout({ ...base, win: { w: 720, h: 480 } }).sheet).toEqual({ w: 720, h: 480 });
    expect(windowLayout({ ...base, rail: false }).sheet).toEqual({ w: 1360, h: 880 });
});

test("the model's inset is the one shell.css draws: none, the window being one pane", () => {
    const shell = readFileSync(join(import.meta.dir, "../gui/src/styles/shell.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(shell).toMatch(/\.app \{\s*--win-pad: 0px;/);
    expect(shell.match(/--win-pad:/g)).toHaveLength(1);
    expect(WINDOW_PAD).toBe(0);
});

test("the inspector docks while the conversation keeps 480px, else floats", () => {
    expect(inspectorMode(840, 360)).toBe("dock");
    expect(inspectorMode(839, 360)).toBe("float");
    // 1024 wide with the rail: 764px of sheet, so a 360px panel floats.
    expect(windowLayout({ ...base, win: { w: 1024, h: 700 }, panel: true }).inspector.mode).toBe("float");
    expect(windowLayout({ ...base, panel: true }).inspector).toMatchObject({ open: true, mode: "dock", width: 360 });
    // Hiding the rail can give it room to dock.
    expect(windowLayout({ ...base, win: { w: 1090, h: 700 }, panel: true }).inspector.mode).toBe("float");
    expect(windowLayout({ ...base, win: { w: 1090, h: 700 }, panel: true, rail: false }).inspector.mode).toBe("dock");
});

test("opening Changes preserves the panel width and position, including a custom width and a split", () => {
    for (const w of [720, 1024, 1360, 2000]) {
        for (const inspectorWidth of [360, 640, 900]) {
            for (const split of [false, true]) {
                const opts = { ...base, win: { w, h: 700 }, inspectorWidth, split };
                const panel = windowLayout({ ...opts, panel: true });
                expect(windowLayout({ ...opts, review: true })).toEqual(panel);
                expect(windowLayout({ ...opts, panel: true, review: true })).toEqual(panel);
            }
        }
    }
});

test("a side panel nobody has resized takes a share of the window, and leaves the conversation its room", () => {
    const width = (w: number, rail = true) => windowLayout({ ...base, win: { w, h: 900 }, rail, panel: true, inspectorWidth: undefined }).inspector;
    expect(width(1280)).toMatchObject({ mode: "dock", width: 480 });
    expect(width(1512)).toMatchObject({ mode: "dock", width: 567 });
    expect(width(1920).width).toBe(620);
    expect(width(2560).width).toBe(620);
    // Never narrower than it was before it followed the window.
    expect(width(1100).width).toBe(424);
    // Dragged: the width it was given, whatever the window.
    expect(windowLayout({ ...base, win: { w: 1920, h: 900 }, panel: true, inspectorWidth: 500 }).inspector.width).toBe(500);
});

test("full screen: the open panel or reader fills the sheet over the conversation, at any width", () => {
    expect(windowLayout({ ...base, panel: true, full: true }).inspector).toMatchObject({ open: true, mode: "fill" });
    expect(coversConversation(windowLayout({ ...base, panel: true, full: true }))).toBe(true);
    expect(windowLayout({ ...base, win: { w: 1024, h: 700 }, panel: true, full: true }).inspector.mode).toBe("fill");
    // Nothing open: nothing fills, and the conversation keeps the sheet.
    expect(coversConversation(windowLayout({ ...base, full: true }))).toBe(false);
    // Flat to the bottom (above a terminal), and over the composer.
    expect(windowLayout({ ...base, panel: true, full: true }).inspector).toMatchObject({ full: true, bottom: 0 });
    expect(coversComposer(windowLayout({ ...base, panel: true, full: true }))).toBe(true);
    expect(coversComposer(windowLayout({ ...base, panel: true }))).toBe(false);
});

test("a narrow Changes tab floats until explicitly expanded", () => {
    const mid = { ...base, win: { w: 1024, h: 700 }, review: true };
    const review = windowLayout(mid);
    expect(review.inspector).toMatchObject({ mode: "float", width: 360, short: false, bottom: 148 });
    expect(review.column.w).toBe(764);
    expect(coversConversation(review)).toBe(false);
    expect(coversConversation(windowLayout({ ...mid, full: true }))).toBe(true);
    expect(coversConversation(windowLayout({ ...base, review: true }))).toBe(false);
});

test("the composer is covered by a maximized terminal, or a short floating or filling inspector", () => {
    const small = { ...base, win: { w: 720, h: 480 }, terminalShown: true };
    expect(coversComposer(windowLayout({ ...small, review: true }))).toBe(true);
    expect(coversComposer(windowLayout({ ...small, panel: true }))).toBe(true);
    expect(coversComposer(windowLayout({ ...base, terminalShown: true, terminalMax: true }))).toBe(true);
    // Ending above the dock, docked beside it, or closed: it shows.
    const mid = { ...base, win: { w: 1024, h: 700 } };
    expect(coversComposer(windowLayout({ ...mid, review: true }))).toBe(false);
    expect(coversComposer(windowLayout({ ...mid, panel: true }))).toBe(false);
    expect(coversComposer(windowLayout({ ...base, review: true }))).toBe(false);
    expect(coversComposer(windowLayout(small))).toBe(false);
    expect(coversComposer(windowLayout({ ...base, terminalShown: true }))).toBe(false);
});

test("the inspector's resizer goes from 280px as wide as keeps it docked, so a browser can have room", () => {
    expect(clampInspectorWidth(100, 1200)).toBe(280);
    expect(clampInspectorWidth(900, 1200)).toBe(720);
    expect(clampInspectorWidth(1100, 1900)).toBe(1100);
    expect(clampInspectorWidth(600, 1000)).toBe(520);
    // A sheet too narrow to dock even at the minimum: the minimum.
    expect(clampInspectorWidth(500, 600)).toBe(280);
    // A wide one saved on a bigger window narrows with this one, down to 620px; then it's held there (and floats).
    expect(windowLayout({ ...base, win: { w: 1900, h: 880 }, inspectorWidth: 1100, panel: true }).inspector).toMatchObject({ width: 1100, mode: "dock" });
    expect(windowLayout({ ...base, win: { w: 1500, h: 880 }, inspectorWidth: 1100, panel: true }).inspector).toMatchObject({ width: 760, mode: "dock" });
    expect(windowLayout({ ...base, inspectorWidth: 2000, panel: true }).inspector.width).toBe(620);
    // Dragged as far as it goes on a sheet of fractional width, it still docks (rounded up, it floated and closed).
    expect(clampInspectorWidth(2000, 1091.5)).toBe(611);
    expect(inspectorMode(1091.5, clampInspectorWidth(2000, 1091.5))).toBe("dock");
    // Up to 620px nothing changes: a narrow window floats it.
    expect(windowLayout({ ...base, win: { w: 1000, h: 880 }, inspectorWidth: 500, panel: true }).inspector).toMatchObject({ width: 500, mode: "float" });
});

test("the terminal keeps the conversation 300px and is at least 120px; maximized it's the whole sheet", () => {
    expect(terminalHeight(260, 864, false)).toBe(260);
    expect(terminalHeight(800, 864, false)).toBe(564);
    expect(terminalHeight(50, 864, false)).toBe(120);
    expect(terminalHeight(260, 400, false)).toBe(120);
    expect(terminalHeight(260, 864, true)).toBe(864);
    expect(clampTerminalHeight(900, 864)).toBe(564);
    expect(clampTerminalHeight(40, 864)).toBe(120);
    expect(clampTerminalHeight(300, 300)).toBe(120);
    const shown = windowLayout({ ...base, terminalShown: true, terminalMax: true });
    expect(shown.terminal).toEqual({ shown: true, height: 880, maximized: true, most: 580 });
    // Hidden, it takes no row, maximized or not.
    expect(windowLayout({ ...base, terminalMax: true }).terminal).toMatchObject({ height: 0, maximized: false });
});

test("a floating inspector ends above the dock, or takes the full height when that leaves under 260px", () => {
    // 864 - 0 - 54 - 140 - 8 = 662: room.
    expect(floatShort(864, 0, 140)).toBe(false);
    expect(floatBottom(0, 140, false)).toBe(148);
    // 464 tall (720×480) with a request card: short, so it ends just above the terminal row.
    expect(floatShort(464, 0, 300)).toBe(true);
    expect(floatBottom(120, 300, true)).toBe(128);
    expect(floatShort(54 + 140 + 8 + 260, 0, 140)).toBe(false);
    expect(floatShort(54 + 140 + 8 + 259, 0, 140)).toBe(true);
    const l = windowLayout({ ...base, win: { w: 720, h: 480 }, panel: true, terminalShown: true, dock: 140 });
    // The terminal gets 180px there (the conversation keeps 300), so it ends 8px above it.
    expect(l.inspector).toMatchObject({ mode: "float", short: true, bottom: 188 });
});

test("shrinking past the docking point closes a docked inspector, unless the diff reader is open", () => {
    expect(closesOnShrink("dock", "float", true, false)).toBe(true);
    expect(closesOnShrink("dock", "float", true, true)).toBe(false);
    expect(closesOnShrink("dock", "float", false, false)).toBe(false);
    // Opening it on a narrow window floats it; the first layout closes nothing.
    expect(closesOnShrink("float", "float", true, false)).toBe(false);
    expect(closesOnShrink(undefined, "float", true, false)).toBe(false);
    expect(closesOnShrink("float", "dock", true, false)).toBe(false);
    // The diff reader fills the sheet instead, and the panel under it stays on.
    expect(closesOnShrink("dock", "fill", true, true)).toBe(false);
    expect(closesOnShrink("fill", "float", true, false)).toBe(false);
});

test("a request arriving closes a short floating inspector once, not one opened while it shows", () => {
    const short = { mode: "float" as const, short: true };
    // Open, then a request arrives: it closes, once.
    let s = requestCloses(undefined, true, { ...short, open: true });
    expect(s.close).toBe(false);
    s = requestCloses(s.cleared, true, { ...short, request: "a:1", open: true });
    expect(s).toEqual({ close: true, cleared: "a:1" });
    // Opened again while that request still shows: it stays open.
    s = requestCloses(s.cleared, false, { ...short, request: "a:1", open: true });
    expect(s.close).toBe(false);
    // A second request does close it.
    s = requestCloses(s.cleared, true, { ...short, request: "a:1,2", open: true });
    expect(s.close).toBe(true);
    // Opened while a request already showed: that one doesn't close it.
    expect(requestCloses(undefined, false, { ...short, request: "b:1", open: true }).close).toBe(false);
    // Only when floating (or filling) and short.
    expect(requestCloses(undefined, true, { mode: "dock", short: true, request: "c:1", open: true }).close).toBe(false);
    expect(requestCloses(undefined, true, { mode: "float", short: false, request: "c:1", open: true }).close).toBe(false);
    // A short diff reader filling the sheet covers the request too.
    expect(requestCloses(undefined, true, { mode: "fill", short: true, request: "c:1", open: true }).close).toBe(true);
    expect(requestCloses(undefined, true, { mode: "fill", short: false, request: "c:1", open: true }).close).toBe(false);
    expect(requestCloses(undefined, false, { ...short, request: "c:1", open: false }).close).toBe(false);
});

test("an open, floating inspector that now fits docks where it is; any other change leaves it to its column", () => {
    // 1090 wide: beside the rail the sheet leaves a 360px panel 470px of conversation (it floats); with the rail
    // hidden, 730px (it docks).
    const mid = { ...base, win: { w: 1090, h: 750 }, panel: true };
    const [floating, docked] = [windowLayout(mid), windowLayout({ ...mid, rail: false })];
    expect([floating.inspector.mode, docked.inspector.mode]).toEqual(["float", "dock"]);
    expect(docksInPlace(floating, docked)).toBe(true);
    // The window widening does the same.
    expect(docksInPlace(floating, windowLayout({ ...mid, win: { w: 1360, h: 750 } }))).toBe(true);
    // Opening docked, closing, or going the other way (which closes it): its column slides as before.
    expect(docksInPlace(windowLayout({ ...base }), windowLayout({ ...base, panel: true }))).toBe(false);
    expect(docksInPlace(windowLayout({ ...mid, panel: false }), windowLayout({ ...mid, panel: false, rail: false }))).toBe(false);
    expect(docksInPlace(docked, floating)).toBe(false);
    expect(docksInPlace(docked, docked)).toBe(false);
});
