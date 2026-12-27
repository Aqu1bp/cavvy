// Any escape sequence: CSI, OSC, DCS/SOS/PM/APC strings, and two/three-byte
// escapes (ESC c, ESC 7, ESC ( B, ...). A lone trailing ESC matches too.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]?/g;
// The only sequences the UI itself puts inside lines: SGR colors and OSC 8 links.
// eslint-disable-next-line no-control-regex
const SAFE_ESC_RE = /^(?:\x1b\[[0-9;:]*m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\))$/;

export function stripAnsi(s: string): string {
    return s.replace(ANSI_RE, "");
}

/**
 * Make text safe to write to the terminal: keep colors and hyperlinks, drop
 * every other escape sequence and control character (cursor movement, screen
 * clears, terminal resets, title/clipboard OSCs, stray \r), and expand tabs.
 * Model output, tool output and MCP text all pass through here on the way out.
 */
export function sanitizeLine(s: string): string {
    // eslint-disable-next-line no-control-regex
    if (!/[\x00-\x1f\x7f-\x9f]/.test(s)) return s;
    return (
        s
            // Kept links get the ST terminator so the BEL form (`ls --hyperlink`)
            // survives the control-character pass below.
            .replace(ANSI_RE, (m) => (SAFE_ESC_RE.test(m) ? m.replace(/\x07$/, "\x1b\\") : ""))
            .replace(/\t/g, "    ")
            // eslint-disable-next-line no-control-regex
            .replace(/[\x00-\x09\x0b-\x1a\x1c-\x1f\x7f-\x9f]/g, "")
    );
}

/** The escape runs of a styled line, for the terminal's width calculation. */
export function ansiEscapes(s: string) {
    return s.matchAll(ANSI_RE);
}
