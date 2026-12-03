// File diffs in the GUI's shape (hunks with line numbers), kept small enough
// to send over the socket.

import { redact } from "../util/redact";
import { diffLines, hunks } from "../util/diff";
import type { DiffHunk, FileDiff } from "./protocol";

/** Lines of hunks sent per file; the rest is summarized. */
const MAX_LINES = 1500;
/** Longest line sent; minified files would otherwise blow up a message. */
const MAX_LINE_CHARS = 2000;
/** Bigger inputs aren't diffed at all. */
export const MAX_DIFF_INPUT = 2 * 1024 * 1024;

/**
 * `ignoreWhitespace`: lines that differ only in whitespace are shown as unchanged; a file whose changes all do says so.
 * The counts are of every line that changed all the same, as `git diff --numstat` has them: what's hidden is lines to
 * read, not work done.
 */
export function fileDiff(path: string, before: string | null, after: string | null, opts: { context?: number; maxLines?: number; ignoreWhitespace?: boolean } = {}): FileDiff {
    const status: FileDiff["status"] = before === null ? "added" : after === null ? "deleted" : "modified";
    const a = before ?? "";
    const b = after ?? "";
    if (a.length + b.length > MAX_DIFF_INPUT) return { path, status, added: 0, removed: 0, hunks: [], note: "Too large to show" };
    const ops = diffLines(a, b, { ignoreWhitespace: opts.ignoreWhitespace });
    let added = 0;
    let removed = 0;
    const count = (all: readonly { type: string }[]) => {
        added = removed = 0;
        for (const o of all) {
            if (o.type === "add") added++;
            else if (o.type === "del") removed++;
        }
    };
    count(ops);
    if (opts.ignoreWhitespace && a !== b) {
        // Compared again only where a line shown as unchanged isn't the line it was.
        const was = a.split("\n");
        if (ops.some((o) => o.type === "equal" && was[o.oldNo! - 1] !== o.line)) count(diffLines(a, b));
    }
    const max = opts.maxLines ?? MAX_LINES;
    const out: DiffHunk[] = [];
    let lines = 0;
    let truncated = false;
    for (const h of hunks(ops, opts.context ?? 3)) {
        if (lines >= max) {
            truncated = true;
            break;
        }
        const room = max - lines;
        const hl = h.ops.slice(0, room).map((o) => ({
            t: o.type === "equal" ? ("ctx" as const) : o.type === "add" ? ("add" as const) : ("del" as const),
            text: o.line.length > MAX_LINE_CHARS ? `${o.line.slice(0, MAX_LINE_CHARS)}…` : o.line,
            a: o.oldNo,
            b: o.newNo,
        }));
        if (hl.length < h.ops.length) truncated = true;
        lines += hl.length;
        out.push({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: hl });
    }
    const spaceOnly = opts.ignoreWhitespace && !out.length && a !== b;
    return { path, status, added, removed, hunks: out, ...(truncated ? { truncated } : {}), ...(spaceOnly ? { note: "Only whitespace changed" } : {}) };
}

/** Text from bytes, or undefined when it looks binary. */
export function textOf(buf: Uint8Array | undefined | null): string | undefined {
    if (!buf) return undefined;
    const n = Math.min(buf.length, 8000);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return undefined;
    return Buffer.from(buf).toString("utf-8");
}

/** Redact full values before any display cut: partial values can't be matched later when history is saved. */
function redactInput(value: unknown): unknown {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(redactInput);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [redact(key), redactInput(v)]));
    return value;
}

/** Long string values cut, so a Write of a 5 MB file doesn't travel to the GUI with every update. */
export function trimInput(input: unknown, max = 4000): Record<string, unknown> | undefined {
    if (!input || typeof input !== "object") return undefined;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(redactInput(input) as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v.length > max ? `${v.slice(0, max)}\n… (${v.length - max} more characters)` : v;
        else if (Array.isArray(v) || (v && typeof v === "object")) {
            const s = JSON.stringify(v);
            out[k] = s.length > max * 2 ? `${s.slice(0, max)}… (truncated)` : v;
        } else out[k] = v;
    }
    return out;
}

export function truncateText(s: string, max: number): { text: string; truncated: boolean } {
    if (s.length <= max) return { text: s, truncated: false };
    const head = Math.floor(max * 0.6);
    const tailLen = max - head;
    return { text: `${s.slice(0, head)}\n\n… ${s.length - max} characters omitted …\n\n${s.slice(s.length - tailLen)}`, truncated: true };
}
