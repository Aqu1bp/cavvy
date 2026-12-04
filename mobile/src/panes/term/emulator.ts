// The terminal's emulator: xterm's own, headless (the desktop's is xterm.js too), keeping the screen and its
// scrollback in plain JS. What it holds is drawn as rows of monospaced text (TerminalGrid): each row its runs of
// cells that look alike, with the cursor as a run of its own.

import type { IBufferCell, Terminal } from "@xterm/headless";

export type { Terminal };

let Ctor: (new (options: ConstructorParameters<typeof Terminal>[0]) => Terminal) | undefined;

/**
 * A new emulator. xterm reads navigator.userAgent and navigator.platform once, as it loads, and React Native has
 * neither: they're there (empty) while it loads, and gone after.
 */
export function newTerminal(cols: number, rows: number): Terminal {
    if (!Ctor) {
        const g = globalThis as unknown as { navigator?: Record<string, unknown> };
        const nav = (g.navigator ??= {});
        const added: string[] = [];
        for (const k of ["userAgent", "platform"]) {
            if (typeof nav[k] === "string") continue;
            try {
                Object.defineProperty(nav, k, { value: "", configurable: true, writable: true });
                added.push(k);
            } catch {
                // a navigator that won't take it: xterm then can't load, and says why
            }
        }
        try {
            Ctor = (require("@xterm/headless") as { Terminal: typeof Terminal }).Terminal;
        } finally {
            for (const k of added) delete nav[k];
        }
    }
    return new Ctor!({ cols, rows, scrollback: 1500, allowProposedApi: true, convertEol: false });
}

/** Whether the program has hidden the cursor (DECTCEM): kept in xterm's core, which its API doesn't show. */
export function cursorHidden(t: Terminal): boolean {
    return (t as unknown as { _core?: { coreService?: { isCursorHidden?: boolean } } })._core?.coreService?.isCursorHidden === true;
}

// ---------------------------------------------------------------------------
// Colours: xterm.js's own (the desktop's terminal keeps them), the 256-colour cube, and true colour.

const ANSI = ["#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf", "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec"];
const hex2 = (n: number) => n.toString(16).padStart(2, "0");
const CUBE = [0, 95, 135, 175, 215, 255];
const PALETTE: string[] = [...ANSI];
for (let i = 16; i < 256; i++) {
    if (i < 232) {
        const n = i - 16;
        PALETTE.push(`#${hex2(CUBE[Math.floor(n / 36)]!)}${hex2(CUBE[Math.floor(n / 6) % 6]!)}${hex2(CUBE[n % 6]!)}`);
    } else {
        const v = 8 + (i - 232) * 10;
        PALETTE.push(`#${hex2(v)}${hex2(v)}${hex2(v)}`);
    }
}

export interface TermTheme {
    fg: string;
    bg: string;
    /** The cursor, while the keyboard is up; a quieter one while it isn't. */
    cursor: string;
    cursorIdle: string;
}

const BOLD = 1;
const ITALIC = 2;
const DIM = 4;
const UNDERLINE = 8;
const INVERSE = 16;
const INVISIBLE = 32;
const STRIKE = 64;

/** A run's look, as a key: "fgMode:fg:bgMode:bg:flags" (modes: 0 default, 1 palette, 2 RGB). "c": the cursor. */
function keyOf(c: IBufferCell): string {
    const fgMode = c.isFgRGB() ? 2 : c.isFgPalette() ? 1 : 0;
    const bgMode = c.isBgRGB() ? 2 : c.isBgPalette() ? 1 : 0;
    const flags =
        (c.isBold() ? BOLD : 0) |
        (c.isItalic() ? ITALIC : 0) |
        (c.isDim() ? DIM : 0) |
        (c.isUnderline() ? UNDERLINE : 0) |
        (c.isInverse() ? INVERSE : 0) |
        (c.isInvisible() ? INVISIBLE : 0) |
        (c.isStrikethrough() ? STRIKE : 0);
    return `${fgMode}:${fgMode ? c.getFgColor() : 0}:${bgMode}:${bgMode ? c.getBgColor() : 0}:${flags}`;
}

const PLAIN = "0:0:0:0:0";
export const CURSOR = "c";

function colour(mode: number, value: number, bold: boolean): string | undefined {
    if (mode === 2) return `#${value.toString(16).padStart(6, "0")}`;
    if (mode === 1) return PALETTE[bold && value < 8 ? value + 8 : value];
    return undefined;
}

export interface SpanStyle {
    color: string;
    backgroundColor?: string;
    /** Bold and italic are files of their own in the terminal's face. */
    fontFamily?: string;
    textDecorationLine?: "underline" | "line-through" | "underline line-through";
}

/** A run's style from its key, for a theme (cached by the caller). */
export function styleOf(key: string, t: TermTheme, focused: boolean): SpanStyle {
    if (key === CURSOR) return { color: t.bg, backgroundColor: focused ? t.cursor : t.cursorIdle };
    const [fm, fv, bm, bv, fl] = key.split(":").map(Number) as [number, number, number, number, number];
    let fg = colour(fm, fv, (fl & BOLD) !== 0) ?? t.fg;
    let bg = colour(bm, bv, false);
    if (fl & INVERSE) [fg, bg] = [bg ?? t.bg, fg];
    if (fl & DIM && fg.length === 7) fg += "99";
    if (fl & INVISIBLE) fg = "transparent";
    const s: SpanStyle = { color: fg };
    if (bg) s.backgroundColor = bg;
    if (fl & BOLD) s.fontFamily = "GeistMono-SemiBold";
    else if (fl & ITALIC) s.fontFamily = "GeistMono-Italic";
    if (fl & UNDERLINE && fl & STRIKE) s.textDecorationLine = "underline line-through";
    else if (fl & UNDERLINE) s.textDecorationLine = "underline";
    else if (fl & STRIKE) s.textDecorationLine = "line-through";
    return s;
}

export interface Span {
    t: string;
    k: string;
}

/** One row on screen: its runs, and a signature that changes when anything in it does. */
export interface Row {
    sig: string;
    spans: Span[];
}

const EMPTY_ROW: Row = { sig: "", spans: [] };

/**
 * The rows on screen now: from the top of where the view is scrolled to, with the cursor where it is (when it shows
 * and the view is at the bottom, where the cursor is). Runs of spaces at a row's end in no colour are left out.
 */
export function visibleRows(t: Terminal, showCursor: boolean): Row[] {
    const b = t.buffer.active;
    const cell = b.getNullCell();
    const atBottom = b.viewportY === b.baseY;
    const cursorRow = showCursor && atBottom && !cursorHidden(t) ? b.cursorY : -1;
    const rows: Row[] = [];
    for (let y = 0; y < t.rows; y++) {
        const line = b.getLine(b.viewportY + y);
        if (!line) {
            rows.push(cursorRow === y ? cursorOnly(b.cursorX) : EMPTY_ROW);
            continue;
        }
        const spans: Span[] = [];
        let text = "";
        let key = "";
        let lastFg = NaN;
        let lastBg = NaN;
        const raw = cell as unknown as { fg?: number; bg?: number };
        const cursorX = y === cursorRow ? Math.min(b.cursorX, t.cols - 1) : -1;
        for (let x = 0; x < t.cols; x++) {
            line.getCell(x, cell);
            const width = cell.getWidth();
            if (width === 0) continue;
            const chars = cell.getChars() || " ";
            let k: string;
            if (x === cursorX) {
                k = CURSOR;
                lastFg = lastBg = NaN;
            } else if (typeof raw.fg === "number" && raw.fg === lastFg && raw.bg === lastBg) k = key;
            else {
                k = keyOf(cell);
                lastFg = raw.fg ?? NaN;
                lastBg = raw.bg ?? NaN;
            }
            if (k === key) text += chars;
            else {
                if (text) spans.push({ t: text, k: key });
                text = chars;
                key = k;
                if (k === CURSOR) lastFg = lastBg = NaN;
            }
        }
        if (text) spans.push({ t: text, k: key });
        // Trailing blanks in no colour draw nothing.
        while (spans.length) {
            const last = spans[spans.length - 1]!;
            if (last.k !== PLAIN) break;
            const trimmed = last.t.replace(/ +$/, "");
            if (trimmed) {
                last.t = trimmed;
                break;
            }
            spans.pop();
        }
        if (cursorRow === y && cursorX >= 0 && !spans.some((s) => s.k === CURSOR)) {
            // The cursor past the row's last cell drawn (a wide character before it): on its own at the end.
            spans.push({ t: " ", k: CURSOR });
        }
        let sig = "";
        for (const s of spans) sig += `${s.k}\u0001${s.t}\u0002`;
        rows.push({ sig, spans });
    }
    return rows;
}

function cursorOnly(x: number): Row {
    const spans = [
        { t: " ".repeat(x), k: PLAIN },
        { t: " ", k: CURSOR },
    ];
    return { sig: `cursor-only:${x}`, spans };
}

/** The keys a phone's keyboard lacks, as a terminal sends them: arrows follow application cursor mode (DECCKM). */
export function arrow(t: Terminal | undefined, dir: "up" | "down" | "left" | "right"): string {
    const c = { up: "A", down: "B", right: "C", left: "D" }[dir];
    return t?.modes.applicationCursorKeysMode ? `\x1bO${c}` : `\x1b[${c}`;
}

/** Control and a key, as a terminal sends it: Control+C is ETX. Undefined for a key Control does nothing with. */
export function control(ch: string): string | undefined {
    if (ch === " " || ch === "@" || ch === "2") return "\x00";
    const c = ch.toUpperCase().charCodeAt(0);
    if (c >= 64 && c <= 95) return String.fromCharCode(c - 64);
    if (ch === "?") return "\x7f";
    return undefined;
}

/** What a paste becomes: wrapped, when the program asked for bracketed paste, so it isn't run as typed. */
export function pasted(t: Terminal | undefined, text: string): string {
    const body = text.replace(/\r?\n/g, "\r");
    return t?.modes.bracketedPasteMode ? `\x1b[200~${body.replace(/\x1b\[20[01]~/g, "")}\x1b[201~` : body;
}

/** RPC-sized pieces of input, never splitting a surrogate pair (as gui/src/lib/terminal.ts terminalInputChunks). */
export function* inputChunks(data: string): Generator<string> {
    for (let start = 0; start < data.length;) {
        let end = Math.min(start + 16_384, data.length);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--;
        yield data.slice(start, end);
        start = end;
    }
}
