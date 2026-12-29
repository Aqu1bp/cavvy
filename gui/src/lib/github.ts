// What the Pull requests and Issues screens work out from what GitHub said (components/github): how a list is grouped,
// where a comment sits in a diff, when each check ran, and what an agent is asked. Pure, so it's tested without a page.
import type { DiffLine, FileDiff, GhAction, GhCheck, GhCheckCounts, GhDraftComment, GhEvent, GhFile, GhIssue, GhIssueRow, GhMergeMethod, GhPull, GhPullRow, GhPullState, GhReviewState, GhThread } from "@shared/protocol";
import { stackOf } from "../../../src/server/github/stack";
import { plural } from "./format";
import { AROUND, buildComment, lineRef, linesPhrase, locate, type ReviewComment } from "../../../src/transcript/review-comments";

// ---- Lists ----

export const PULL_WORDS: Record<GhPullState, string> = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" };
export const ISSUE_WORDS: Record<GhIssueRow["state"], string> = { open: "Open", done: "Done", dropped: "Not planned" };
export const REVIEW_WORDS: Record<GhReviewState, string> = { approved: "Approved", changes: "Changes requested", commented: "Commented", dismissed: "Dismissed", pending: "Not submitted" };
export const canTriage = (of: GhPull | GhIssue) => of.about.canWrite;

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

export const isPull = (d: GhPull | GhIssue | undefined): d is GhPull => d !== undefined && "headOid" in d;
export const repoAt = (url: string | undefined) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(url ?? "")?.[1] ?? "";
/** An explicit link can name a different repository's pull request with the same number. */
export const otherPull = (url: string, data: GhPull | GhIssue | undefined, code?: string) => data ? data.url.toLowerCase() !== url.toLowerCase() : code === "not_found";

// ---- Checks ----

export const checksTotal = (c: GhCheckCounts) => c.passed + c.failed + c.pending;
/** How soon (ms) what GitHub is still at is read again. Its checks come some seconds after a push: none yet may be too early. */
export function readIn(d: GhPull, now: number): number | undefined {
    if ((d.state === "open" || d.state === "draft") && !(d.checks && checksTotal(d.checks)) && now - d.updatedAt < 60_000) return 8000;
    return d.checks?.pending || d.merge.status === "queued" || (d.merge.auto && d.state === "open") ? 20_000 : undefined;
}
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

// ---- Merging ----

export const METHODS: Record<GhMergeMethod, { does: string; name: string }> = {
    squash: { does: "Squash and merge", name: "Squash into one commit" },
    merge: { does: "Merge", name: "Merge commit" },
    rebase: { does: "Rebase and merge", name: "Rebase onto the base" },
};
const names = (all: string[]) => (all.length > 2 ? `${all.slice(0, 2).join(", ")} and ${all.length - 2} more` : all.join(" and "));

/** Whether a pull request can merge and what stands in the way, in words; `picked`: the way of merging chosen by hand. */
export function mergeFacts(v: GhPull, picked?: GhMergeMethod) {
    const m = v.merge;
    const live = v.state === "open" || v.state === "draft";
    const ready = m.status === "ready";
    /** GitHub lets it in, though a check that isn't required failed. */
    const failing = (v.checks?.failed ?? 0) > 0;
    /** One asked again still stands against it until they answer. */
    const against = v.reviewers.filter((r) => r.state === "changes").map((r) => r.login);
    const approved = v.reviewers.filter((r) => r.state === "approved" && !r.asked).map((r) => r.login);
    const waiting = v.reviewers.filter((r) => r.asked).map((r) => r.login);
    const threads = v.threads.filter((t) => !t.resolved).length;
    /** It could be merged, and something says not to. */
    const held = failing || against.length > 0;
    /** Merged by GitHub later: the branch can't be deleted from here then. */
    const later = Boolean(m.queue) || (!ready && Boolean(m.canAuto));
    const title = () => {
        if (v.state === "merged") return "Merged";
        if (v.state === "closed") return "Closed";
        if (v.state === "draft") return "Still a draft";
        if (m.status === "queued") return "In the merge queue";
        if (m.auto) return "Merges when ready";
        if (ready && failing) return "Checks failed";
        if (ready && held) return "Changes requested";
        return { ready: "Ready to merge", blocked: "Not ready to merge", conflicts: "Has conflicts", behind: "Behind its base", draft: "Still a draft", checking: "Checking…", queued: "" }[m.status];
    };
    return {
        live, ready, held, later,
        how: picked && v.about.methods.includes(picked) ? picked : v.about.method,
        canDelete: !v.fork && v.about.canWrite && !v.about.deletesBranch,
        /** An admin can merge it past the rules. */
        past: Boolean(m.admin) && !ready && m.status !== "conflicts",
        tone: v.state === "merged" ? "merged" : v.state === "closed" ? "closed" : v.state === "draft" ? "draft" : m.status === "conflicts" || held ? "stopped" : ready || m.status === "queued" ? "ready" : "waiting",
        title: title(),
        checks: v.checks && checksTotal(v.checks) ? checkWords(v.checks) : undefined,
        missing: m.missing && `Waiting for ${m.missing.length > 3 ? `${m.missing.length} required checks` : m.missing.join(", ")}`,
        against: against.length ? `${names(against)} asked for changes` : undefined,
        approved: approved.length ? `Approved by ${names(approved)}` : undefined,
        waiting: waiting.length ? `Waiting for ${names(waiting)}` : !against.length && v.decision === "required" ? "Needs a review" : undefined,
        threads: threads ? plural(threads, "open thread") : undefined,
        base: m.status === "conflicts" ? ("conflicts" as const) : m.canUpdate ? ("behind" as const) : ready ? ("clear" as const) : undefined,
    };
}
/** What's asked before a merge. */
export const mergeAsk = (a: { admin?: true; base: string; method: GhMergeMethod }, queue?: boolean) => (a.admin ? "Merge past the requirements?" : queue ? `Add to ${a.base}'s merge queue?` : `${METHODS[a.method].does} into ${a.base}?`);

// ---- What was said and done ----

export const EVENT_WORDS: Record<Extract<GhEvent, { t: "event" }>["what"], string> = {
    merged: "merged this into", closed: "closed this", reopened: "reopened this", ready: "marked this ready for review", draft: "turned this into a draft", pushed: "force-pushed", renamed: "renamed this to",
    "auto-merge": "turned on auto-merge", "auto-merge-off": "turned off auto-merge", asked: "asked for a review from",
};
export const reviewed = (state: Extract<GhEvent, { t: "review" }>["state"]) => (state === "approved" ? "approved" : state === "changes" ? "asked for changes" : state === "dismissed" ? "reviewed (dismissed)" : "reviewed");
export type TimelineRow = { key: string; kind: "commits"; commits: Extract<GhEvent, { t: "commit" }>[] } | { key: string; kind: "one"; event: Exclude<GhEvent, { t: "commit" }> };
/** From first to last, commits in a row together. */
export function timelineRows(events: readonly GhEvent[]): TimelineRow[] {
    const out: TimelineRow[] = [];
    for (const e of events) {
        const last = out.at(-1);
        if (e.t !== "commit") out.push({ key: e.id, kind: "one", event: e });
        else if (last?.kind === "commits") last.commits.push(e);
        else out.push({ key: e.id, kind: "commits", commits: [e] });
    }
    return out;
}
/** Threads whose review isn't among these events (older, or a lone comment's). */
export function looseThreads(events: readonly GhEvent[], threads: readonly GhThread[]): GhThread[] {
    const shown = new Set(events.filter((e) => e.t === "review").map((e) => e.id));
    return threads.filter((t) => !t.review || !shown.has(t.review));
}

/** What was just said, shown from GitHub's yes until it's read again: `d` changes. The ids stand in until then. */
export function landed(d: GhPull | GhIssue, a: GhAction, at: number): void {
    const threads = "threads" in d ? d.threads : [];
    const id = `sent:${at}`;
    const mine = (n: number, body: string) => ({ id: `${id}:${n}`, author: { login: d.about.me }, body, at });
    if (a.do === "comment") d.events.push({ t: "comment", ...mine(0, a.body) });
    else if (a.do === "reply") threads.find((t) => t.comments[0]?.databaseId === a.comment)?.comments.push(mine(0, a.body));
    else if (a.do === "edit-comment") {
        const c = [...d.events, ...threads.flatMap((t) => t.comments)].find((x) => x.id === a.comment);
        if (c && "body" in c) c.body = a.body;
    } else if (a.do === "edit") {
        if (a.title !== undefined) d.title = a.title;
        if (a.body !== undefined) d.body = a.body;
    } else if (a.do === "review" && "threads" in d) {
        d.events.push({ t: "review", id, author: { login: d.about.me }, state: a.verdict === "approve" ? "approved" : a.verdict === "changes" ? "changes" : "commented", body: a.body, at });
        a.comments.forEach((c, i) => d.threads.push({ id: `${id}:t${i}`, path: c.path, line: c.line, startLine: c.startLine, side: c.side, resolved: false, outdated: false, canResolve: false, comments: [mine(i, c.body)], review: id }));
    }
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
/** What goes with a review's text. */
export const reviewWords = (p: { comments: readonly unknown[]; moved: number }) => [p.comments.length && `With ${plural(p.comments.length, "comment")} on lines`, p.moved && `${plural(p.moved, "comment")} on changed lines ${p.moved === 1 ? "goes" : "go"} in the text`].filter(Boolean).join(". ");
/** What a review sends: its comments by line, and in its text those whose lines have changed, so none is lost. */
export function reviewParts(drafts: readonly ReviewComment[], files: readonly GhFile[], body: string) {
    const comments: GhDraftComment[] = [];
    const moved: string[] = [];
    const unplaced: { id: string; label: string; text: string }[] = [];
    for (const c of drafts) {
        const d = draftOf(c, files.find((f) => f.path === c.path));
        if (d) comments.push(d);
        else {
            moved.push(`\`${c.path}\`: ${c.text}`);
            unplaced.push({ id: c.id, label: `${c.path}, ${linesPhrase(c)}`, text: c.text });
        }
    }
    return { comments, body: [body.trim(), ...moved].filter(Boolean).join("\n\n"), moved: moved.length, unplaced };
}

// ---- Files ----

/** A guide step can show just part of a file. Keep the original line numbers for comments. */
export function guideFile(file: GhFile, hunks?: readonly number[]): GhFile {
    if (!hunks) return file;
    return { ...file, hunks: hunks.map((i) => file.hunks[i]).filter((h) => h !== undefined) };
}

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

/** Resolving a thread only changes its file's badge. Reading resolved while indexing would remount
 * every thread in the diff, including any reply or edit in progress. */
class FileReview {
    threads: GhThread[] = [];
    drafts: ReviewComment[] = [];
    get count() {
        return this.threads.reduce((n, t) => t.resolved ? n : n + 1, this.drafts.length);
    }
}

const sameRows = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((row, i) => row === b[i]);
/** These are store objects. The card still follows edits and resolution on each one. */
export function sameFileReview(a: FileReview | undefined, b: FileReview | undefined) {
    return a === b || (!!a && !!b && sameRows(a.threads, b.threads) && sameRows(a.drafts, b.drafts));
}

export function reviewsByPath(threads: readonly GhThread[], drafts: readonly ReviewComment[]) {
    const by = new Map<string, FileReview>();
    function file(path: string) {
        let row = by.get(path);
        if (!row) by.set(path, row = new FileReview());
        return row;
    }
    for (const thread of threads) file(thread.path).threads.push(thread);
    for (const draft of drafts) file(draft.path).drafts.push(draft);
    return by;
}
