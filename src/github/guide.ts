// The review guide's words (docs/pull-requests.md, "Review guide"): what the model is shown of a pull request and in
// what order, the prompt, reading its JSON Lines as they come, and checking each stop against the diff. Nothing here
// reaches GitHub, the model or the disk: src/server/github-guide.ts does, through the GuideHost.

import { redact } from "../util/redact";
import { UNTRUSTED_NOTE, untrusted } from "../util/untrusted";
import type { DiffHunk } from "../server/protocol";
import type { GhGuideSpot, GhGuideStop, GhPrCommit, GhPrDetail, GhPrFile } from "./types";

/** What the model is shown of the diffs at most: about 60,000 tokens (diffs measured 2.1 to 2.4 characters a token). */
export const GUIDE_BUDGET = 140_000;
/** One file's share: its first hunks, up to this. */
export const GUIDE_FILE_CAP = 20_000;
/** The request's output cap, thinking included. */
export const GUIDE_MAX_TOKENS = 10_000;
/** A line longer than this (minified code in a file not named as such) is cut. */
export const LINE_CAP = 400;
const BODY_CAP = 8_000;
const COMMITS_CAP = 100;

// ---------------------------------------------------------------------------
// Files people wrote, and the rest

const LOCKFILES = new Set([
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "deno.lock",
    "Cargo.lock",
    "Gemfile.lock",
    "Podfile.lock",
    "composer.lock",
    "poetry.lock",
    "Pipfile.lock",
    "uv.lock",
    "pdm.lock",
    "go.sum",
    "flake.lock",
    "mix.lock",
    "pubspec.lock",
    "Package.resolved",
    "packages.lock.json",
    "gradle.lockfile",
    "conan.lock",
    "shard.lock",
]);
const VENDORED_DIR = /(^|\/)(vendor|node_modules|third[_-]party|bower_components)\//;
const BUILT_DIR = /(^|\/)(dist)\//;
const MINIFIED = /\.min\.(js|css|mjs|cjs)$|[.-]bundle\.js$/;
const GENERATED = /(\.pb\.go|_pb2\.py|_pb2_grpc\.py|\.pb\.(cc|h)|\.g\.dart|\.freezed\.dart|\.designer\.cs|\.generated\.\w+|_generated\.\w+|\.map)$/;

/** A `.gitattributes` line's linguist settings. */
interface AttrRule {
    re: RegExp;
    generated?: boolean;
    vendored?: boolean;
}

/** Git's pattern for a `.gitattributes` line, as a RegExp on a repository path (enough for linguist's use). */
function attrPattern(p: string): RegExp {
    // A slash before the end anchors it to the root (.gitattributes at the root is the only one read).
    const anchored = p.replace(/\/$/, "").includes("/");
    let s = p.replace(/^\//, "");
    const dir = s.endsWith("/");
    if (dir) s = s.slice(0, -1);
    let re = "";
    for (let i = 0; i < s.length; i++) {
        const c = s[i]!;
        if (c === "*" && s[i + 1] === "*") {
            const slash = s[i + 2] === "/";
            re += slash ? "(?:.*/)?" : ".*";
            i += slash ? 2 : 1;
        } else if (c === "*") re += "[^/]*";
        else if (c === "?") re += "[^/]";
        else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`${anchored ? "^" : "(^|/)"}${re}${dir ? "/" : "($|/)"}`);
}

/** The linguist-generated and linguist-vendored rules of a `.gitattributes` file. */
export function parseGitattributes(text: string): AttrRule[] {
    const rules: AttrRule[] = [];
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || line.startsWith("[")) continue;
        const [pattern, ...attrs] = line.split(/\s+/);
        if (!pattern) continue;
        const rule: AttrRule = { re: attrPattern(pattern) };
        for (const a of attrs) {
            const m = /^(-|!)?linguist-(generated|vendored)(?:=(true|false))?$/.exec(a);
            if (!m) continue;
            const on = !m[1] && m[3] !== "false";
            if (m[2] === "generated") rule.generated = on;
            else rule.vendored = on;
        }
        if (rule.generated !== undefined || rule.vendored !== undefined) rules.push(rule);
    }
    return rules;
}

/** Why a file isn't read (it's listed with its counts all the same), or undefined for a file people wrote. */
export function notWritten(path: string, rules: AttrRule[] = []): "lockfile" | "generated" | "vendored" | "minified" | undefined {
    // The last matching line wins, as in Git.
    let generated: boolean | undefined;
    let vendored: boolean | undefined;
    for (const r of rules) {
        if (!r.re.test(path)) continue;
        if (r.generated !== undefined) generated = r.generated;
        if (r.vendored !== undefined) vendored = r.vendored;
    }
    if (generated) return "generated";
    if (vendored) return "vendored";
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (LOCKFILES.has(name)) return "lockfile";
    if (vendored === undefined && VENDORED_DIR.test(path)) return "vendored";
    if (generated === undefined && (BUILT_DIR.test(path) || GENERATED.test(name))) return "generated";
    if (MINIFIED.test(name)) return "minified";
    return undefined;
}

// ---------------------------------------------------------------------------
// What the model is shown

/**
 * A hunk's lines, each after its line number and its sign: the new file's number for added (+) and unchanged ( )
 * lines, the old file's for removed (-) ones. Unpadded: padding cost 8% more tokens (measured on cli/cli#14954).
 */
function hunkText(h: DiffHunk): string {
    const out = [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`];
    let a = h.oldStart;
    let b = h.newStart;
    for (const l of h.lines) {
        if (l.t === "del") out.push(`${l.a ?? a}-${l.text}`);
        else out.push(`${l.b ?? b}${l.t === "add" ? "+" : " "}${l.text}`);
        if (l.t !== "add") a = (l.a ?? a) + 1;
        if (l.t !== "del") b = (l.b ?? b) + 1;
    }
    // Redacted whole, then each line cut: a secret across the cut can't leave its start.
    return redact(out.join("\n"))
        .split("\n")
        .map((line) => (line.length > LINE_CAP ? `${line.slice(0, LINE_CAP)}…` : line))
        .join("\n");
}

function fileHeader(f: GhPrFile): string {
    const what = f.change === "renamed" && f.from ? `renamed from ${f.from}` : f.status;
    return redact(`=== ${f.path} (${what}, +${f.added} -${f.removed}) ===`);
}

/** A file's diff as the model reads it, its first hunks up to `cap` characters, redacted. */
const CUT_NOTE = "\n(the rest of this file's changes are left out)";

export function fileText(f: GhPrFile, cap = GUIDE_FILE_CAP): { text: string; cut: boolean } {
    let text = fileHeader(f);
    let cut = false;
    for (const [i, h] of f.hunks.entries()) {
        const next = hunkText(h);
        // The last hunk needs no room for the note.
        const room = cap - text.length - 1 - (i === f.hunks.length - 1 ? 0 : CUT_NOTE.length);
        if (next.length > room) {
            const left = cap - text.length - 1 - CUT_NOTE.length;
            // Part of a hunk is still worth reading when it's a large one; past that, the file stops here.
            const end = next.lastIndexOf("\n", left);
            if (left > 1_000 && end > 0) text += `\n${next.slice(0, end)}`;
            text += CUT_NOTE;
            cut = true;
            break;
        }
        text += `\n${next}`;
    }
    return { text, cut };
}

export interface GuideInput {
    /** Every changed file, in the diff's order, with why it wasn't read (unset when it was). */
    files: { file: GhPrFile; skip?: "lockfile" | "generated" | "vendored" | "minified" | "binary" | "budget"; cut?: boolean }[];
    /** The read files' diffs, in the diff's order. */
    texts: Map<string, string>;
    /** Files left out for the budget. */
    unread: number;
    /** Files read in part: cut for the budget here, or their diff cut short before it got here. */
    partly: string[];
    chars: number;
}

/** The least of a file worth showing: its header and the start of its first hunk. */
export const GUIDE_MIN_SHARE = 2_000;

/**
 * What the model reads: files people wrote, smallest first, each cut at `fileCap`, the budget shared so that every
 * file gets as much as the others: small files are read whole and the large ones each get the same share of their
 * first hunks. Only when that share would be under GUIDE_MIN_SHARE are the largest left unread. Lock, generated,
 * vendored and minified files, and files without text hunks, are listed but not read.
 *
 * Sharing rather than taking files whole until the budget ran out: on cli/cli#15078 (82 files) that left its core
 * files unread (the largest are often the point of the change), and the guide pointed at them by name only.
 */
export function selectInput(files: GhPrFile[], rules: AttrRule[] = [], budget = GUIDE_BUDGET, fileCap = GUIDE_FILE_CAP): GuideInput {
    const out: GuideInput["files"] = files.map((file) => {
        const kind = notWritten(file.path, rules);
        if (kind) return { file, skip: kind };
        if (!file.hunks.length) return { file, skip: file.deferred ? "budget" : "binary" };
        return { file };
    });
    const whole = new Map<GuideInput["files"][number], number>();
    // Each file's text and the blank line between it and the next, as the prompt joins them.
    for (const e of out) if (!e.skip) whole.set(e, fileText(e.file, fileCap).text.length + 2);
    const order = [...whole.keys()].sort((x, y) => whole.get(x)! - whole.get(y)!);
    // The share: the most each file can have with all of them in the budget.
    let left = budget;
    let share = fileCap;
    for (let i = 0; i < order.length; i++) {
        const even = left / (order.length - i);
        if (whole.get(order[i]!)! > even) {
            share = Math.floor(even);
            break;
        }
        left -= whole.get(order[i]!)!;
    }
    // A share counts the separator after the file too: a file at the cap still fits whole.
    share = Math.max(Math.min(share, fileCap + 2), GUIDE_MIN_SHARE);
    const texts = new Map<string, string>();
    left = budget;
    for (const e of order) {
        // A file that fits whole is read whatever is left; one that would be cut needs room for a useful part.
        if (whole.get(e)! > left && left < GUIDE_MIN_SHARE) {
            e.skip = "budget";
            continue;
        }
        const { text, cut } = fileText(e.file, Math.min(share, left) - 2);
        texts.set(e.file.path, text);
        if (cut) e.cut = true;
        left -= text.length + 2;
    }
    const partly = out.filter((e) => !e.skip && (e.cut || e.file.truncated)).map((e) => e.file.path);
    return { files: out, texts, unread: out.filter((e) => e.skip === "budget").length, partly, chars: budget - left };
}

export const GUIDE_SYSTEM = `You write review guides for GitHub pull requests: an ordered tour that tells a reviewer which changes to read, in what order, and what to check in each.

Reply with JSON Lines only: one JSON object per line, nothing else (no prose, no Markdown fences).
First line: {"overview": "..."}: what the pull request does and how, in two to four plain sentences. No praise, no restating the title.
Then one line per stop, in reading order:
{"title": "...", "why": "...", "spots": [{"path": "src/a.ts", "start": 12, "end": 40}]}
- title: what this stop is, in at most eight words.
- why: one or two sentences: why to read it at this point, and what a reviewer should check or could easily miss here (a risk, an assumption, an edge case). Say what the code does only as far as that needs. Backticks for code names.
- spots: the places to read, each a path exactly as listed and the lines to read there. In the diffs each line starts with its line number, then + (added), - (removed) or a space (unchanged), then the code: added and unchanged lines carry the new file's numbers, removed lines the old file's. Use the new file's numbers; for a place where lines were only removed, add "side": "old" and use the removed lines' numbers. Leave out start and end to point at a whole file. A stop may span several files when they are one idea.

How to order it:
- Start where understanding starts: the central change (a new type, a contract, the core logic, a data shape or schema), then what builds on it and calls it, then wiring and configuration, then tests, then docs.
- Put a risky or subtle change in its own stop, early enough that the reviewer reads it fresh.
- Group small related changes; don't make a stop per file when the files are one idea, and don't split one idea across stops.
- Leave out what needs no reading (formatting, renames with no other change, generated, lock and vendored files): Cavvy lists every file no stop covers after the tour.
- Use between one and twelve stops: fewer for a small pull request. One stop is right for a one-file change.
- Only state what the diff shows. If the description claims something the diff doesn't do, say so in the stop where it matters.

${UNTRUSTED_NOTE}`;

/** The request: the pull request's text, its commits and files, and the diffs read, each fenced as the author's. */
export function guidePrompt(pr: Pick<GhPrDetail, "repo" | "number" | "title" | "body" | "author" | "base" | "head">, commits: GhPrCommit[], input: GuideInput): string {
    const whole = redact(pr.body);
    const body = whole.length > BODY_CAP ? `${whole.slice(0, BODY_CAP)}\n(the rest of the description is left out)` : whole;
    const parts = [
        redact(`Pull request #${pr.number} in ${pr.repo}, by @${pr.author}.`),
        // Branch names are their authors' words too.
        untrusted(`branch names of #${pr.number}`, redact(`${pr.head.ref} into ${pr.base.ref}`)),
        untrusted(redact(`title and description of #${pr.number} by ${pr.author}`), `${redact(pr.title)}\n\n${body || "(no description)"}`),
    ];
    if (commits.length) {
        const shown = commits.slice(-COMMITS_CAP);
        const subjects = shown.map((c) => `- ${c.subject}`).join("\n");
        parts.push(`Commits, oldest first${commits.length > shown.length ? ` (the last ${shown.length} of ${commits.length})` : ""}:`, untrusted(`commit subjects of #${pr.number}`, redact(subjects)));
    }
    const why: Record<NonNullable<GuideInput["files"][number]["skip"]>, string> = {
        lockfile: "lockfile, not shown",
        generated: "generated, not shown",
        vendored: "vendored, not shown",
        minified: "minified, not shown",
        binary: "no text diff",
        budget: "not shown: the diff is too large",
    };
    const list = input.files.map((e) => `${e.file.path}  +${e.file.added} -${e.file.removed}${e.skip ? `  (${why[e.skip]})` : e.cut ? "  (shown in part)" : ""}`).join("\n");
    parts.push(`Changed files (${input.files.length}):`, untrusted(`changed files of #${pr.number}`, redact(list)));
    const diffs = input.files.flatMap((e) => (input.texts.has(e.file.path) ? [input.texts.get(e.file.path)!] : [])).join("\n\n");
    if (diffs) parts.push("The diffs, from the merge base:", untrusted(`diff of #${pr.number}`, diffs));
    parts.push("Write the guide now, as JSON Lines.");
    return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Reading the model's lines

export type GuideLine = { kind: "overview"; text: string } | { kind: "stop"; title: string; why: string; spots: RawSpot[] };
export interface RawSpot {
    path: string;
    side?: "old" | "new";
    start?: number;
    end?: number;
}

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : typeof v === "string" && /^\d+$/.test(v) && +v > 0 ? +v : undefined);

/** One line of the model's reply, or undefined when it isn't one of ours (a fence, prose, broken JSON). */
export function parseGuideLine(line: string): GuideLine | undefined {
    const t = line.trim().replace(/,$/, "");
    if (!t.startsWith("{")) return undefined;
    let o: any;
    try {
        o = JSON.parse(t);
    } catch {
        return undefined;
    }
    if (!o || typeof o !== "object") return undefined;
    const overview = str(o.overview, 2_000);
    if (overview) return { kind: "overview", text: overview };
    const title = str(o.title, 200);
    if (!title) return undefined;
    const spots: RawSpot[] = [];
    for (const s of Array.isArray(o.spots) ? o.spots.slice(0, 20) : []) {
        const path = str(s?.path, 1_000);
        if (!path) continue;
        const lines = Array.isArray(s.lines) ? s.lines : undefined;
        const start = int(s.start ?? lines?.[0]);
        const end = int(s.end ?? lines?.[1]) ?? start;
        spots.push({ path, ...(s.side === "old" ? { side: "old" as const } : {}), ...(start ? { start, end } : {}) });
    }
    return { kind: "stop", title, why: str(o.why, 1_500) ?? "", spots };
}

/** Takes the reply as it streams and gives back each whole line it finishes. */
export class GuideLineReader {
    private buf = "";
    bad = 0;
    push(chunk: string): GuideLine[] {
        this.buf += chunk;
        const out: GuideLine[] = [];
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
            this.take(this.buf.slice(0, nl), out);
            this.buf = this.buf.slice(nl + 1);
        }
        return out;
    }
    end(): GuideLine[] {
        const out: GuideLine[] = [];
        this.take(this.buf, out);
        this.buf = "";
        return out;
    }
    private take(line: string, out: GuideLine[]) {
        const t = line.trim();
        if (!t || t.startsWith("```")) return;
        const l = parseGuideLine(t);
        if (l) out.push(l);
        else this.bad++;
    }
}

// ---------------------------------------------------------------------------
// Checking stops against the diff

/** The diff's files by path (and a renamed file by its old path too), to check spots against. */
export class DiffIndex {
    private byPath = new Map<string, GhPrFile>();
    constructor(
        readonly files: GhPrFile[],
        /** Files the model wasn't shown (lock, generated, binary): a spot there points at the file only. */
        private unread = new Set<string>(),
        /** Files left out for the budget: the model knows only their names, so a spot there is dropped. */
        private dropped = new Set<string>(),
        /** Files the model was shown only part of: a spot there says so. */
        private partly = new Set<string>(),
    ) {
        for (const f of files) this.byPath.set(f.path, f);
        for (const f of files) if (f.from && !this.byPath.has(f.from)) this.byPath.set(f.from, f);
    }

    /** `s` on the diff: a path not in it is dropped (undefined), lines not in it are left out. */
    spot(s: RawSpot): GhGuideSpot | undefined {
        const f = this.byPath.get(s.path) ?? this.byPath.get(s.path.replace(/^\.?\//, "").replace(/^[ab]\//, ""));
        if (!f || this.dropped.has(f.path)) return undefined;
        const spot: GhGuideSpot = { path: f.path, ...(this.partly.has(f.path) ? { partly: true as const } : {}) };
        if (s.start === undefined || this.unread.has(f.path) || !f.hunks.length) return spot;
        const side = s.side ?? (f.status === "deleted" ? "old" : "new");
        let start = Math.min(s.start, s.end ?? s.start);
        let end = Math.max(s.start, s.end ?? s.start);
        // The hunks it overlaps, by the lines that side has: the spot is narrowed to them.
        let lo = Infinity;
        let hi = -Infinity;
        for (const h of f.hunks) {
            const first = side === "old" ? h.oldStart : h.newStart;
            const count = side === "old" ? h.oldLines : h.newLines;
            if (!count) continue;
            const last = first + count - 1;
            if (end < first || start > last) continue;
            lo = Math.min(lo, Math.max(start, first));
            hi = Math.max(hi, Math.min(end, last));
        }
        if (lo === Infinity) return spot;
        start = lo;
        end = hi;
        return { ...spot, ...(side === "old" ? { side } : {}), start, end };
    }

    /** A stop on the diff, or undefined when none of its spots is in it. */
    stop(l: Extract<GuideLine, { kind: "stop" }>, id: string): GhGuideStop | undefined {
        const spots: GhGuideSpot[] = [];
        for (const raw of l.spots) {
            const s = this.spot(raw);
            if (!s) continue;
            // The same file twice with no lines, or a whole file beside its own lines: one spot is enough.
            if (spots.some((o) => o.path === s.path && (o.start === undefined || (o.start === s.start && o.end === s.end && o.side === s.side)))) continue;
            if (s.start === undefined) for (let i = spots.length - 1; i >= 0; i--) if (spots[i]!.path === s.path) spots.splice(i, 1);
            spots.push(s);
        }
        return spots.length ? { id, title: l.title, why: l.why, spots } : undefined;
    }

    /** Changed files no stop points at, in the diff's order: "Everything else". */
    rest(stops: GhGuideStop[]): string[] {
        const seen = new Set(stops.flatMap((s) => s.spots.map((p) => p.path)));
        return this.files.filter((f) => !seen.has(f.path)).map((f) => f.path);
    }
}
