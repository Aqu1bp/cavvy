// A pull request's review threads on the diff viewer (components/blocks/DiffView.tsx), which was built for comments
// that wait in the composer and find their lines again by their text. GitHub's know their lines: a side and a line
// number of the pull request's diff. So each thread (and each comment still being saved) is handed to the viewer as
// a comment with no text of its own, placed by its line (DiffComments.place), and drawn by the page
// (DiffComments.card). Lines picked in the viewer become what GitHub's API takes.

import type { DiffLine, GhDiffSide, GhPrAction, GhThread } from "@shared/protocol";
import type { ReviewComment } from "./review-comments";
import { threadText } from "./github-format";

type DraftAction = Extract<GhPrAction, { kind: "draft" }>;
/** Where a line comment goes, as the `draft` action takes it. */
export type DraftSpot = Pick<DraftAction, "line" | "side" | "startLine" | "startSide">;

/** A comment sent and not yet answered for, or refused: shown where it was written until GitHub has it. */
export interface LocalDraft extends DraftSpot {
    id: string;
    path: string;
    subject: "line" | "file";
    body: string;
    /** Posted at once rather than added to the review. */
    now: boolean;
    status: "saving" | "failed";
    /** Why GitHub refused it, or couldn't be reached. */
    error?: string;
    /** Refused because commits arrived since the diff on screen was read: it's written again on the latest version. */
    stale?: boolean;
    /** The head its lines are numbered from (the diff it was written on), and those lines as they read there. */
    head: string;
    picked?: Picked;
}

/** Lines picked for a comment, as they read on the version they were picked on: how they're known again on another. */
export type Picked = { t: DiffLine["t"]; text: string }[];
export const pickedOf = (lines: readonly DiffLine[]): Picked => lines.map((l) => ({ t: l.t, text: l.text }));

/**
 * Where lines picked on one version of a file are in another (indexes into `lines`): the same lines in a row,
 * reading the same. Found in several places (a lone brace), it's the one still at `number`, its last line's number
 * then; with none there, nowhere: a comment goes to lines that are known to be the ones it was written on, or it
 * waits to be placed by hand.
 */
export function findLines(picked: Picked | undefined, lines: readonly DiffLine[], number?: number): { lo: number; hi: number } | undefined {
    if (!picked?.length) return undefined;
    const found: number[] = [];
    for (let i = 0; i + picked.length <= lines.length; i++) if (picked.every((p, j) => lines[i + j]!.t === p.t && lines[i + j]!.text === p.text)) found.push(i);
    const at = found.length === 1 ? found[0] : found.find((i) => numberOf(lines[i + picked.length - 1]!) === number);
    return at === undefined ? undefined : { lo: at, hi: at + picked.length - 1 };
}

const sideOf = (l: DiffLine): GhDiffSide => (l.t === "del" ? "old" : "new");
const numberOf = (l: DiffLine) => (l.t === "del" ? l.a : l.b);

/** The lines picked (one hunk's, in order) as GitHub names them: the last line, and the first when there's more than one. */
export function spotOf(lines: readonly DiffLine[]): DraftSpot | undefined {
    const first = lines[0];
    const last = lines.at(-1);
    const line = last && numberOf(last);
    const start = first && numberOf(first);
    if (!first || !last || line === undefined || start === undefined) return undefined;
    const side = sideOf(last);
    if (lines.length === 1) return { line, side };
    return { line, side, startLine: start, startSide: sideOf(first) };
}

/** The index (into `lines`) of the line a side and number name. A context line has both numbers: it answers to either. */
function indexOf(lines: readonly DiffLine[], side: GhDiffSide, n: number): number {
    return lines.findIndex((l) => (side === "old" ? l.t !== "add" && l.a === n : l.t !== "del" && l.b === n));
}

/** Where a thread or a local comment sits among a diff's lines (DiffComments.place); undefined when its lines aren't in it. */
export function placeByLine(c: Pick<ReviewComment, "start" | "end">, lines: readonly DiffLine[]): { lo: number; hi: number } | undefined {
    const hi = indexOf(lines, c.end.side, c.end.line);
    if (hi < 0) return undefined;
    const lo = indexOf(lines, c.start.side, c.start.line);
    return { lo: lo < 0 || lo > hi ? hi : lo, hi };
}

const THREAD = "t:";
const LOCAL = "l:";
/** What a placed comment stands for: a thread's id, or a local comment's. */
export function placedId(id: string): { thread?: string; local?: string } {
    return id.startsWith(THREAD) ? { thread: id.slice(THREAD.length) } : id.startsWith(LOCAL) ? { local: id.slice(LOCAL.length) } : {};
}

function placedAt(id: string, path: string, spot: DraftSpot): ReviewComment | undefined {
    if (spot.line === undefined) return undefined;
    const end = { side: spot.side ?? "new", line: spot.line };
    const start = spot.startLine !== undefined ? { side: spot.startSide ?? end.side, line: spot.startLine } : end;
    return { id, path, start, end, text: "", snippet: "", created: 0 };
}

/** A thread begun in your review not submitted yet (not a published one you're replying to). */
const isDraft = (t: GhThread) => t.comments[0]?.pending === true;
/**
 * Whether a thread has lines to be looked for in the diff on screen. On the newest version: one that isn't outdated.
 * On an `older` one (new commits not shown yet), a draft of yours those commits made outdated too: it was written on
 * the lines still on screen, and stays on them until the new version is shown.
 */
export const inDiff = (t: GhThread, older?: boolean): boolean =>
    t.subject === "line" && (t.outdated ? Boolean(older) && isDraft(t) && t.originalLine !== undefined : t.line !== undefined);

/**
 * A file's threads and local comments as the viewer's comments: those on lines of the diff as it is now. A thread
 * on the file itself, and one whose lines changed since (outdated), have no line to sit under.
 */
export function placedComments(path: string, threads: readonly GhThread[], locals: readonly LocalDraft[], older?: boolean): ReviewComment[] {
    const out: ReviewComment[] = [];
    for (const t of threads) {
        if (t.path !== path || !inDiff(t, older)) continue;
        const c = placedAt(THREAD + t.id, path, { line: t.line ?? t.originalLine, side: t.side, startLine: t.startLine ?? (t.line === undefined ? t.originalStartLine : undefined), startSide: t.startSide });
        if (c) out.push(c);
    }
    for (const d of locals) {
        if (d.path !== path || d.subject !== "line") continue;
        const c = placedAt(LOCAL + d.id, path, d);
        if (c) out.push(c);
    }
    return out;
}

/** Where a thread's span is when it ends at `line` (a number on its side): its lines all there, each reading as its own. */
function spanAt(t: GhThread, own: readonly string[], lines: readonly DiffLine[], line: number | undefined): { lo: number; hi: number } | undefined {
    if (line === undefined) return undefined;
    const at = own.map((_, i) => indexOf(lines, t.side, line - (own.length - 1 - i)));
    return at.every((x, i) => x >= 0 && lines[x]!.text === own[i]) ? { lo: at[0]!, hi: at.at(-1)! } : undefined;
}

/**
 * Where a thread sits among the lines of an earlier version than it's numbered for (new commits not shown yet): at
 * its number where its lines still read as its own, or at the number it was written on (first, for a draft of yours,
 * which was written on this version); else where its lines are found reading the same, once and in a row (GitHub moved it with them: lines
 * went in above); else nowhere here, and it's shown apart until its own version is on screen.
 */
export function placeOlder(t: GhThread, lines: readonly DiffLine[]): { lo: number; hi: number } | undefined {
    const own = threadText(t);
    if (!own.length || (t.startSide !== undefined && t.startSide !== t.side)) return undefined;
    // A draft of yours was written on the version on screen: the number it was written on is its line here, before
    // the one GitHub gives it on the newest (which may name another line reading the same here). Others, the reverse.
    const numbered = isDraft(t) ? (spanAt(t, own, lines, t.originalLine) ?? spanAt(t, own, lines, t.line)) : (spanAt(t, own, lines, t.line) ?? spanAt(t, own, lines, t.originalLine));
    if (numbered) return numbered;
    // By what they say: the lines of its side, one after another by their numbers (not across a gap between hunks).
    const n = (l: DiffLine) => (t.side === "old" ? l.a : l.b);
    const side = lines.map((l, i) => ({ l, i })).filter(({ l }) => (t.side === "old" ? l.t !== "add" : l.t !== "del"));
    const found: number[] = [];
    for (let k = 0; k + own.length <= side.length; k++) if (own.every((text, j) => side[k + j]!.l.text === text && n(side[k + j]!.l) === n(side[k]!.l)! + j)) found.push(k);
    return found.length === 1 ? { lo: side[found[0]!]!.i, hi: side[found[0]! + own.length - 1]!.i } : undefined;
}

/** The same comments in the same places: the viewer keeps its cards (and what's typed in them) as they are. */
export function samePlaces(a: readonly ReviewComment[], b: readonly ReviewComment[]): boolean {
    return a.length === b.length && a.every((x, i) => {
        const y = b[i]!;
        return x.id === y.id && x.end.side === y.end.side && x.end.line === y.end.line && x.start.side === y.start.side && x.start.line === y.start.line;
    });
}

/** How many threads each file has (not the resolved ones): the file list's and the file header's count. */
export function threadCounts(threads: readonly GhThread[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const t of threads) if (!t.resolved) out.set(t.path, (out.get(t.path) ?? 0) + 1);
    return out;
}
