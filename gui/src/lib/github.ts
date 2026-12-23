// What the Pull requests and Issues screens work out from what GitHub said (components/github): how a list is grouped,
// where a comment sits in a diff, when each check ran, and what an agent is asked. Pure, so it's tested without a page.
import type { DiffLine, FileDiff, GhCheck, GhCheckCounts, GhDraftComment, GhFile, GhIssue, GhPull, GhPullRow, GhThread } from "@shared/protocol";
import { stackOf } from "../../../src/server/github/stack";
import { AROUND, buildComment, lineRef, locate, type ReviewComment } from "./review-comments";

// ---- Lists ----

export const OPEN = "is:open";
/** The views every repository has, before the person's own. */
export const PULL_VIEWS = [
    { id: "open", name: "Open", query: OPEN },
    { id: "mine", name: "Yours", query: "is:open author:@me" },
    { id: "merged", name: "Merged", query: "is:merged" },
    { id: "closed", name: "Closed", query: "is:closed is:unmerged" },
];
export const ISSUE_VIEWS = [
    { id: "open", name: "Open", query: OPEN },
    { id: "assigned", name: "Assigned to you", query: "is:open assignee:@me" },
    { id: "mine", name: "Yours", query: "is:open author:@me" },
    { id: "closed", name: "Closed", query: "is:closed" },
];

/** One line of a list. `link`: how it's joined to the ones above and below it in its stack. */
export interface PullItem {
    pull: GhPullRow;
    link?: { above: boolean; below: boolean; size: number };
}
export interface PullGroup {
    id: "asked" | "mine" | "rest";
    title: string;
    items: PullItem[];
}
const TITLES = { asked: "Needs your review", mine: "Yours", rest: "Everything else" } as const;

/** Stacked ones together, top first; a stack goes where the one that matters most to the person would. */
export function pullGroups(pulls: readonly GhPullRow[], me: string, grouped: boolean): PullGroup[] {
    const place = (p: GhPullRow) => (!grouped ? 2 : p.reviewAsked ? 0 : p.author.login === me && !p.author.bot ? 1 : 2);
    const out: PullItem[][] = [[], [], []];
    const live = pulls.filter((p) => p.state === "open" || p.state === "draft");
    const done = new Set<number>();
    for (const p of pulls) {
        if (done.has(p.number)) continue;
        // From its bottom, so everything on it comes at once: two can sit on the same one.
        const mine = live.includes(p) ? stackOf(live, p.number) : [];
        const stack = mine.length ? stackOf(live, mine[0]!.number) : [];
        if (!stack.length) {
            done.add(p.number);
            out[place(p)]!.push({ pull: p });
            continue;
        }
        const rows = [...stack].reverse().map((s) => live.find((q) => q.number === s.number)!);
        for (const q of rows) done.add(q.number);
        out[Math.min(...rows.map(place))]!.push(...rows.map((pull, i) => ({ pull, link: { above: i > 0, below: i < rows.length - 1, size: rows.length } })));
    }
    return (["asked", "mine", "rest"] as const).map((id, i) => ({ id, title: TITLES[id], items: out[i]! })).filter((g) => g.items.length);
}

// ---- Checks ----

export const checksTotal = (c: GhCheckCounts) => c.passed + c.failed + c.pending;
/** "2 of 14 failed", "3 of 14 running", "14 passed". */
export function checkWords(c: GhCheckCounts): string {
    const n = checksTotal(c);
    if (c.failed) return `${c.failed} of ${n} failed`;
    if (c.pending) return `${c.passed} of ${n} done`;
    return n === 1 ? "1 check passed" : `All ${n} checks passed`;
}
const RANK: Record<GhCheck["status"], number> = { failed: 0, cancelled: 1, pending: 2, passed: 3, skipped: 4 };
/** By workflow; the ones with something wrong first, then what's still going. */
export function checkGroups(checks: readonly GhCheck[]): { name: string; checks: GhCheck[] }[] {
    const by = new Map<string, GhCheck[]>();
    for (const c of checks) by.set(c.group, [...(by.get(c.group) ?? []), c]);
    const worst = (g: { checks: GhCheck[] }) => Math.min(...g.checks.map((c) => RANK[c.status]));
    return [...by].map(([name, list]) => ({ name, checks: [...list].sort((a, b) => RANK[a.status] - RANK[b.status] || (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.name.localeCompare(b.name)) }))
        .sort((a, b) => worst(a) - worst(b) || a.name.localeCompare(b.name));
}
/** Where each check's bar goes between the first start and the last end, in percent. One not known to have taken time (a
 *  commit status says only when it was posted) has none, nor one with none to be seen beside. */
export function timeline(checks: readonly GhCheck[], now: number): { from: number; to: number; at: (c: GhCheck) => { left: number; width: number } | undefined } | undefined {
    const timed = (c: GhCheck) => Boolean(c.startedAt) && c.status !== "skipped" && (c.status === "pending" || (c.endedAt ?? 0) > c.startedAt!);
    const ran = checks.filter(timed);
    if (!ran.length) return undefined;
    const end = (c: GhCheck) => Math.max(c.startedAt!, c.endedAt ?? (c.status === "pending" ? now : c.startedAt!));
    const from = Math.min(...ran.map((c) => c.startedAt!));
    const to = Math.max(from + 1000, ...ran.map(end));
    return {
        from, to,
        at: (c) => {
            if (ran.length < 2 || !timed(c) || !c.startedAt) return undefined;
            const left = ((c.startedAt - from) / (to - from)) * 100;
            const width = Math.max(0.8, ((end(c) - c.startedAt) / (to - from)) * 100);
            return { left: Math.min(left, 100 - width), width };
        },
    };
}

// ---- Comments on lines ----

const linesOf = (d: Pick<FileDiff, "hunks">) => d.hunks.flatMap((h) => h.lines);
const onSide = (l: DiffLine, side: "old" | "new") => (side === "old" ? (l.t === "add" ? undefined : l.a) : l.t === "del" ? undefined : l.b);

/** A thread as the diff's comments are kept, so it's drawn under its lines. Undefined when they aren't in this diff. */
export function threadComment(t: GhThread, diff: Pick<FileDiff, "path" | "hunks">): ReviewComment | undefined {
    if (t.line === undefined) return undefined;
    for (const h of diff.hunks) {
        const end = h.lines.findIndex((l) => onSide(l, t.side) === t.line);
        if (end < 0) continue;
        const first = t.startLine === undefined ? end : h.lines.findIndex((l) => onSide(l, t.side) === t.startLine);
        const start = first < 0 || first > end ? end : first;
        return buildComment({ id: `t:${t.id}`, path: diff.path, lines: h.lines.slice(start, end + 1), before: h.lines.slice(Math.max(0, start - AROUND), start), after: h.lines.slice(end + 1, end + 1 + AROUND), text: "-", now: t.comments[0]?.at });
    }
    return undefined;
}

/** A comment waiting to be sent, as GitHub takes it, by where its lines are now. Undefined: they changed since. */
export function draftOf(c: ReviewComment, diff: Pick<FileDiff, "hunks"> | undefined): GhDraftComment | undefined {
    const lines = diff ? linesOf(diff) : [];
    const i = locate(c, lines);
    if (i === undefined) return undefined;
    const end = lineRef(lines[i]!);
    if (!end) return undefined;
    const n = c.snippet.split("\n").length - 1;
    // GitHub takes one side for the whole range: the last line's.
    const first = lines.slice(Math.max(0, i - n + 1), i + 1).map((l) => onSide(l, end.side)).find((x) => x !== undefined);
    return { path: c.path, line: end.line, side: end.side, ...(first !== undefined && first < end.line ? { startLine: first } : {}), body: c.text };
}
/** What a review sends: its comments by line, and in its text those whose lines have changed, so none is lost. */
export function reviewParts(drafts: readonly ReviewComment[], files: readonly GhFile[], body: string): { comments: GhDraftComment[]; body: string; moved: number } {
    const comments: GhDraftComment[] = [];
    const moved: string[] = [];
    for (const c of drafts) {
        const d = draftOf(c, files.find((f) => f.path === c.path));
        if (d) comments.push(d);
        else moved.push(`\`${c.path}\`: ${c.text}`);
    }
    return { comments, body: [body.trim(), ...moved].filter(Boolean).join("\n\n"), moved: moved.length };
}

// ---- Files ----

export interface TreeRow {
    kind: "dir" | "file";
    key: string;
    name: string;
    depth: number;
    file?: GhFile;
}
/** Files under their folders; a folder that only holds another is one row with it ("src/server/github"). */
export function fileTree(files: readonly GhFile[]): TreeRow[] {
    interface Dir { dirs: Map<string, Dir>; files: GhFile[] }
    const root: Dir = { dirs: new Map(), files: [] };
    for (const f of files) {
        let d = root;
        for (const part of f.path.split("/").slice(0, -1)) {
            if (!d.dirs.has(part)) d.dirs.set(part, { dirs: new Map(), files: [] });
            d = d.dirs.get(part)!;
        }
        d.files.push(f);
    }
    const out: TreeRow[] = [];
    const walk = (d: Dir, depth: number, prefix: string) => {
        for (const [name, dir] of [...d.dirs].sort(([a], [b]) => a.localeCompare(b))) {
            let label = name;
            let at = dir;
            while (!at.files.length && at.dirs.size === 1) {
                const [next, inner] = [...at.dirs][0]!;
                label += `/${next}`;
                at = inner;
            }
            out.push({ kind: "dir", key: `${prefix}${label}/`, name: label, depth });
            walk(at, depth + 1, `${prefix}${label}/`);
        }
        for (const f of [...d.files].sort((a, b) => a.path.localeCompare(b.path))) out.push({ kind: "file", key: f.path, name: f.path.slice(f.path.lastIndexOf("/") + 1), depth, file: f });
    };
    walk(root, 0, "");
    return out;
}

// ---- Handing work to an agent ----

export type Job = "work" | "checks" | "comments" | "conflicts";
/** What's put in the new session's message box, for the person to read and send. */
export function jobPrompt(job: Job, p: GhPull): string {
    const head = `Pull request #${p.number}: ${p.title}\n${p.url}\n\n`;
    const failed = p.checkRuns.filter((c) => c.status === "failed" || c.status === "cancelled").map((c) => `${c.group} / ${c.name}`);
    if (job === "checks") return `${head}${failed.length ? `These checks failed: ${failed.join(", ")}${(p.checks?.failed ?? 0) > failed.length ? " and others" : ""}.` : "Some of its checks failed."} Read their logs, fix the cause, and push.`;
    if (job === "comments") return `${head}Go through its unresolved review threads. Fix what's right, push, then answer and resolve each one. Tell me about any you disagree with instead of changing the code.`;
    if (job === "conflicts") return `${head}It conflicts with ${p.base}. Merge ${p.base} into it, resolve the conflicts keeping what both sides meant, check it still works, and push.`;
    return head;
}
export const issuePrompt = (i: GhIssue): string => `Issue #${i.number}: ${i.title}\n${i.url}\n\n${i.body.trim() ? `${i.body.trim().slice(0, 6000)}\n\n` : ""}`;

/** Where a label's colour sits: its hue, and how strong, so it's drawn as a tint that reads on light and dark. */
export function labelHue(hex: string): { h: number; s: number } {
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    if (!d) return { h: 0, s: 0 };
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    const l = (max + min) / 2;
    return { h: Math.round((h * 60 + 360) % 360), s: Math.round(Math.min(1, d / (1 - Math.abs(2 * l - 1) || 1)) * 100) };
}

// ---- Words ----

/** Code, links and addresses: a number in them isn't a mention of something here. */
const LEFT_ALONE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/\S+|<[^>\n]+>)/;
/** What someone wrote on GitHub, as it's shown: "#12" links to it, and a template's hidden notes are left out. */
export function githubWords(md: string, repo: string): string {
    return md.replace(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)|<!--[\s\S]*?-->/g, (_, code?: string) => code ?? "").split(LEFT_ALONE).map((part, i) => (i % 2 ? part : part.replace(/(^|[\s(,;:])#(\d{1,9})\b/g, (_, before: string, n: string) => `${before}[#${n}](https://github.com/${repo}/issues/${n})`))).join("");
}
/** The pull request or issue of this repository an address is of; `pull`: known to be one. */
export function refOf(href: string, repo: string): { number: number; pull: boolean } | undefined {
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)(?:[?#].*)?$/i.exec(href);
    return m && m[1]!.toLowerCase() === repo.toLowerCase() ? { number: Number(m[3]), pull: m[2] === "pull" } : undefined;
}
