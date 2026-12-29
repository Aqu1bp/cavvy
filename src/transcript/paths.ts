export function safeHref(href: string, kind: "link" | "web" = "link"): string | undefined {
    const h = href.trim();
    if (/[\u0000-\u001f\u007f-\u009f]/.test(h)) return undefined;
    if (/^https?:\/\//i.test(h) || (kind === "link" && /^mailto:/i.test(h))) return h;
    return undefined;
}

// ---------------------------------------------------------------------------
// File paths

export interface PathRef {
    path: string;
    line?: number;
    col?: number;
}

/** What's known about a path: its absolute path when it's a file in the session, null when not, undefined when not asked yet. */
export type PathLookup = (path: string) => string | null | undefined;

// A path: optional ~/ ./ ../ or /, then name/name/...; then :line[:col] or
// #Lline[Ccol], and an ignored range end after the line (:10-20, #L10-L20).
// The range end belongs to the line: without one, "-123" is part of the name
// (src/file-123), even where the path itself matches anything (link targets).
const POS = String.raw`(?::(\d{1,8})(?::(\d{1,6}))?(?:-\d{1,8})?|#L(\d{1,8})(?:C(\d{1,6}))?(?:-L?\d{1,8}(?:C\d{1,6})?)?)?$`;
const NAME = String.raw`[\p{L}\p{N}_@+.\-]`;
const NAME_SPACED = String.raw`[\p{L}\p{N}_@+.\- ]`;
const PATH_REF = new RegExp(String.raw`^((?:~\/|\.{1,2}\/|\/)?(?:${NAME}+\/)*${NAME}+)` + POS, "u");
const PATH_REF_SPACED = new RegExp(String.raw`^((?:~\/|\.{1,2}\/|\/)?(?:${NAME_SPACED}+\/)*${NAME_SPACED}+)` + POS, "u");
const PATH_REF_ANY = new RegExp(String.raw`^(.+?)` + POS, "su");

/**
 * A path reference, or undefined when `s` doesn't look like one. In prose
 * (and inline code, which may have spaces) it needs a slash or a file
 * extension; a link's target is a path by intent, so any name will do. None
 * may start with '-'.
 */
export function parsePathRef(s: string, kind: "prose" | "code" | "target" = "prose"): PathRef | undefined {
    const m = (kind === "prose" ? PATH_REF : kind === "code" ? PATH_REF_SPACED : PATH_REF_ANY).exec(s);
    if (!m) return undefined;
    const path = m[1]!;
    if (path.startsWith("-") || path.startsWith(" ") || path.endsWith(" ") || path.endsWith("/") || /[\u0000-\u001f\u007f]/.test(path)) return undefined;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!name || name === "." || name === "..") return undefined;
    if (kind !== "target") {
        if (path.endsWith(".") || !/\p{L}/u.test(path)) return undefined;
        const hasExt = /[^.]\.\p{L}[\p{L}\p{N}]{0,9}$/u.test(name);
        if (!path.includes("/") && (!hasExt || path.length < 4)) return undefined;
    }
    const line = Number(m[2] ?? m[4]) || undefined;
    const col = line ? Number(m[3] ?? m[5]) || undefined : undefined;
    return { path, line, col };
}

/** A URL or anything else with a scheme ("C:" and "file.ts:12" aren't). */
const SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d)/i;
// Wrapping punctuation. Not _ or *: marked has already taken the emphasis, so
// any left are part of the name (_config.ts).
const LEAD = /^[(\[{"'<`]+/;
const TRAIL = /[)\]}"'>.,;:!?`]+$/;
/** Links per rendered block, at most: a wall of paths shouldn't mean a wall of lookups. */
const MAX_REFS = 200;

export interface FileLinks {
    lookup: PathLookup;
    /** Every path looked up, and what was known about it then. */
    answers: Map<string, string | null | undefined>;
    refs: number;
}

/** The absolute path of a known file, or undefined (and noted as pending when not asked yet). */
export function knownFile(ctx: FileLinks | undefined, ref: PathRef): string | undefined {
    if (!ctx || ctx.refs >= MAX_REFS) return undefined;
    ctx.refs++;
    const abs = ctx.lookup(ref.path);
    ctx.answers.set(ref.path, abs);
    return abs ?? undefined;
}

/** A markdown link's target as a path: relative, absolute, or file://. */
export function hrefPath(href: string, kind: "link" | "image" = "link"): PathRef | undefined {
    const h = href.trim();
    if (!h || h.startsWith("#") || h.startsWith("//")) return undefined;
    try {
        if (/^file:/i.test(h)) {
            const u = new URL(h);
            if (u.hostname && u.hostname !== "localhost") return undefined;
            return parsePathRef(decodeURIComponent(u.pathname) + u.hash, "target");
        }
        if (SCHEME.test(h)) return undefined;
        return parsePathRef(decodeURI(h), "target");
    } catch {
        // A literal % in a local picture name, such as 100%.png, need not be URL-encoded.
        if (kind === "image" && !/^[a-z][a-z0-9+.-]*:/i.test(h)) return parsePathRef(h, "target");
        return undefined;
    }
}

export const imagePath = (href: string) => hrefPath(href, "image")?.path;

/** Visit the known files in prose, with their exact boundaries. Everything between them is ordinary text. */
export function proseFiles(text: string, ctx: FileLinks, visit: (start: number, end: number, ref: PathRef, file: string) => void) {
    if (!/[./]/.test(text)) return;
    for (const word of text.matchAll(/\S+/g)) {
        if (ctx.refs >= MAX_REFS) break;
        const part = word[0];
        if (!/[./]/.test(part) || part.includes("://")) continue;
        const lead = LEAD.exec(part)?.[0].length ?? 0;
        const last = part.length - (TRAIL.exec(part.slice(lead))?.[0].length ?? 0);
        const core = part.slice(lead, last);
        const ref = !SCHEME.test(core) && parsePathRef(core);
        if (!ref) continue;
        const file = knownFile(ctx, ref);
        if (file) visit(word.index + lead, word.index + last, ref, file);
    }
}
