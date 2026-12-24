// Secret redaction. Every API key Cavvy knows about is registered here,
// and all tool output / transcript text passes through `redact` before it is
// shown, stored, or sent to a model. Known-format keys that Cavvy does
// not own (e.g. a teammate's key in a .env file) are caught by pattern.

import { SECRET_PATTERNS as PATTERNS } from "./secret-patterns";
import { APP_NAME } from "../config/name";

const exact = new Map<string, { label: string; prefix?: Uint32Array }>();
let revision = 0;

/** Cached, shortened text must be rebuilt when the secrets used to redact it change. */
export function redactionVersion(): number {
    return revision;
}

export function registerSecret(value: string | undefined, label = "secret") {
    if (add(value, label)) revision++;
}

/**
 * A value made here just now (a random token), kept out of what's shown and saved from now on. Nothing redacted
 * before it was made can hold it, so what was redacted and kept stays good: unlike registerSecret, it doesn't make
 * every cache of redacted text (the search's included) read everything again. Forgotten with forgetFreshSecret.
 */
export function registerFreshSecret(value: string, label: string) {
    add(value, label);
}

function add(value: string | undefined, label: string): boolean {
    if (!value || value.length < MIN_SECRET) return false;
    if (exact.get(value)?.label === label) return false;
    exact.set(value, { label, prefix: overlaps(value) });
    return true;
}

/**
 * A proper prefix equal to a suffix means occurrences can overlap. Its failure table is kept then, so repetitive
 * inputs take linear time even for very long values.
 */
function overlaps(value: string): Uint32Array | undefined {
    const prefix = new Uint32Array(value.length);
    for (let i = 1, j = 0; i < value.length; i++) {
        while (j && value[i] !== value[j]) j = prefix[j - 1]!;
        if (value[i] === value[j]) j++;
        prefix[i] = j;
    }
    return prefix[value.length - 1] ? prefix : undefined;
}

export function unregisterSecret(value: string | undefined) {
    if (value && exact.delete(value)) revision++;
}

/**
 * Lets go of a value registerFreshSecret took (revoked, it's of no use to anyone). Text redacted while it was known
 * stays redacted where it's kept, which only hides more, so nothing kept is read again.
 */
export function forgetFreshSecret(value: string) {
    exact.delete(value);
}

export function knownSecrets(): string[] {
    return [...exact.keys()];
}

export function redactionMarkers(extraLabels: string[] = []): string[] {
    const labels = new Set(["secret", "gui-token", `${APP_NAME} MCP token`, ...extraLabels, ...PATTERNS.map(([, label]) => label), ...[...exact.values()].map(({ label }) => label)]);
    return [...labels].map((label) => `[REDACTED ${label}]`);
}

interface SecretSpan {
    start: number;
    end: number;
    length: number;
    label: string;
}

/**
 * Long texts redacted lately, by text, while the secrets are the same: the same tool output is redacted again each
 * time what holds it is written (a step's status changes; the session file, the UI log and the model each take it).
 * Bounded by length; the texts are kept alive by it, so it stays small.
 */
const CACHE_FROM = 1024;
const CACHE_CHARS = 2 * 1024 * 1024;
const cached = new Map<string, string>();
let cachedChars = 0;
let cachedRevision = -1;

export function redact(text: string): string {
    if (text.length < CACHE_FROM) return redactThrough(text, text.length);
    if (cachedRevision !== revision) {
        cached.clear();
        cachedChars = 0;
        cachedRevision = revision;
    }
    const had = cached.get(text);
    if (had !== undefined) {
        cached.delete(text);
        cached.set(text, had);
        return had;
    }
    const out = redactThrough(text, text.length);
    if (text.length + out.length > CACHE_CHARS / 4) return out;
    cached.set(text, out);
    cachedChars += text.length + (out === text ? 0 : out.length);
    for (const [k, v] of cached) {
        if (cachedChars <= CACHE_CHARS) break;
        cached.delete(k);
        cachedChars -= k.length + (v === k ? 0 : v.length);
    }
    return out;
}

/** Match the full text, but show only original positions before the limit.
 * Redaction can shrink text, so cutting its result could expose an incomplete
 * secret near the end of an already bounded input. Crossing matches stay whole.
 */
export function redactPrefix(text: string, sourceLimit: number): string {
    return redactThrough(text, Math.max(0, Math.min(text.length, Math.floor(sourceLimit))));
}

/** How much more than what's shown of a program's output is kept, so a key where it's cut is still whole when it's redacted. No key is longer. */
const CUT_ROOM = 8192;

/** The end of output as it comes, of which redactEnd() shows at most the last `max` characters later. */
export function keepEnd(text: string, max: number): string {
    return text.length > max + CUT_ROOM ? text.slice(-(max + CUT_ROOM)) : text;
}

/**
 * redactPrefix()'s other end: the last `max` characters, matched in all of the text, so a key the cut falls in is left
 * out whole. `also`: values (with their labels) to hide that redact() doesn't know.
 */
export function redactEnd(text: string, max: number, also: [value: string, label: string][] = []): string {
    return redactThrough(text, text.length, Math.max(0, text.length - max), also);
}

/**
 * Characters that restyle a terminal, hide text or draw it reversed: controls (C0, C1), line and paragraph
 * separators, bidi marks, embeddings, overrides and isolates, and invisible separators. Joiners, soft hyphens and
 * emoji tags stay: words and emoji are made of them.
 */
const UNSAFE_IN_A_LINE = /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/gu;

/**
 * Text written by a model, as one line someone decides on: what could restyle it, hide part of it or draw it reversed
 * becomes a space; redacted, then at most `max` characters (redacted as it is shown), cut with "…" never through a
 * secret (whose start would show) or an emoji.
 */
export function redactedLine(text: string, max: number): string {
    const t = text.replace(UNSAFE_IN_A_LINE, " ").replace(/\s+/g, " ").trim();
    const whole = redact(t);
    if (whole.length <= max) return whole;
    // The longest start of it that, redacted and with "…", fits (a redaction can be longer than what it replaces).
    const cut = (end: number) => `${redactPrefix(t, end).trimEnd()}…`;
    let lo = 0;
    let hi = Math.min(t.length, max - 1);
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (cut(mid).length <= max) lo = mid;
        else hi = mid - 1;
    }
    if (/[\ud800-\udbff]/.test(t[lo - 1] ?? "")) lo--;
    return cut(lo);
}

function* exactSpans(text: string, secret: string, label: string, prefix?: Uint32Array): Generator<SecretSpan> {
    function* starts() {
        if (prefix) {
            // Where it first is, found natively (most texts have none); from there one pass, overlaps and all.
            const first = text.indexOf(secret);
            if (first < 0) return;
            for (let i = first, j = 0; i < text.length; i++) {
                while (j && text[i] !== secret[j]) j = prefix[j - 1]!;
                if (text[i] === secret[j]) j++;
                if (j === secret.length) {
                    yield i + 1 - secret.length;
                    j = prefix[j - 1]!;
                }
            }
        } else {
            let start = text.indexOf(secret);
            while (start >= 0) {
                yield start;
                start = text.indexOf(secret, start + secret.length);
            }
        }
    }
    let span: SecretSpan | undefined;
    for (const start of starts()) {
        const end = start + secret.length;
        if (span && start <= span.end) span.end = end;
        else {
            if (span) yield span;
            span = { start, end, length: secret.length, label };
        }
    }
    if (span) yield span;
}

/** A copy of each pattern to match with: redaction never runs inside itself, so each is in use once at a time. */
const matchers = new Map<RegExp, RegExp>();

/** Made once, not per call: building a RegExp from source and flags costs more than matching a short line. */
function matcher(pattern: RegExp): RegExp {
    let re = matchers.get(pattern);
    if (!re) matchers.set(pattern, (re = new RegExp(pattern.source, pattern.flags)));
    re.lastIndex = 0;
    return re;
}

function* patternSpans(text: string, pattern: RegExp, label: string): Generator<SecretSpan> {
    const re = matcher(pattern);
    for (let match; (match = re.exec(text)); ) {
        yield { start: match.index, end: match.index + match[0].length, length: match[0].length, label };
    }
}

interface SpanSource {
    span: SecretSpan;
    iterator: Iterator<SecretSpan>;
    order: number;
}

/** Shorter than this, no pattern matches (Slack's, "xoxb-" and 10 more, is the shortest) and no registered secret fits in. */
const MIN_PATTERN = 15;
const MIN_SECRET = 8;

/** `from`: only what's from there on is returned. `also`: more values to hide, of any length. */
function redactThrough(text: string, sourceLimit: number, from = 0, also: [value: string, label: string][] = []): string {
    if (!text || sourceLimit <= 0) return "";
    if (text.length < MIN_SECRET && !also.length) return text.slice(from, sourceLimit);
    // Each matcher keeps only its next span. A dense line can have millions of
    // matches, so collecting and sorting all matches would exhaust the server.
    const heap: SpanSource[] = [];
    const before = (a: SpanSource, b: SpanSource) => a.span.start - b.span.start || b.span.length - a.span.length || a.order - b.order;
    let order = 0;
    const add = (iterator: Iterator<SecretSpan>) => {
        const result = iterator.next();
        const sourceOrder = order++;
        if (result.done) return;
        const source = { span: result.value, iterator, order: sourceOrder };
        let i = heap.length;
        heap.push(source);
        while (i > 0) {
            const parent = (i - 1) >>> 1;
            if (before(heap[parent]!, source) <= 0) break;
            heap[i] = heap[parent]!;
            i = parent;
        }
        heap[i] = source;
    };
    const take = (): SecretSpan => {
        const root = heap[0]!;
        const span = root.span;
        const next = root.iterator.next();
        if (next.done) {
            const last = heap.pop()!;
            if (heap.length) heap[0] = last;
        } else root.span = next.value;
        if (heap.length) {
            const source = heap[0]!;
            let i = 0;
            while (i * 2 + 1 < heap.length) {
                let child = i * 2 + 1;
                if (child + 1 < heap.length && before(heap[child + 1]!, heap[child]!) < 0) child++;
                if (before(source, heap[child]!) <= 0) break;
                heap[i] = heap[child]!;
                i = child;
            }
            heap[i] = source;
        }
        return span;
    };
    // Match original text: replacement first can break longer or overlapping values. Only what's there is matched
    // span by span: most texts have nothing, found natively.
    for (const [secret, { label, prefix }] of exact) {
        if (secret.length <= text.length && text.includes(secret)) add(exactSpans(text, secret, label, prefix));
    }
    for (const [pattern, label] of PATTERNS) if (text.length >= MIN_PATTERN && matcher(pattern).test(text)) add(patternSpans(text, pattern, label));
    for (const [value, label] of also) if (value && text.includes(value)) add(exactSpans(text, value, label, overlaps(value)));
    if (!heap.length) return text.slice(from, sourceLimit);
    const out: string[] = [];
    let parts: string[] = [];
    let partLength = 0;
    const append = (part: string) => {
        if (!part) return;
        parts.push(part);
        partLength += part.length;
        // Bound intermediate output objects too; only the final text grows with output.
        if (partLength >= 8192) {
            out.push(parts.join(""));
            parts = [];
            partLength = 0;
        }
    };
    const finish = () => {
        if (parts.length) out.push(parts.join(""));
        return out.join("");
    };
    let cursor = from;
    const emit = (span: SecretSpan) => {
        if (span.start >= sourceLimit || span.end <= from) return;
        // One that `from` falls in is left out whole.
        if (span.start >= from) {
            append(text.slice(cursor, span.start));
            append(`[REDACTED ${span.label}]`);
        }
        cursor = span.end;
    };
    let current = take();
    while (heap.length) {
        const next = take();
        if (next.start < current.end) {
            current.end = Math.max(current.end, next.end);
            if (next.length > current.length) {
                current.length = next.length;
                current.label = next.label;
            }
        } else {
            emit(current);
            if (cursor >= sourceLimit) return finish();
            current = next;
        }
    }
    emit(current);
    append(text.slice(cursor, sourceLimit));
    return finish();
}

/** Longer than this, the rest of a line isn't kept for showing (`head -c 1G /dev/zero` has no line breaks). */
const MAX_PARTIAL_LINE = 64 * 1024;

/**
 * For output shown as it arrives: a key split between two pieces gets past
 * redact() in each. Keys don't span lines, so each piece returns the whole
 * lines it completes, redacted before and after `prep` (such as stripping colors), and
 * the rest waits for more. A line too long to wait for isn't shown; the full
 * output, redacted whole at the end, still has it.
 */
export function lineRedactor(prep: (text: string) => string = (t) => t): (chunk: string) => string {
    let pending = "";
    let skipping = false;
    return (chunk) => {
        let text = pending + chunk;
        if (skipping) {
            const end = text.search(/[\r\n]/);
            pending = "";
            if (end < 0) return "";
            text = text.slice(end + 1);
            skipping = false;
        }
        const cut = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
        pending = text.slice(cut);
        if (pending.length > MAX_PARTIAL_LINE) {
            pending = "";
            skipping = true;
        }
        return cut ? redact(prep(redact(text.slice(0, cut)))) : "";
    };
}

export function containsSecret(text: string): boolean {
    return redact(text) !== text;
}

/** Display form: first few chars, ellipsis, last 4. Never enough to reuse. */
export function maskKey(key: string): string {
    if (key.length <= 12) return "•".repeat(Math.max(4, key.length));
    const prefixMatch = key.match(/^([A-Za-z]+[-_](?:[A-Za-z0-9]+[-_])?)/);
    // Always hide at least 8 characters, however short the key.
    const head = (prefixMatch ? prefixMatch[1]!.slice(0, 10) : key.slice(0, 4)).slice(0, Math.max(0, key.length - 12));
    return `${head}…${key.slice(-4)}`;
}

/**
 * Fields that must be stored byte for byte: image and PDF bytes, and signed or
 * encrypted reasoning that providers verify on replay. Matched by the shape
 * of the object holding them, so a tool input's own `data` field is still redacted.
 */
function opaque(holder: { type?: unknown } | undefined, key: string): boolean {
    const t = holder?.type;
    switch (key) {
        case "data":
            return t === "image" || t === "base64" || t === "redacted_thinking" || (t === "file" && (holder as { kind?: unknown }).kind === "pdf");
        case "signature":
        case "redactedData":
        case "thinking":
        case "text":
            return t === "thinking";
        case "encrypted_content":
            return t === "reasoning";
        case "thought_signature":
            return true;
        default:
            return false;
    }
}

/** A value with every string in it redacted, keys too. Whole, before any cut for display: part of a secret can't be told later. */
export function redactValues(value: unknown): unknown {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(redactValues);
    if (!value || typeof value !== "object") return value;
    const out = new Map<string, unknown>();
    for (const [key, v] of Object.entries(value)) {
        // Two keys that differ only in the secret stay two entries.
        const shown = redact(key);
        let name = shown;
        for (let n = 2; out.has(name); n++) name = `${shown} (${n})`;
        out.set(name, redactValues(v));
    }
    return Object.fromEntries(out);
}

/**
 * JSON with every string value redacted before it is escaped. Redacting the
 * serialized text instead misses a secret whose characters JSON escapes.
 */
export function redactedJson(v: unknown): string {
    return JSON.stringify(v, function (this: { type?: unknown } | undefined, k, x) {
        return typeof x === "string" && !opaque(this, k) ? redact(x) : x;
    });
}
