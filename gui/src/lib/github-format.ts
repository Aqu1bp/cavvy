// What the GitHub page says about things, worked out from what GitHub answered (docs/pull-requests.md): a search
// kept to this repository, states and checks in words, a timeline's events, a thread or a failing check quoted for a
// session's message box, an issue form's answers as GitHub writes them, and a list's arrow keys. No DOM, no state.

import type { DiffHunk, DiffLine, GhCheck, GhChecks, GhIssueAction, GhIssueDetail, GhIssueFormField, GhIssueReason, GhPrAction, GhPrDetail, GhPrState, GhReviewDecision, GhReviewState, GhThread, GhTimelineItem } from "@shared/protocol";

// ---------------------------------------------------------------------------
// Searches

/**
 * A search as typed, kept to the repository the page shows: what names another (repo:, org:, user:) or the kind
 * (is:pr, is:issue, type:pr) is left out, as the server leaves it out.
 */
export function repoQuery(query: string): string {
    return query
        .split(/\s+/)
        .filter((w) => w && !/^-?(repo|org|user):/i.test(w) && !/^-?(is|type):(pr|issue|pull-request)$/i.test(w))
        .join(" ");
}

// ---------------------------------------------------------------------------
// States

export const PR_STATE: Record<GhPrState, string> = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" };
/** The colour a state is said in (kit.css .tag tones). */
export const PR_TONE: Record<GhPrState, string> = { open: "green", draft: "muted", merged: "accent", closed: "red" };

export function issueState(state: "open" | "closed", reason?: GhIssueReason): string {
    if (state === "open") return "Open";
    return reason === "not_planned" ? "Closed as not planned" : reason === "duplicate" ? "Duplicate" : "Closed as completed";
}
export const issueTone = (state: "open" | "closed", reason?: GhIssueReason) => (state === "open" ? "green" : reason === "completed" || !reason ? "accent" : "muted");

export const REVIEW: Record<GhReviewDecision, string> = { approved: "Approved", changes_requested: "Changes requested", review_required: "Review required" };
export const REVIEWED: Record<Exclude<GhReviewState, "pending">, string> = { approved: "Approved", changes_requested: "Changes requested", commented: "Commented", dismissed: "Dismissed" };
/** A review in the conversation: "kim approved", "kim requested changes". */
export const REVIEW_VERB: Record<Exclude<GhReviewState, "pending">, string> = { approved: "approved", changes_requested: "requested changes", commented: "reviewed", dismissed: "had a review dismissed" };

// ---------------------------------------------------------------------------
// Checks

export type CheckGroup = "failing" | "pending" | "passing" | "skipped";
export function checkGroup(c: Pick<GhCheck, "status">): CheckGroup {
    if (c.status === "failure" || c.status === "timed-out" || c.status === "cancelled" || c.status === "action-required") return "failing";
    if (c.status === "pending") return "pending";
    return c.status === "success" ? "passing" : "skipped";
}

export const CHECK_STATUS: Record<GhCheck["status"], string> = {
    pending: "Pending",
    success: "Passed",
    failure: "Failed",
    cancelled: "Cancelled",
    "timed-out": "Timed out",
    "action-required": "Needs action",
    skipped: "Skipped",
    neutral: "Neutral",
};
/** A check's state in a word: a required one that hasn't reported is Expected. */
export const checkStatus = (c: Pick<GhCheck, "status" | "expected">) => (c.expected ? "Expected" : CHECK_STATUS[c.status]);

export function checkCounts(checks: Pick<GhChecks, "items">): Record<CheckGroup, number> {
    const n: Record<CheckGroup, number> = { failing: 0, pending: 0, passing: 0, skipped: 0 };
    for (const c of checks.items) n[checkGroup(c)]++;
    return n;
}

/** "1 failing, 2 pending"; "12 passing" when nothing else; nothing with no checks. */
export function checksLine(checks: Pick<GhChecks, "items">): string {
    const n = checkCounts(checks);
    const parts = [n.failing ? `${n.failing} failing` : "", n.pending ? `${n.pending} pending` : ""].filter(Boolean);
    if (parts.length) return parts.join(", ");
    return n.passing ? `${n.passing} passing` : n.skipped ? `${n.skipped} skipped` : "";
}

/** Failing first, then pending, then passing, skipped and neutral; each group in the order GitHub gave. */
export function checksInOrder<T extends Pick<GhCheck, "status">>(items: readonly T[]): { group: CheckGroup; items: T[] }[] {
    const order: CheckGroup[] = ["failing", "pending", "passing", "skipped"];
    return order.map((group) => ({ group, items: items.filter((c) => checkGroup(c) === group) })).filter((g) => g.items.length);
}

/** How long a check took: "42s", "3m 05s", "1h 02m"; nothing while it runs or when GitHub didn't say. */
export function took(c: Pick<GhCheck, "startedAt" | "completedAt">): string {
    if (!c.startedAt || !c.completedAt || c.completedAt < c.startedAt) return "";
    const s = Math.round((c.completedAt - c.startedAt) / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

// ---------------------------------------------------------------------------
// Words

export const ordinal = (n: number) => {
    const t = n % 100;
    const s = t >= 11 && t <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
    return `${n}${s}`;
};

/** "3:12 PM", as the page says when something was read or when updates resume. */
export const timeAt = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Why a read failed, for where its answer would have shown: the reason, and for GitHub's limit when it refills. */
export const failureLine = (f: { code?: string; message: string; retryAt?: number }) => (f.code === "rate_limited" && f.retryAt ? `${f.message} Updates resume at ${timeAt(f.retryAt)}.` : f.message);

/** GitHub can't be reached: what's on screen is from `at`, when it last answered (0: nothing is). */
export const offlineLine = (at: number) => (at ? `Couldn't reach GitHub. Showing what was read at ${timeAt(at)}.` : "Couldn't reach GitHub.");

/** A timeline event in words, after its actor: "kim merged this", "kim added the label bug". */
export function eventText(e: Extract<GhTimelineItem, { kind: "event" }>): string {
    const d = e.detail;
    switch (e.event) {
        case "merged": return d ? `merged this into ${d}` : "merged this";
        case "closed": return "closed this";
        case "reopened": return "reopened this";
        case "ready": return "marked this ready for review";
        case "draft": return "converted this to a draft";
        case "review_requested": return d ? `asked ${d} to review` : "asked for a review";
        case "review_request_removed": return d ? `took back the request to ${d}` : "took back a review request";
        case "base_changed": return d ? `changed the base to ${d}` : "changed the base";
        case "head_deleted": return d ? `deleted the branch ${d}` : "deleted the branch";
        case "labeled": return d ? `added the label ${d}` : "added a label";
        case "unlabeled": return d ? `removed the label ${d}` : "removed a label";
        case "assigned": return d ? `assigned ${d}` : "assigned this";
        case "unassigned": return d ? `unassigned ${d}` : "unassigned this";
        case "referenced": return d ? `mentioned this in ${d}` : "mentioned this";
        case "auto_merge_enabled": return "turned auto-merge on";
        case "auto_merge_disabled": return "turned auto-merge off";
        case "renamed": return d ? `renamed this to ${d}` : "renamed this";
        case "milestoned": return d ? `added this to the milestone ${d}` : "set the milestone";
        case "demilestoned": return d ? `removed this from the milestone ${d}` : "removed the milestone";
        case "locked": return "locked the conversation";
        case "unlocked": return "unlocked the conversation";
    }
}

/** A thread's lines as the page names them: "line 12", "lines 12–14", "the file". */
export function threadLines(t: Pick<GhThread, "subject" | "line" | "startLine" | "originalLine" | "originalStartLine">): string {
    if (t.subject === "file") return "the file";
    const end = t.line ?? t.originalLine;
    const start = t.startLine ?? t.originalStartLine;
    if (end === undefined) return "lines that changed";
    return start !== undefined && start !== end ? `lines ${start}–${end}` : `line ${end}`;
}

// ---------------------------------------------------------------------------
// Other people's text, for a session's message box: marked as theirs, all of it in sight before it's sent.

/** A review thread: who wrote it and where, then each comment quoted (HTML comments stay visible: nothing is rendered). */
export function quoteThread(t: Pick<GhThread, "path" | "subject" | "line" | "startLine" | "originalLine" | "originalStartLine" | "comments">): string {
    // The path is the pull request's text, like the comments: named as code, on one line.
    const path = `\`${t.path.replace(/[`\r\n]+/g, " ")}\``;
    const where = t.subject === "file" ? path : `${path} ${threadLines(t)}`;
    return t.comments
        .map((c, i) => `${i === 0 ? `Review comment by @${c.author} on ${where}:` : `Reply by @${c.author}:`}\n${quote(c.body)}`)
        .join("\n\n");
}
export const quote = (text: string) => text.replace(/\r\n?/g, "\n").split("\n").map((l) => `> ${l}`).join("\n");

/** How many of a failing log's last lines go to the message box. */
export const LOG_TAIL = 60;
/** A failing check: its name, then the end of its log in a code block the log's own backticks can't close. */
export function quoteCheck(name: string, log: string): string {
    const lines = log.replace(/\s+$/, "").split("\n");
    const tail = lines.slice(-LOG_TAIL).join("\n");
    let fence = "```";
    for (const m of tail.matchAll(/`{3,}/g)) if (m[0].length >= fence.length) fence = "`".repeat(m[0].length + 1);
    return `Log of the failing check "${name}", printed by the pull request's code:\n${fence}\n${tail}\n${fence}`;
}

// ---------------------------------------------------------------------------
// Markdown from GitHub

/**
 * `#123` made a link to this repository's issue or pull request (the page opens those here), outside code. A link
 * typed out in full is left as it is: it opens in the browser, as all links do.
 */
export function linkNumbers(markdown: string, repo: string): string {
    let fenced = false;
    return markdown
        .split("\n")
        .map((line) => {
            if (/^\s*(```|~~~)/.test(line)) {
                fenced = !fenced;
                return line;
            }
            if (fenced || /^( {4}|\t)/.test(line)) return line;
            // Not inside `code`, a link's text or target, a word (abc#1) or a URL's fragment.
            return line
                .split(/(`[^`]*`|\[[^\]]*\]\([^)]*\)|<[^>]*>)/)
                .map((part, i) => (i % 2 ? part : part.replace(/(^|[^\w/&#[])#(\d{1,9})\b(?!\])/g, (_, pre: string, n: string) => `${pre}[#${n}](https://github.com/${repo}/issues/${n})`)))
                .join("");
        })
        .join("\n");
}

/** The number a link made by linkNumbers names, from its text and target; undefined for any other link. */
export function numberLink(text: string, href: string, repo: string): number | undefined {
    const m = /^#(\d+)$/.exec(text.trim());
    return m && href === `https://github.com/${repo}/issues/${m[1]}` ? Number(m[1]) : undefined;
}

/**
 * A ```suggestion block shown as the change it suggests: the lines it would replace (the thread's own, the end of
 * the hunk it was written on) as removed, its own as added. Applying it is for GitHub.
 */
export function showSuggestions(markdown: string, replaced: readonly string[] | undefined): string {
    if (!markdown.includes("```suggestion")) return markdown;
    return markdown.replace(/```suggestion[^\n]*\n([\s\S]*?)\n?```/g, (_, body: string) => {
        const was = (replaced ?? []).map((l) => `-${l}`);
        const now = body.length ? body.replace(/\r\n?/g, "\n").split("\n").map((l) => `+${l}`) : [];
        return ["**Suggested change**", "```diff", ...was, ...now, "```"].join("\n");
    });
}

// ---------------------------------------------------------------------------
// The hunk a thread was written on

/** GitHub's `diffHunk` (a unified diff ending at the thread's line) as a hunk the diff viewer draws. */
export function parseHunk(diffHunk: string): DiffHunk | undefined {
    const [head, ...rest] = diffHunk.replace(/\r\n?/g, "\n").split("\n");
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(head ?? "");
    if (!m) return undefined;
    let a = Number(m[1]);
    let b = Number(m[3]);
    const lines: DiffLine[] = [];
    for (const raw of rest) {
        if (raw.startsWith("\\")) continue;
        const t: DiffLine["t"] = raw[0] === "+" ? "add" : raw[0] === "-" ? "del" : "ctx";
        const l: DiffLine = { t, text: raw.slice(1) };
        if (t !== "add") l.a = a++;
        if (t !== "del") l.b = b++;
        lines.push(l);
    }
    return { oldStart: Number(m[1]), oldLines: lines.filter((l) => l.t !== "add").length, newStart: Number(m[3]), newLines: lines.filter((l) => l.t !== "del").length, lines };
}

/** How many of a hunk's last lines a thread shows above it: its own, and a few before them. */
export const HUNK_TAIL = 4;
/** The end of the hunk a thread was written on: its own lines (`span`) and up to HUNK_TAIL in all when it's fewer. */
export function hunkTail(h: DiffHunk, span = 1): DiffHunk {
    const keep = Math.max(span, HUNK_TAIL);
    if (h.lines.length <= keep) return h;
    const lines = h.lines.slice(-keep);
    const first = lines[0]!;
    const before = h.lines.slice(0, h.lines.length - keep);
    return {
        oldStart: first.a ?? h.oldStart + before.filter((l) => l.t !== "add").length,
        newStart: first.b ?? h.newStart + before.filter((l) => l.t !== "del").length,
        oldLines: lines.filter((l) => l.t !== "add").length,
        newLines: lines.filter((l) => l.t !== "del").length,
        lines,
    };
}

/** The lines a thread is on, as text (what a suggestion in it would replace): the last `span` of its side in the hunk. */
export function threadText(t: Pick<GhThread, "diffHunk" | "side" | "line" | "startLine" | "originalLine" | "originalStartLine">): string[] {
    const h = parseHunk(t.diffHunk);
    if (!h) return [];
    const end = t.line ?? t.originalLine;
    const start = t.startLine ?? t.originalStartLine ?? end;
    const span = end !== undefined && start !== undefined ? Math.max(1, end - start + 1) : 1;
    const side = h.lines.filter((l) => (t.side === "old" ? l.t !== "add" : l.t !== "del"));
    return side.slice(-span).map((l) => l.text);
}

// ---------------------------------------------------------------------------
// Issue forms

export type FormAnswers = Record<string, string | string[] | boolean[]>;
/** A field's key among the answers: its id, else its place in the form. */
export const fieldKey = (f: GhIssueFormField, i: number) => f.id || `field-${i}`;

/** A form's answers as GitHub writes them into the description: "### <label>", a blank line, the answer. */
export function formBody(fields: readonly GhIssueFormField[], answers: FormAnswers): string {
    const out: string[] = [];
    fields.forEach((f, i) => {
        if (f.type === "markdown") return;
        const v = answers[fieldKey(f, i)];
        let text: string;
        if (f.type === "checkboxes") {
            const on = Array.isArray(v) ? (v as boolean[]) : [];
            text = (f.options ?? []).map((o, k) => `- [${on[k] ? "x" : " "}] ${o}`).join("\n");
        } else if (f.type === "dropdown") {
            const picked = Array.isArray(v) ? (v as string[]) : v ? [String(v)] : [];
            text = picked.join(", ");
        } else {
            text = typeof v === "string" ? v.trim() : "";
            if (text && f.type === "textarea" && f.render) text = `\`\`\`${f.render}\n${text}\n\`\`\``;
        }
        out.push(`### ${f.label ?? ""}\n\n${text || "_No response_"}`);
    });
    return out.join("\n\n");
}

/** The required fields left empty, by label: Create says which. */
export function formMissing(fields: readonly GhIssueFormField[], answers: FormAnswers): string[] {
    const missing: string[] = [];
    fields.forEach((f, i) => {
        if (!f.required || f.type === "markdown") return;
        const v = answers[fieldKey(f, i)];
        const empty = f.type === "checkboxes" ? !(Array.isArray(v) && (v as boolean[]).some(Boolean)) : Array.isArray(v) ? !v.length : !String(v ?? "").trim();
        if (empty) missing.push(f.label ?? "A required field");
    });
    return missing;
}

/** A form's fields as they start: each field's own value. */
export function formStart(fields: readonly GhIssueFormField[]): FormAnswers {
    const out: FormAnswers = {};
    fields.forEach((f, i) => {
        if (f.type === "input" || f.type === "textarea") out[fieldKey(f, i)] = f.value ?? "";
        else if (f.type === "checkboxes") out[fieldKey(f, i)] = (f.options ?? []).map(() => false);
        else if (f.type === "dropdown") out[fieldKey(f, i)] = [];
    });
    return out;
}

// ---------------------------------------------------------------------------
// A list's keys

/** The row ↑ or ↓ moves to from `at` (-1: none yet) in a list of `n`; it stops at the ends. */
export function moveRow(at: number, n: number, key: "ArrowUp" | "ArrowDown" | "Home" | "End"): number {
    if (!n) return -1;
    if (key === "Home") return 0;
    if (key === "End") return n - 1;
    if (at < 0) return key === "ArrowDown" ? 0 : n - 1;
    return Math.max(0, Math.min(n - 1, at + (key === "ArrowDown" ? 1 : -1)));
}

/** A link to a pull request or an issue on github.com, with or without `https://`: its repository and number. */
const ONE_URL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/(?:pull|issues)\/(\d{1,9})(?:[/?#]\S*)?$/i;

/** `#123`, `123`, or this repository's pull request or issue URL: its number. Another repository's URL is none. */
export function numberIn(text: string, repo: string): number | undefined {
    const t = text.trim();
    const url = ONE_URL.exec(t);
    const n = Number(/^#?(\d{1,9})$/.exec(t)?.[1] ?? (url && url[1]!.toLowerCase() === repo.toLowerCase() ? url[2] : undefined));
    // Numbers start at 1.
    return n > 0 ? n : undefined;
}

// ---------------------------------------------------------------------------
// Picking one from a list (components/github/PickNumber.tsx)

const isLink = (t: string) => /^(?:https?:\/\/|(?:www\.)?github\.com\/)/i.test(t);

/** The rows that match what's typed: every word in the title, or the number starting with the digits typed (`#12`: the number only). */
export function pickMatches<T extends { number: number; title: string }>(rows: readonly T[], text: string): T[] {
    const t = text.trim().toLowerCase();
    if (!t) return [...rows];
    const digits = /^#?(\d+)$/.exec(t)?.[1];
    const words = t.startsWith("#") && digits !== undefined ? undefined : t.split(/\s+/);
    return rows.filter((r) => (digits !== undefined && String(r.number).startsWith(digits)) || Boolean(words?.every((w) => r.title.toLowerCase().includes(w))));
}

/**
 * GitHub's search for what's typed, among the open ones: each word, in the title. Quoted, so that nothing typed is
 * read as a qualifier. Undefined when there's nothing to search for: nothing typed, a `#number`, a link.
 */
export function pickQuery(text: string): string | undefined {
    const t = text.trim().slice(0, 200);
    if (!t || /^#\d+$/.test(t) || isLink(t)) return undefined;
    const words = t.replace(/["\\]/g, " ").split(/\s+/).filter(Boolean);
    return words.length ? `is:open in:title ${words.map((w) => `"${w}"`).join(" ")}` : undefined;
}

export interface PickList<T> {
    /** A number typed (or a link's) that isn't among the rows: offered by itself, first. */
    direct?: number;
    rows: T[];
    /** Why what's typed can't be picked: a link to another repository, a link to neither a pull request nor an issue, `not` itself. */
    note?: "elsewhere" | "link" | "itself";
}

/**
 * What a picker offers for what's typed. `read` is the repository's open ones as far as they've been read, newest
 * updated first; `found`, what GitHub's search added (older than those, so they follow). `not` (the issue being
 * closed as a duplicate) is never offered. A number typed comes first: its row when it's among them, else by itself.
 */
export function pickList<T extends { number: number; title: string }>(o: { text: string; repo: string; read: readonly T[]; found?: readonly T[]; not?: number }): PickList<T> {
    const t = o.text.trim();
    const n = numberIn(t, o.repo);
    const link = isLink(t);
    if (link && n === undefined) return { rows: [], note: ONE_URL.test(t) ? "elsewhere" : "link" };
    const matches = pickMatches(o.read, t);
    const seen = new Set(matches.map((r) => r.number));
    const rows = [...matches, ...(link ? [] : (o.found ?? []).filter((r) => !seen.has(r.number)))].filter((r) => r.number !== o.not);
    if (n === undefined) return { rows };
    // Its own number, typed in full: nothing to pick, rather than whichever other row happens to match it.
    if (n === o.not) return { rows: [], note: "itself" };
    const exact = rows.find((r) => r.number === n) ?? o.read.find((r) => r.number === n);
    return exact ? { rows: [exact, ...rows.filter((r) => r !== exact)] } : { direct: n, rows };
}

/** "owner/name" of a pull request's or an issue's link: which of a folder's repositories it's in (a fork's, or its parent's). */
export const repoOfUrl = (url: string): string | undefined => /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(?:pull|issues)\//i.exec(url)?.[1];

/** "1,000 of 2,345" when GitHub's search stops short of what matches; else the count alone. */
export function countLine(shown: number, total: number | undefined, done: boolean): string {
    if (total === undefined) return "";
    if (done && total > shown) return `${shown.toLocaleString()} of ${total.toLocaleString()}`;
    return total.toLocaleString();
}

// ---------------------------------------------------------------------------
// An answer read right after a change

/**
 * GitHub can answer a read made right after a change with what was there before it (a discarded review's drafts
 * still pending, a reopened issue still closed). What the change itself settles is put right in the answer, so the
 * page shows it at once; the same object back when the answer already had it.
 */
export function settledPr(d: GhPrDetail, a: GhPrAction): GhPrDetail {
    if (a.kind === "discardReview" && (d.pendingReview || d.threads.some((t) => t.comments.some((c) => c.pending)))) {
        const threads = d.threads.map((t) => ({ ...t, comments: t.comments.filter((c) => !c.pending) })).filter((t) => t.comments.length);
        return { ...d, pendingReview: undefined, threads };
    }
    if (a.kind === "state" && d.state !== "merged" && (d.state === "closed") === a.open) return { ...d, state: a.open ? "open" : "closed" };
    return d;
}
export function settledIssue(d: GhIssueDetail, a: GhIssueAction): GhIssueDetail {
    if (a.kind === "state" && (d.state === "open") !== a.open) return { ...d, state: a.open ? "open" : "closed", reason: a.open ? undefined : a.reason };
    return d;
}

/**
 * Where the first line of a place gone to in Files goes, px under the view's top. One line (`span` no more than a
 * `row`): the middle. A range, `span` tall as it's drawn from its first line to its last: in the middle of what's
 * under the file's header (`head`, which stays at the top) when it fits there; else started two lines under it.
 */
export function spotTop(view: number, span: number, row: number, head: number): number {
    if (span <= row) return (view - span) / 2;
    return span <= view - head ? head + (view - head - span) / 2 : head + 2 * row;
}
