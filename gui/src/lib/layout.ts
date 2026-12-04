// The window's responsive rules (design/glass, app.js `layout()` and `fitFloat()`), as pure
// functions of the window's size. The shell (App.tsx) feeds them and applies the result.
//
// The window is one pane of glass: the rail at the left, then the work beside it, edge to edge
// ("the sheet": the conversation, the inspector beside it, and the terminal under both).

/** The rail docks beside the sheet from this window width; narrower, it's a drawer over it. */
export const RAIL_DOCK_MIN = 900;
/** The sheet's inset from the window's edges: none (shell.css, --win-pad). */
export const WINDOW_PAD = 0;
/** A docked inspector leaves the conversation at least this wide; otherwise it floats over it. */
export const CONVERSATION_MIN = 480;
/** Two sessions side by side (state/split.ts): a docked inspector narrows to leave each this wide, where it can. */
export const SPLIT_PANE_MIN = 320;

/** Dragging the bar between two sessions leaves each at least this wide (where the column has room for two). */
export const SPLIT_DRAG_MIN = 340;

/**
 * The left session's share of the column in a split: the one given (dragged, or saved), kept so neither is narrower
 * than SPLIT_DRAG_MIN; halves in a column too narrow for that.
 */
export function splitShare(ratio: number, columnWidth: number): number {
    if (!(columnWidth > 2 * SPLIT_DRAG_MIN) || !Number.isFinite(ratio)) return 0.5;
    const least = SPLIT_DRAG_MIN / columnWidth;
    return Math.min(1 - least, Math.max(least, ratio));
}

/** What a docked inspector narrows to leave the conversation column: one conversation's least, or two side by side's. */
export const conversationLeast = (split?: boolean) => (split ? 2 * SPLIT_PANE_MIN : CONVERSATION_MIN);
/** A floating inspector's top, clear of the title bar, and its gap to what's under it. */
export const FLOAT_TOP = 54;
export const FLOAT_GAP = 8;
/** A floating inspector shorter than this above the dock takes the full height instead. */
export const FLOAT_MIN = 260;
/** The terminal's height: at least this, and the conversation keeps `TERMINAL_KEEP` above it. */
export const TERMINAL_MIN = 120;
export const TERMINAL_KEEP = 300;
/** The inspector's width (its resizer). As wide as the conversation allows (a browser wants room), up to `INSPECTOR_MAX`. */
export const INSPECTOR_MIN = 280;
export const INSPECTOR_MAX = 1400;
export const INSPECTOR_DEFAULT = 424;
/** A wider inspector narrows with the window down to this; from here, a window too narrow for it floats it as before. */
export const INSPECTOR_KEEP = 620;

export type RailMode = "dock" | "overlay";
/** Where the inspector goes: docked beside the conversation, floating over it, or (the diff reader) filling the sheet. */
export type InspectorMode = "dock" | "float" | "fill";
export interface Size { w: number; h: number }

export function railMode(windowWidth: number): RailMode {
    return windowWidth >= RAIL_DOCK_MIN ? "dock" : "overlay";
}

/**
 * The sheet's size. Beside a docked, showing rail: the window less the rail.
 * With no rail beside it (hidden, or a drawer over it), the sheet is the whole window.
 */
export function sheetSize(win: Size, railDocked: boolean, railWidth: number): Size {
    if (!railDocked) return { w: win.w, h: win.h };
    return {
        w: Math.max(0, win.w - WINDOW_PAD - railWidth),
        h: Math.max(0, win.h - 2 * WINDOW_PAD),
    };
}

/** The narrowest the diff reader docks at by itself: under this beside the conversation, it fills the sheet. */
export const REVIEW_DOCK_MIN = 480;

/**
 * The diff reader widens the inspector: to 55% of the sheet, up to 860px, and never narrower than the
 * inspector (`inspector`). Its own resize handle (`base`) widens it further, as far as it still docks.
 * In a sheet too narrow for that share beside the conversation it takes what the conversation can
 * spare, down to `REVIEW_DOCK_MIN`, and stays beside it: it covers the conversation only when there's
 * no room for both, or when it's made full screen (`windowLayout`'s `full`).
 */
export function reviewWidth(base: number, sheetWidth: number, inspector = INSPECTOR_DEFAULT): number {
    const least = Math.min(860, Math.max(inspector, Math.round(sheetWidth * 0.55)));
    const room = Math.floor(sheetWidth - CONVERSATION_MIN);
    if (least > room && room >= REVIEW_DOCK_MIN) return room;
    return Math.max(least, Math.min(base, room));
}

/** The inspector docks while the conversation keeps `CONVERSATION_MIN` beside it. */
export function inspectorMode(sheetWidth: number, inspectorWidth: number): "dock" | "float" {
    return sheetWidth - inspectorWidth >= CONVERSATION_MIN ? "dock" : "float";
}

/** Dragging the docked inspector's edge: within its bounds, and never so wide it stops docking. */
export function clampInspectorWidth(width: number, sheetWidth: number, conversation = CONVERSATION_MIN): number {
    // Down, never up: a width rounded past the conversation's least would float (and so close) the inspector.
    const most = Math.max(INSPECTOR_MIN, Math.floor(Math.min(INSPECTOR_MAX, sheetWidth - conversation)));
    return Math.max(INSPECTOR_MIN, Math.min(most, Math.round(width)));
}

/** The terminal's row: the preferred height within its bounds; maximized, the whole sheet. */
export function terminalHeight(preferred: number, sheetHeight: number, maximized: boolean): number {
    if (maximized) return sheetHeight;
    return Math.round(Math.max(TERMINAL_MIN, Math.min(preferred, sheetHeight - TERMINAL_KEEP)));
}

/** The tallest the terminal can be dragged to (and what a drag stores). */
export function clampTerminalHeight(height: number, sheetHeight: number): number {
    return Math.round(Math.max(TERMINAL_MIN, Math.min(height, Math.max(TERMINAL_MIN, sheetHeight - TERMINAL_KEEP))));
}

/**
 * A floating (or filling) inspector ends above the composer and any request card (`dock`: their height),
 * so it never hides them. When that leaves it shorter than `FLOAT_MIN`, it's "short": it takes
 * the full height instead.
 */
export function floatShort(sheetHeight: number, terminal: number, dock: number): boolean {
    return sheetHeight - terminal - FLOAT_TOP - dock - FLOAT_GAP < FLOAT_MIN;
}

/** Where a floating (or filling) inspector's bottom edge is, from the sheet's bottom. */
export function floatBottom(terminal: number, dock: number, short: boolean): number {
    return terminal + (short ? 0 : dock) + FLOAT_GAP;
}

/**
 * Shrinking the window past the point where the inspector fits closes it, like a Mac inspector;
 * opening it again on a narrow window floats it. The diff reader stays open (it fills the sheet).
 */
export function closesOnShrink(from: InspectorMode | undefined, to: InspectorMode, open: boolean, reviewing: boolean): boolean {
    return from === "dock" && to === "float" && open && !reviewing;
}

/**
 * An open, floating inspector that now fits beside the conversation (the sidebar was hidden, the window widened)
 * docks where it is: it's at the sheet's right edge already, and takes its column's place at once while the column
 * opens under it. Left to the column, it went to the sheet's edge and slid back in.
 */
export function docksInPlace(from: WindowLayout, to: WindowLayout): boolean {
    return from.inspector.open && to.inspector.open && from.inspector.mode === "float" && to.inspector.mode === "dock";
}

/**
 * What a closing inspector moves by (shell.css): its column closing (docked: the sheet's columns), or the inspector
 * itself sliding off (floating: its transform). What's in it stays until these are over (App.tsx).
 */
export const INSPECTOR_MOVES: readonly string[] = ["grid-template-columns", "transform"];

/**
 * A request arriving closes a short floating inspector, which would cover it. Once per request:
 * `request` is a key for the requests showing (none: undefined), `cleared` the one already dealt
 * with. The inspector opened while a request shows stays open for it, and so does one opened
 * again after it closed for it. Returns whether to close it now, and what's dealt with next time.
 */
export function requestCloses(cleared: string | undefined, wasOpen: boolean, o: { request?: string; mode: InspectorMode; short: boolean; open: boolean }): { close: boolean; cleared?: string } {
    if (o.open && !wasOpen) cleared = o.request;
    if (o.request && o.request !== cleared && o.mode !== "dock" && o.short && o.open) return { close: true, cleared: o.request };
    return { close: false, cleared };
}

/**
 * The conversation column's sizes that change how what's in it is laid out: widths and heights it's
 * at most. App.tsx marks the column with the ones it's within (`data-narrow`, `data-short`), which
 * the styles read where they'd use `@container main (max-width: …)` (shell.css says why they don't).
 */
export const COLUMN_NARROW = [700, 640, 600, 520, 440] as const;
/** A pane of a split (components/Panes.tsx): the column's steps, and more for the narrowest. */
export const PANE_NARROW = [...COLUMN_NARROW, 360, 240] as const;
/** What a run's models (RunSwitcher) take of a title bar: its steps (`data-bar`) come that much sooner beside them. */
export const BAR_RUN_ROOM = 260;
/**
 * What the first pane's title bar gives the rail where the rail isn't docked and shown (header.css): the room left of
 * the window's buttons on macOS, and the rail's two buttons with their hairline.
 */
export const BAR_RAIL_ROOM = { traffic: 160, plain: 80 } as const;
export const COLUMN_SHORT = [560, 360] as const;

/** The steps `size` is within, as an attribute's words: 650 against [700, 640, 600] is "700 640". */
export function columnSteps(size: number, steps: readonly number[]): string {
    return steps.filter((s) => size <= s).join(" ");
}

/** The whole layout for one window size and state; what the shell draws. */
export interface WindowLayout {
    railMode: RailMode;
    /** The rail is showing: docked and turned on, or the drawer is open. */
    railShown: boolean;
    sheet: Size;
    /**
     * The conversation column: the sheet less a docked inspector and the terminal's row. Its height is
     * the terminal's restored one while the terminal is maximized (the column waits behind it at that size).
     */
    column: Size;
    /**
     * `width` is its width docked or floating (the diff reader's while reviewing). A diff reader that can't
     * dock fills the sheet instead: floating at that width, it would leave a cut-off strip of conversation beside it.
     */
    /**
     * `full`: made full screen. It fills the sheet as "fill" does, but flat, as the docked panel is: under the title
     * bar, to the sheet's edges and the terminal (or the bottom), over the conversation and its composer.
     */
    inspector: { open: boolean; mode: InspectorMode; width: number; short: boolean; bottom: number; full: boolean };
    terminal: { shown: boolean; height: number; maximized: boolean; most: number };
}

export function windowLayout(o: {
    win: Size;
    /** The rail (sidebar) preference: on, docked. */
    rail: boolean;
    railOpen: boolean;
    railWidth: number;
    panel: boolean;
    review: boolean;
    /** The panel made full screen: it fills the sheet over the conversation, whatever its width. */
    full: boolean;
    reviewBase: number;
    inspectorWidth: number;
    terminalShown: boolean;
    terminalPreferred: number;
    terminalMax: boolean;
    dock: number;
    /** Two sessions side by side: the inspector and the diff reader narrow to leave each SPLIT_PANE_MIN where they can; they dock as for one. */
    split?: boolean;
}): WindowLayout {
    const least = conversationLeast(o.split);
    const mode = railMode(o.win.w);
    const docked = mode === "dock" && o.rail;
    const sheet = sheetSize(o.win, docked, o.railWidth);
    const saved = Math.max(INSPECTOR_MIN, Math.min(INSPECTOR_MAX, o.inspectorWidth));
    const inspector = saved > INSPECTOR_KEEP ? Math.max(INSPECTOR_KEEP, Math.min(saved, Math.floor(sheet.w - least))) : saved;
    const reader = o.review ? reviewWidth(o.reviewBase, sheet.w, inspector) : 0;
    const width = !o.review ? inspector : o.split ? Math.max(REVIEW_DOCK_MIN, Math.min(reader, Math.floor(sheet.w - least))) : reader;
    const term = o.terminalShown ? terminalHeight(o.terminalPreferred, sheet.h, o.terminalMax) : 0;
    const short = floatShort(sheet.h, term, o.dock);
    const open = o.panel || o.review;
    const fits = inspectorMode(sheet.w, width);
    const docks = (open && o.full) || (fits === "float" && o.review) ? "fill" : fits;
    return {
        railMode: mode,
        railShown: mode === "dock" ? o.rail : o.railOpen,
        sheet,
        column: {
            w: sheet.w - (open && docks === "dock" ? width : 0),
            h: sheet.h - (o.terminalShown ? terminalHeight(o.terminalPreferred, sheet.h, false) : 0),
        },
        inspector: { open, mode: docks, width, short, bottom: open && o.full ? term : floatBottom(term, o.dock, short), full: open && o.full },
        terminal: { shown: o.terminalShown, height: term, maximized: o.terminalShown && o.terminalMax, most: Math.max(TERMINAL_MIN, sheet.h - TERMINAL_KEEP) },
    };
}

/**
 * A diff reader filling the sheet covers the conversation (shell.css hides it). What needs the conversation,
 * Find and a jump to a message, closes the reader first; a docked one stays open beside it.
 */
export function coversConversation(l: WindowLayout): boolean {
    return l.inspector.open && l.inspector.mode === "fill";
}

/**
 * The foot of the conversation column (the composer, and the error cards over it) is out of sight: the
 * terminal maximized over it, or a short floating or filling inspector, which comes down over the dock.
 */
export function coversComposer(l: WindowLayout): boolean {
    return l.terminal.maximized || l.inspector.full || (l.inspector.open && l.inspector.mode !== "dock" && l.inspector.short);
}

/**
 * The sheet's tracks as shell.css slides them: the rail's column (docked and showing), a docked
 * inspector's, the terminal's row. A change in one opens or closes a panel; the window resizing
 * the column alone doesn't move them.
 */
export function tracks(l: WindowLayout): string {
    const rail = l.railMode === "dock" && l.railShown;
    const inspector = l.inspector.open && l.inspector.mode === "dock" ? l.inspector.width : 0;
    return `${rail}:${inspector}:${l.terminal.height}`;
}

/**
 * What's held while the tracks slide: the conversation and the terminal, which are costly to lay out,
 * keep one size for the whole move rather than one a frame (App.tsx, Transcript.tsx, TerminalPanel.tsx).
 * `column`: the conversation's box, as wide as the column ends up and as tall as its taller end; it's
 * placed where it ends up and drawn from where it was (`from`) to there (`to`) by a translate.
 * The terminal is as wide and tall as the larger end (clipped by the sheet, nothing shows round it).
 */
export interface Held { column: Size; from: Size; to: Size; sheetWidth: number; terminal: number }

/** What's held moving from `from` to `to`, from `held` if a move is under way. */
export function heldSizes(held: Held | undefined, from: WindowLayout, to: WindowLayout): Held {
    const was = held ?? { column: from.column, sheetWidth: from.sheet.w, terminal: from.terminal.height };
    return {
        column: { w: to.column.w, h: Math.max(was.column.h, to.column.h) },
        from: from.column,
        to: to.column,
        sheetWidth: Math.max(was.sheetWidth, to.sheet.w),
        terminal: Math.max(was.terminal, to.terminal.height),
    };
}
