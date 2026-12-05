// The agent's GitHub tools: read, comment on, review, update and merge pull requests, and read, open, comment on and
// update issues (docs/pull-requests.md, "Agent tools"). Names, inputs and permission classes are the contract's
// (src/github/tool-contract.ts); everything reaches GitHub through GitHubApi, as the user's gh account.
//
// What keeps them safe, besides src/permissions/checker.ts:
// - Writes go only to the folder's own repositories (GhContext.repos). The target is worked out once, in validate
//   (before the permission check, in every mode), and the call runs against that same target: a URL naming another
//   repository, or a thread of another pull request, is refused whatever the mode.
// - The permission prompt shows what goes out (repository and number, text, lines, verdict, merge method, head), and
//   the approved call does exactly that: a merge approved for one head is refused once the pull request moved on.
// - Text going out is redacted; text coming in (descriptions, comments, logs, diffs) is fenced with untrusted().

import { githubApi } from "../github/api";
import { GITHUB_TOOLS, githubCallMatches, type GithubToolName, type GithubToolSpec } from "../github/tool-contract";
import type { GhCheck, GhContext, GhError, GhErrorCode, GhIssueAction, GhIssueDetail, GhIssueListPage, GhIssueSummary, GhPrListPage, GhPrSummary, GhMergeMethod, GhPrAction, GhPrDetail, GhPrFile, GhThread, GhTimelineItem, GitHubApi } from "../github/types";
import type { ServerTool, ServerToolResult } from "../mcp/server";
import { redact } from "../util/redact";
import { untrusted, UNTRUSTED_NOTE } from "../util/untrusted";
import type { Tool, ToolContext, ToolDisplay, ToolResult } from "./types";

/** What the tools reach GitHub with; tests swap in a fake. */
export const githubToolDeps: { api: () => GitHubApi } = {
    api: () => (real ??= githubApi()),
};
let real: GitHubApi | undefined;

const SPECS: Record<string, GithubToolSpec> = Object.fromEntries(GITHUB_TOOLS.map((t) => [t.name, t as GithubToolSpec]));

/** Each writing tool's permission prompt heading. */
export const GITHUB_TOOL_HEADINGS: Record<string, string> = Object.fromEntries(GITHUB_TOOLS.flatMap((t) => ("heading" in t && t.heading ? [[t.name, t.heading]] : [])));

export const OTHER_REPO = "Only this folder's repositories can be changed from here.";

const fail = (content: string): ToolResult => ({ content, isError: true });
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Someone else's short text (a branch, a check's or a label's name) on one line of ours: no line breaks, no tags, capped. */
const one = (s: string | undefined, max = 120) => {
    const t = String(s ?? "").replace(/[\r\n\t<>]+/g, " ").replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
/** Someone else's long text, capped, for a fence. */
const cap = (s: string | undefined, max: number) => {
    const t = String(s ?? "");
    return t.length > max ? `${t.slice(0, max)}\n… (${t.length - max} more characters)` : t;
};
const when = (ms: number | undefined) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "");

// ---------------------------------------------------------------------------
// Where a call goes

/** A call's pull request or issue, as `pr`/`issue` names it: `repo` set by a URL. */
export function parseGithubRef(ref: unknown, kind: "pr" | "issue"): { repo?: string; number: number } | undefined {
    if (typeof ref === "number") return Number.isSafeInteger(ref) && ref > 0 ? { number: ref } : undefined;
    if (typeof ref !== "string") return undefined;
    const s = ref.trim();
    const n = /^#?(\d{1,9})$/.exec(s);
    if (n) return Number(n[1]) > 0 ? { number: Number(n[1]) } : undefined;
    const path = kind === "pr" ? "pull" : "(?:issues|pull)";
    const u = new RegExp(`^(?:https?://)?(?:www\\.)?github\\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/${path}/(\\d{1,9})(?:[/?#].*)?$`, "i").exec(s);
    if (!u || [".", ".."].includes(u[1]!) || [".", ".."].includes(u[2]!) || Number(u[3]) <= 0) return undefined;
    return { repo: `${u[1]}/${u[2]!.replace(/\.git$/i, "")}`, number: Number(u[3]) };
}

/** Where a call goes: the repository (and the number, for one pull request or issue). */
export interface GithubWhere {
    repo: string;
    number?: number;
    /** One of the folder's own repositories (GhContext.repos): only those can be written to. */
    own: boolean;
    /** GitHub says it's private. Unknown counts as public. */
    private: boolean;
}

/** The target each writing call was resolved to (validate), by its input: what the checker reads and the call runs against. */
const targets = new WeakMap<object, GithubWhere>();

/** What the checker needs of a GitHub call: where it goes, if that's been worked out (undefined: unknown, treated as public). */
export function githubCallTarget(input: unknown): GithubWhere | undefined {
    return input && typeof input === "object" ? targets.get(input) : undefined;
}

/** gh's answers that many calls in a row need (the folder's repositories, its branch's pull request), for a few seconds. */
const CACHE_MS = 10_000;
const cache = new Map<string, { at: number; value: Promise<unknown> }>();
function cached<T>(key: string, make: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as Promise<T>;
    const value = make();
    cache.set(key, { at: Date.now(), value });
    // A failure isn't kept: the next call asks again (after a sign-in, say).
    value.catch(() => cache.get(key)?.value === value && cache.delete(key));
    if (cache.size > 50) for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_MS) cache.delete(k);
    return value;
}

/** Forgets what was read of GitHub (tests). */
export function forgetGithubCache(): void {
    cache.clear();
}

const context = (cwd: string, signal?: AbortSignal) => cached(`context\0${cwd}`, () => githubToolDeps.api().context(cwd, signal));
const branchPr = (cwd: string, signal?: AbortSignal) => cached(`branch\0${cwd}`, () => githubToolDeps.api().prForBranch(cwd, signal));

function ownRepo(ctx: GhContext | undefined, repo: string) {
    return ctx?.repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase());
}

/**
 * Works out where a call goes. `kind`: "pr" (`pr`, omitted: the branch's), "issue" (`issue`), or "repo" (the
 * folder's own, for a new issue or a search). Returns what the model is told when it can't.
 */
async function resolveWhere(kind: "pr" | "issue" | "repo", ref: unknown, cwd: string, signal: AbortSignal | undefined, writes: boolean): Promise<GithubWhere | string> {
    const given = ref !== undefined && ref !== null && ref !== "";
    const parsed = kind === "repo" ? undefined : parseGithubRef(ref, kind);
    if (given && !parsed) return kind === "pr" ? `Not a pull request: ${one(String(ref), 100)}. Pass its number or its github.com URL.` : `Not an issue: ${one(String(ref), 100)}. Pass its number or its github.com URL.`;
    let gh: GhContext | undefined;
    try {
        gh = await context(cwd, signal);
    } catch (e) {
        // Reading a repository a URL names needs nothing of the folder.
        if (!(parsed?.repo && !writes)) throw e;
    }
    let repo: string;
    let number = parsed?.number;
    if (parsed?.repo) repo = ownRepo(gh, parsed.repo)?.repo ?? parsed.repo;
    else if (kind === "pr" && !parsed) {
        const mine = await branchPr(cwd, signal);
        if (!mine) return "This branch has no open pull request. Pass a number or URL.";
        repo = ownRepo(gh, mine.repo)?.repo ?? mine.repo;
        number = mine.number;
    } else repo = gh!.repo;
    const own = ownRepo(gh, repo);
    if (writes && !own) return OTHER_REPO;
    return { repo, ...(number !== undefined ? { number } : {}), own: Boolean(own), private: own?.private === true };
}

/** A failure from GitHub (or from working out where to go), as the model is told it. */
function ghMessage(e: unknown): string {
    const err = e as Partial<GhError>;
    const text = redact(err instanceof Error ? err.message : String(e));
    if (err?.code === "rate_limited" && err.retryAt) return `${text} (GitHub's limit resets at ${new Date(err.retryAt).toISOString().slice(11, 16)} UTC)`;
    if (err?.code === "sso" && err.url) return `${text} The user can authorize it at ${err.url}`;
    return text;
}

/**
 * Runs `f`; if GitHub is signed out, asks the user to sign in (the sign-in card) and runs it once more. A string is
 * what the model is told when it fails.
 */
async function withSignIn<T>(ctx: ToolContext, f: () => Promise<T>): Promise<T | Failed> {
    const failure = (e: unknown): Failed => ({ failed: ghMessage(e), ...((e as GhError)?.code ? { code: (e as GhError).code } : {}) });
    try {
        return await f();
    } catch (e) {
        if ((e as GhError)?.code !== "sign_in") return failure(e);
        if (!ctx.ui.requestSignIn) return { failed: `${ghMessage(e)} No one is here to sign in (non-interactive session): the user has to run \`gh auth login\` themselves.` };
        const r = await ctx.ui.requestSignIn({ targets: [{ target: "gh" }], tool: ctx.signInTool ?? "RequestSignIn" }, ctx.signal);
        if (!r.signedIn) return { failed: r.text };
        forgetGithubCache();
        try {
            return await f();
        } catch (again) {
            return failure(again);
        }
    }
}
/** What the model is told when a call to GitHub failed, and GitHub's reason (GhErrorCode) when there is one. */
interface Failed {
    failed: string;
    code?: GhErrorCode;
}
const failed = (r: unknown): r is Failed => Boolean(r && typeof r === "object" && "failed" in r && typeof (r as { failed: unknown }).failed === "string" && Object.keys(r).every((k) => k === "failed" || k === "code"));

/** The call's target: as validate worked it out (the same object runs), else worked out now. Writes only to the folder's own. */
async function whereFor(spec: GithubToolSpec, kind: "pr" | "issue" | "repo", ref: unknown, input: object, ctx: ToolContext): Promise<GithubWhere | Failed> {
    const known = targets.get(input);
    if (known) return spec.writes && !known.own ? { failed: OTHER_REPO } : known;
    const r = await withSignIn(ctx, () => resolveWhere(kind, ref, ctx.state.cwd, ctx.signal, spec.writes));
    if (failed(r)) return r;
    if (typeof r === "string") return { failed: r };
    if (spec.writes) targets.set(input, r);
    return r;
}

const label = (w: GithubWhere) => `${w.repo}${w.number !== undefined ? `#${w.number}` : ""}`;

// ---------------------------------------------------------------------------
// What the model reads

function checkLine(c: GhCheck): string {
    return `- ${c.status}: ${one(c.name)}${c.workflow ? ` (${one(c.workflow, 60)})` : ""}${c.required ? ", required" : ""} [${one(c.id, 80)}]${c.hasLog ? "" : c.url ? " (no log here; see its page)" : ""}`;
}

function timelineText(pr: { number: number }, items: GhTimelineItem[], more?: boolean): string[] {
    const out: string[] = [];
    if (more) out.push("(earlier items not read)");
    // The most recent 60: an agent needs the latest, and the result stays readable.
    const shown = items.slice(-60);
    if (items.length > shown.length) out.push(`(${items.length - shown.length} earlier items left out)`);
    for (const it of shown) {
        if (it.kind === "comment") out.push(`Comment ${it.id} by ${it.author}, ${when(it.at)}:`, untrusted(`comment by ${it.author} on #${pr.number}`, cap(it.body, 6000)));
        else if (it.kind === "review") out.push(`Review by ${it.author}: ${it.state}, ${when(it.at)}${it.threads.length ? ` (${plural(it.threads.length, "line comment thread")})` : ""}${it.body.trim() ? ":" : ""}`, ...(it.body.trim() ? [untrusted(`review by ${it.author} on #${pr.number}`, cap(it.body, 6000))] : []));
        else if (it.kind === "commits") out.push(`${plural(it.commits.length, "commit")} pushed: ${it.commits.slice(-5).map((c) => c.sha.slice(0, 7)).join(", ")}`);
        else if (it.kind === "force_push") out.push(`Force-pushed by ${it.actor}, ${when(it.at)}`);
        // What an event was about (a new title, a label, a branch) is someone's words: fenced.
        else out.push(`${it.actor} ${it.event.replaceAll("_", " ")}, ${when(it.at)}${it.detail ? ":" : ""}`, ...(it.detail ? [untrusted(`what ${it.actor} ${it.event.replaceAll("_", " ")} on #${pr.number}`, cap(it.detail, 500))] : []));
    }
    return out;
}

function threadText(pr: { number: number }, t: GhThread): string[] {
    const where = `${one(t.path, 200)}${t.line ? `:${t.startLine && t.startLine !== t.line ? `${t.startLine}-` : ""}${t.line}` : t.originalLine ? `:${t.originalLine} (originally)` : ""}${t.side === "old" ? " (old side)" : ""}`;
    const state = [t.resolved ? "resolved" : "unresolved", t.outdated ? "outdated" : ""].filter(Boolean).join(", ");
    // Its file's name too is the pull request author's: inside the fence, with the comments.
    const comments = t.comments.map((c) => `${c.pending ? "(pending) " : ""}${c.author}:\n${cap(c.body, 4000)}`);
    return [`Thread ${t.id}, ${state}:`, untrusted(`review thread on #${pr.number}`, [`On ${where}`, ...comments, ...(t.more ? [`(${t.more} more comments not read)`] : [])].join("\n\n"))];
}

function prSummary(pr: GhPrDetail): string[] {
    // Branch and label names are their authors' words: fenced with the title.
    const names = [`Head branch: ${pr.head.ref}${pr.head.fork && pr.head.repo ? ` (from ${pr.head.repo})` : ""}`, `Base branch: ${pr.base.ref}`, ...(pr.labels.length ? [`Labels: ${pr.labels.map((l) => l.name).join(", ")}`] : [])];
    const reviewers = pr.reviewers.map((r) => `${r.actor.login}${r.requested ? " (requested)" : r.state ? ` (${r.state})` : ""}`);
    const m = pr.merge;
    const out = [
        `${pr.repo}#${pr.number}: ${pr.state}, by ${pr.author}, opened ${when(pr.createdAt)} · ${pr.url}`,
        `Head at ${pr.head.sha.slice(0, 10)} · ${plural(pr.changedFiles, "file")}, +${pr.additions} −${pr.deletions} · ${plural(pr.commits, "commit")}`,
        `Review: ${pr.review ?? "none required"} · Checks: ${pr.checks.rollup}${reviewers.length ? ` · Reviewers: ${reviewers.join(", ")}` : ""}`,
        `Merge: ${m.status}${m.blockers.length ? ` (blocked: ${m.blockers.join(", ")})` : ""} · methods ${m.methods.join(", ") || "none"}${m.defaultMethod ? `, default ${m.defaultMethod}` : ""}${m.autoMerge ? ` · auto-merge on (${m.autoMerge.method}, by ${m.autoMerge.by})` : ""}${m.queue ? " · merge queue" : ""}`,
    ];
    out.push(untrusted(`branch and label names on #${pr.number}`, names.join("\n")));
    if (pr.assignees.length) out.push(`Assignees: ${pr.assignees.map((a) => a.login).join(", ")}`);
    if (pr.closes.length) out.push(`Closes: ${pr.closes.map((i) => `#${i.number}`).join(", ")}`);
    if (pr.locked) out.push("The conversation is locked.");
    if (pr.pendingReview) out.push(`The user has a review in progress (not submitted): ${plural(pr.pendingReview.comments, "comment")}.`);
    out.push(untrusted(`title and description by ${pr.author} on #${pr.number}`, `${pr.title}\n\n${cap(pr.body, 20000)}`.trimEnd()));
    return out;
}

function diffText(pr: { number: number }, files: GhPrFile[], budget: number): { text: string[]; left: string[] } {
    const text: string[] = [];
    const left: string[] = [];
    let used = 0;
    for (const f of files) {
        const head = `${f.status} ${one(f.path, 300)}${f.from ? ` (from ${one(f.from, 300)})` : ""}, +${f.added} −${f.removed}${f.note ? ` (${one(f.note, 100)})` : ""}`;
        if (!f.hunks.length || used > budget) {
            if (f.deferred || used > budget) left.push(f.path);
            else text.push(untrusted(`a file in #${pr.number}`, head));
            continue;
        }
        const lines: string[] = [];
        for (const h of f.hunks) {
            lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
            for (const l of h.lines) lines.push(`${l.t === "add" ? "+" : l.t === "del" ? "-" : " "}${l.text}`);
        }
        const body = lines.join("\n");
        used += body.length;
        text.push(untrusted(`diff on #${pr.number}`, `${head}\n${body}`));
    }
    return { text, left };
}

function issueText(issue: GhIssueDetail): string[] {
    const out = [
        `${issue.repo}#${issue.number}: ${issue.state}${issue.reason ? ` (${issue.reason.replace("_", " ")})` : ""}, by ${issue.author}, opened ${when(issue.createdAt)} · ${issue.url}`,
    ];
    const names = [...(issue.labels.length ? [`Labels: ${issue.labels.map((l) => l.name).join(", ")}`] : []), ...(issue.milestone ? [`Milestone: ${issue.milestone.title}`] : [])];
    if (names.length) out.push(untrusted(`label and milestone names on #${issue.number}`, names.join("\n")));
    if (issue.assignees.length) out.push(`Assignees: ${issue.assignees.map((a) => a.login).join(", ")}`);
    if (issue.duplicateOf) out.push(`Duplicate of #${issue.duplicateOf.number}`);
    if (issue.linkedPrs.length) out.push(`Pull requests: ${issue.linkedPrs.map((p) => `#${p.number} (${p.state}${p.closes ? ", closes it" : ""})`).join(", ")}`);
    if (issue.locked) out.push("The conversation is locked.");
    out.push(untrusted(`title and description by ${issue.author} on #${issue.number}`, `${issue.title}\n\n${cap(issue.body, 20000)}`.trimEnd()));
    const tl = timelineText(issue, issue.timeline, issue.timelineMore);
    if (tl.length) out.push("", "Conversation, oldest first:", ...tl);
    return out;
}

// ---------------------------------------------------------------------------
// Checking input

type Input = Record<string, unknown>;
const MAX_BODY = 65_536;
const REBASE_MESSAGE = "A rebase merge keeps the commits as they are and takes no message: leave out subject and body, or pick merge or squash.";
const MAX_TITLE = 256;

const str = (v: unknown) => typeof v === "string";
const optStr = (v: unknown) => v === undefined || typeof v === "string";
const optBool = (v: unknown) => v === undefined || typeof v === "boolean";
const optLine = (v: unknown) => v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v >= 1);
const optList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "" && x.length <= 100));
const sideOk = (v: unknown) => v === undefined || v === "old" || v === "new";

function textProblem(name: string, v: unknown, required: boolean, max = MAX_BODY): string | undefined {
    if (v === undefined) return required ? `Give ${name}.` : undefined;
    if (typeof v !== "string") return `${name} must be text.`;
    if (required && !v.trim()) return `Give ${name}.`;
    if (v.length > max) return `Keep ${name} under ${max.toLocaleString("en")} characters.`;
    return undefined;
}

function lineProblem(c: Input, what: string): string | undefined {
    if (!str(c.path) || !String(c.path).trim()) return `${what}: path names the file.`;
    if (!optLine(c.line) || c.line === undefined) return `${what}: line must be a line number (1 or more).`;
    if (!optLine(c.startLine)) return `${what}: startLine must be a line number.`;
    if (typeof c.startLine === "number" && c.startLine > (c.line as number)) return `${what}: startLine comes before line.`;
    if (!sideOk(c.side)) return `${what}: side is old or new.`;
    return undefined;
}

/** Input problems, before anything is asked or read. */
function inputProblem(name: GithubToolName, i: Input): string | undefined {
    switch (name) {
        case "GetPullRequest":
            if (i.include !== undefined && !(Array.isArray(i.include) && i.include.every((x) => ["conversation", "checks", "files", "diff"].includes(String(x))))) return "include lists conversation, checks, files or diff.";
            return optStr(i.path) ? undefined : "path must be text.";
        case "ListPullRequests":
        case "ListIssues":
            if (!optStr(i.query) || String(i.query ?? "").length > 500) return "query must be text (GitHub's search filters).";
            return i.limit === undefined || (typeof i.limit === "number" && Number.isSafeInteger(i.limit) && i.limit >= 0 && i.limit <= 100) ? undefined : "limit is 0 to 100.";
        case "ReadCheckLog":
            if (!str(i.check) || !String(i.check).trim()) return "Name the check (as GetPullRequest lists it) or give its id.";
            return i.tail === undefined || (typeof i.tail === "number" && Number.isSafeInteger(i.tail) && i.tail >= 50 && i.tail <= 5000) ? undefined : "tail is 50 to 5000 lines.";
        case "GetIssue":
            return undefined;
        case "CommentOnPullRequest": {
            const t = textProblem("the comment (body)", i.body, true);
            if (t) return t;
            if (i.replyTo !== undefined) {
                if (!str(i.replyTo) || !String(i.replyTo).trim()) return "replyTo is a review thread's id, from GetPullRequest.";
                if (i.path !== undefined || i.line !== undefined) return "A reply goes in its thread: give replyTo or path and line, not both.";
            } else if (i.review !== undefined) return "review only goes with replyTo.";
            if (!optBool(i.review)) return "review is true or false.";
            if (i.path !== undefined || i.line !== undefined || i.startLine !== undefined) return lineProblem(i, "A line comment");
            return undefined;
        }
        case "ReviewPullRequest": {
            if (!["comment", "approve", "request_changes"].includes(String(i.event))) return "event is comment, approve or request_changes.";
            const comments = i.comments;
            if (comments !== undefined && (!Array.isArray(comments) || comments.length > 100)) return "comments is a list of line comments (at most 100).";
            for (const [n, c] of ((comments as Input[] | undefined) ?? []).entries()) {
                if (!c || typeof c !== "object") return `Line comment ${n + 1} must be an object.`;
                const p = lineProblem(c, `Line comment ${n + 1}`) ?? textProblem(`line comment ${n + 1}'s body`, c.body, true);
                if (p) return p;
            }
            const needsBody = i.event === "request_changes" || (i.event === "comment" && !(comments as unknown[] | undefined)?.length);
            return textProblem("the review's body", i.body, needsBody);
        }
        case "UpdatePullRequest":
            if (["title", "body", "base", "draft", "state"].every((k) => i[k] === undefined)) return "Say what to change: title, body, base, draft or state.";
            if (i.title !== undefined && (!str(i.title) || !String(i.title).trim())) return "title can't be empty.";
            return textProblem("title", i.title, false, MAX_TITLE) ?? textProblem("body", i.body, false) ?? (i.base !== undefined && (!str(i.base) || !String(i.base).trim()) ? "base names a branch." : undefined) ?? (optBool(i.draft) ? undefined : "draft is true or false.") ?? (i.state === undefined || i.state === "open" || i.state === "closed" ? undefined : "state is open or closed.");
        case "RequestReviewers":
            if (!optList(i.add) || !optList(i.remove)) return "add and remove are lists of logins (a team as org/slug).";
            return (i.add as unknown[] | undefined)?.length || (i.remove as unknown[] | undefined)?.length ? undefined : "Name someone to add or remove.";
        case "ResolveReviewThread":
            if (!str(i.thread) || !String(i.thread).trim()) return "thread is a review thread's id, from GetPullRequest.";
            return optBool(i.resolved) ? undefined : "resolved is true or false.";
        case "MergePullRequest":
            if (i.method !== undefined && !["merge", "squash", "rebase"].includes(String(i.method))) return "method is merge, squash or rebase.";
            if (!optBool(i.auto) || !optBool(i.deleteBranch)) return "auto and deleteBranch are true or false.";
            if (i.auto === false && (i.method !== undefined || i.subject !== undefined || i.body !== undefined || i.deleteBranch !== undefined)) return "auto: false only turns auto-merge off: give nothing else.";
            if (i.auto === true && i.deleteBranch !== undefined) return "deleteBranch goes with a merge now: auto-merge follows the repository's setting.";
            if (i.method === "rebase" && (i.subject !== undefined || i.body !== undefined)) return REBASE_MESSAGE;
            return textProblem("subject", i.subject, false, MAX_TITLE) ?? textProblem("body", i.body, false);
        case "CreateIssue":
            return textProblem("a title", i.title, true, MAX_TITLE) ?? textProblem("body", i.body, false) ?? (optList(i.labels) && optList(i.assignees) ? undefined : "labels and assignees are lists of names.");
        case "CommentOnIssue":
            return textProblem("the comment (body)", i.body, true);
        case "UpdateIssue": {
            const keys = ["title", "body", "state", "addLabels", "removeLabels", "addAssignees", "removeAssignees"];
            if (keys.every((k) => i[k] === undefined)) return "Say what to change: title, body, state, labels or assignees.";
            if (i.title !== undefined && (!str(i.title) || !String(i.title).trim())) return "title can't be empty.";
            if (i.state !== undefined && i.state !== "open" && i.state !== "closed") return "state is open or closed.";
            if (i.reason !== undefined && !(i.state === "closed" && ["completed", "not_planned", "duplicate"].includes(String(i.reason)))) return "reason goes with state: closed, and is completed, not_planned or duplicate.";
            if (i.reason === "duplicate" && !(typeof i.duplicateOf === "number" && Number.isSafeInteger(i.duplicateOf) && i.duplicateOf > 0)) return "Closing as a duplicate needs duplicateOf, the issue it duplicates.";
            if (i.duplicateOf !== undefined && i.reason !== "duplicate") return "duplicateOf goes with reason: duplicate.";
            if (![i.addLabels, i.removeLabels, i.addAssignees, i.removeAssignees].every(optList)) return "Labels and assignees are lists of names.";
            return textProblem("title", i.title, false, MAX_TITLE) ?? textProblem("body", i.body, false);
        }
    }
}

/** Which of the call's inputs names where it goes, and how. */
function refOf(name: GithubToolName, i: Input): { kind: "pr" | "issue" | "repo"; ref: unknown } {
    if (name === "GetIssue" || name === "CommentOnIssue" || name === "UpdateIssue") return { kind: "issue", ref: i.issue };
    if (name === "CreateIssue" || name === "ListIssues" || name === "ListPullRequests") return { kind: "repo", ref: undefined };
    return { kind: "pr", ref: i.pr };
}

// ---------------------------------------------------------------------------
// What the prompt showed, so the approved call does that

interface Shown {
    /** The prompt couldn't read GitHub, so it didn't show where this goes: the call is refused. */
    blind?: boolean;
    /** The pull request's head and base when the user was asked. */
    head?: string;
    base?: string;
    method?: GhMergeMethod;
    /** auto: true meant joining the merge queue. */
    queue?: boolean;
}
const shownFor = new WeakMap<object, Shown>();

/**
 * Labels as they go out, whole, each one the repository doesn't have marked: GitHub makes it (checked on the sandbox
 * repository: adding an unknown label to an issue, or opening one with it, creates the label).
 */
async function labelWords(names: string[], t: { cwd: string; repo: string; signal?: AbortSignal }): Promise<string> {
    // Looked up as it would go out (redacted): nothing unapproved reaches GitHub, not even in a search.
    const known = async (n: string) => (await githubToolDeps.api().labels(t, n).catch(() => undefined))?.some((l) => l.name.toLowerCase() === n.toLowerCase());
    const marks = await Promise.all(names.map((n) => redact(n)).map(async (n) => `${n}${(await known(n)) === false ? " (new: GitHub creates it)" : ""}`));
    return marks.join(", ");
}

/** Text as it goes out, whole: the prompt shows everything the user approves. */
const quoted = (s: string) => redact(s);

async function preview(name: GithubToolName, i: Input, ctx: ToolContext): Promise<ToolDisplay | undefined> {
    const spec = SPECS[name]!;
    const { kind, ref } = refOf(name, i);
    const w = await whereFor(spec, kind, ref, i, ctx);
    const blind = (why: string): ToolDisplay => (shownFor.set(i, { blind: true }), { summary: `${why} This will be refused: try again once GitHub can be read.` });
    if (failed(w)) return blind(w.failed);
    const api = githubToolDeps.api();
    const t = { cwd: ctx.state.cwd, repo: w.repo, signal: ctx.signal };
    const lines: string[] = [];
    let summary = label(w);
    if (w.number !== undefined && kind === "pr") {
        const pr = await api.pr(t, w.number).catch((e) => ghMessage(e));
        if (typeof pr === "string") return blind(`Couldn't read ${label(w)}: ${pr}`);
        {
            summary = `${label(w)}: ${one(pr.title, 100)}`;
            const shown: Shown = { head: pr.head.sha, base: pr.base.ref };
            if (name === "MergePullRequest" && i.auto === true && pr.merge.queue) {
                shown.queue = true;
                lines.push(`Add to the merge queue for ${one(pr.base.ref, 100)}`, `Head ${one(pr.head.ref, 100)} at ${pr.head.sha.slice(0, 10)}`);
            } else if (name === "MergePullRequest" && i.auto !== false) {
                const method = (i.method as GhMergeMethod | undefined) ?? pr.merge.defaultMethod ?? pr.merge.methods[0];
                shown.method = method;
                shown.queue = false;
                lines.push(`${i.auto ? "Merge automatically once its requirements are met" : "Merge now"}: ${method ?? "the repository's default"}${i.deleteBranch ? ", then delete the branch" : ""}`);
                lines.push(`Head ${one(pr.head.ref, 100)} at ${pr.head.sha.slice(0, 10)} into ${one(pr.base.ref, 100)}`);
                if (pr.merge.blockers.length) lines.push(`GitHub says: ${pr.merge.blockers.join(", ").replaceAll("_", " ")}`);
            } else if (name === "MergePullRequest") {
                shown.queue = inQueue(pr);
                lines.push(shown.queue ? "Take it out of the merge queue" : "Turn auto-merge off");
            }
            else if (name === "ReviewPullRequest" || (name === "CommentOnPullRequest" && i.path !== undefined)) lines.push(`On head ${pr.head.sha.slice(0, 10)}`);
            if (typeof i.replyTo === "string" || typeof i.thread === "string") {
                const id = String(i.replyTo ?? i.thread);
                const th = pr.threads.find((x) => x.id === id);
                lines.push(th ? `Thread on ${one(th.path, 200)}${th.line ? `:${th.line}` : ""}, started by ${th.comments[0]?.author ?? "someone"}` : `Thread ${one(id, 60)}: not on this pull request (it will be refused)`);
            }
            shownFor.set(i, shown);
        }
    }
    switch (name) {
        case "CommentOnPullRequest":
            if (i.path !== undefined) lines.push(`Line comment on ${one(String(i.path), 200)}:${i.startLine ? `${i.startLine}-` : ""}${i.line}${i.side === "old" ? " (old side)" : ""}`);
            if (i.review) lines.push("Added to your pending review, not posted yet");
            lines.push("", quoted(String(i.body)));
            break;
        case "ReviewPullRequest": {
            lines.push(`Verdict: ${String(i.event).replace("_", " ")}`);
            if (typeof i.body === "string" && i.body.trim()) lines.push("", quoted(i.body));
            for (const c of (i.comments as Input[] | undefined) ?? []) lines.push("", `${one(String(c.path), 200)}:${c.startLine ? `${c.startLine}-` : ""}${c.line}${c.side === "old" ? " (old side)" : ""}`, quoted(String(c.body)));
            break;
        }
        case "UpdatePullRequest":
        case "UpdateIssue":
            if (i.title !== undefined) lines.push(`Title: ${redact(String(i.title))}`);
            if (i.base !== undefined) lines.push(`Base: ${one(String(i.base), 100)}`);
            if (i.draft !== undefined) lines.push(i.draft ? "Back to draft" : "Ready for review");
            if (i.state !== undefined) lines.push(i.state === "closed" ? `Close${i.reason ? ` as ${String(i.reason).replace("_", " ")}` : ""}${i.duplicateOf ? ` of #${i.duplicateOf}` : ""}` : "Reopen");
            if (Array.isArray(i.addLabels) && i.addLabels.length) lines.push(`Add labels: ${await labelWords(i.addLabels as string[], t)}`);
            for (const [k, l] of [["removeLabels", "Remove labels"], ["addAssignees", "Assign"], ["removeAssignees", "Unassign"]] as const) if (Array.isArray(i[k]) && (i[k] as string[]).length) lines.push(`${l}: ${(i[k] as string[]).map((x) => one(x, 60)).join(", ")}`);
            if (i.body !== undefined) lines.push("", "Description:", quoted(String(i.body)));
            break;
        case "RequestReviewers":
            if (Array.isArray(i.add) && i.add.length) lines.push(`Ask: ${i.add.map((x) => one(String(x), 60)).join(", ")}`);
            if (Array.isArray(i.remove) && i.remove.length) lines.push(`Take back: ${i.remove.map((x) => one(String(x), 60)).join(", ")}`);
            break;
        case "ResolveReviewThread":
            lines.unshift(i.resolved === false ? "Unresolve" : "Resolve");
            break;
        case "MergePullRequest":
            if (i.subject !== undefined) lines.push(`Commit subject: ${redact(String(i.subject))}`);
            if (i.body !== undefined) lines.push("", quoted(String(i.body)));
            break;
        case "CreateIssue":
            lines.push(`Title: ${redact(String(i.title))}`);
            if (Array.isArray(i.labels) && i.labels.length) lines.push(`Labels: ${await labelWords(i.labels as string[], t)}`);
            if (Array.isArray(i.assignees) && i.assignees.length) lines.push(`Assignees: ${i.assignees.map((x) => one(String(x), 60)).join(", ")}`);
            if (i.body !== undefined) lines.push("", quoted(String(i.body)));
            break;
        case "CommentOnIssue":
            lines.push("", quoted(String(i.body)));
            break;
    }
    // Said where the call puts out words (a comment, a description, a verdict, a commit message), not for a label or a reviewer.
    const words = ["body", "title", "subject", "comments", "event"].some((k) => i[k] !== undefined);
    if (spec.writes && words && !w.private) lines.unshift("Public repository: anyone can read this.");
    return { summary, body: lines.join("\n").trim() || undefined };
}

// ---------------------------------------------------------------------------
// Running them

/** A pull request, read; a thread id checked to be one of its. */
async function readPr(ctx: ToolContext, w: GithubWhere): Promise<GhPrDetail | Failed> {
    return withSignIn(ctx, () => githubToolDeps.api().pr({ cwd: ctx.state.cwd, repo: w.repo, signal: ctx.signal }, w.number!));
}

/**
 * Why a write can't go now: the repository is no longer the folder's, or became public after it was checked private
 * (a prompt can stay open a long time, a review can wait its turn). Read fresh, not from the cache.
 */
async function stillAsChecked(ctx: ToolContext, w: GithubWhere): Promise<string | undefined> {
    const now = await withSignIn(ctx, () => githubToolDeps.api().context(ctx.state.cwd, ctx.signal));
    if (failed(now)) return now.failed;
    const own = ownRepo(now, w.repo);
    if (!own) return OTHER_REPO;
    return w.private && !own.private ? `${w.repo} became public since this was checked. Nothing was done; try again.` : undefined;
}

/** It's in the merge queue now. */
const inQueue = (pr: GhPrDetail) => Boolean(pr.merge.queue && (pr.merge.queue.position !== undefined || pr.merge.queue.state));

/** Refuses when the pull request moved on since the user was shown it. */
function movedOn(i: Input, pr: GhPrDetail): string | undefined {
    const shown = shownFor.get(i);
    if (shown?.base && shown.base !== pr.base.ref) return `The pull request's base changed since the user was asked: they approved this into ${one(shown.base, 100)}, and it now goes into ${one(pr.base.ref, 100)}. Nothing was done; check with the user before trying again.`;
    const was = shown?.head;
    if (!was || was === pr.head.sha) return undefined;
    return `The pull request moved on since the user was asked: they approved this for head ${was.slice(0, 10)}, and it's now at ${pr.head.sha.slice(0, 10)}. Nothing was done; check with the user before trying again.`;
}

async function prAct(ctx: ToolContext, w: GithubWhere, action: GhPrAction): Promise<GhPrDetail | Failed> {
    return withSignIn(ctx, () => githubToolDeps.api().prAction({ cwd: ctx.state.cwd, repo: w.repo, signal: ctx.signal }, w.number!, action));
}

async function issueAct(ctx: ToolContext, w: GithubWhere, action: GhIssueAction): Promise<GhIssueDetail | Failed> {
    return withSignIn(ctx, () => githubToolDeps.api().issueAction({ cwd: ctx.state.cwd, repo: w.repo, signal: ctx.signal }, w.number!, action));
}

const out = (content: string, summary?: string): ToolResult => ({ content, ...(summary ? { display: { summary } } : {}) });
const text = (v: unknown) => redact(String(v ?? ""));

async function run(name: GithubToolName, i: Input, ctx: ToolContext): Promise<ToolResult> {
    const spec = SPECS[name]!;
    const { kind, ref } = refOf(name, i);
    // Checked again here: a hook may have rewritten the call after validate saw it.
    const bad = inputProblem(name, i);
    if (bad) return fail(bad);
    const w = await whereFor(spec, kind, ref, i, ctx);
    if (failed(w)) return fail(w.failed);
    if (spec.writes) {
        const changed = await stillAsChecked(ctx, w);
        if (changed) return fail(changed);
    }
    if (shownFor.get(i)?.blind) return fail("The user was asked without seeing where this goes (GitHub couldn't be read then). Nothing was done; try again so the prompt shows it.");
    const api = githubToolDeps.api();
    const t = { cwd: ctx.state.cwd, repo: w.repo, signal: ctx.signal };
    const at = label(w);

    switch (name) {
        case "GetPullRequest": {
            const pr = await readPr(ctx, w);
            if (failed(pr)) return fail(`Couldn't read ${at}: ${pr.failed}`);
            const include = (i.include as string[] | undefined) ?? ["conversation", "checks"];
            const lines = prSummary(pr);
            if (include.includes("checks")) {
                // Their names are the workflows', which a pull request from a fork can write.
                lines.push("", `Checks (${pr.checks.rollup}${pr.checks.requiredOpen ? ", required ones still running" : ""}):`, pr.checks.items.length ? untrusted(`check names on #${pr.number}, from its workflows`, pr.checks.items.map(checkLine).join("\n")) : "(none)");
                if (pr.checks.more) lines.push("(more checks not read)");
            }
            if (include.includes("conversation")) {
                const tl = timelineText(pr, pr.timeline, pr.timelineMore);
                if (tl.length) lines.push("", "Conversation, oldest first:", ...tl);
                const open = pr.threads.filter((x) => !x.resolved);
                const done = pr.threads.length - open.length;
                if (pr.threads.length) lines.push("", `Review threads (${open.length} unresolved${done ? `, ${done} resolved: listed without their comments` : ""}):`);
                for (const th of open) lines.push(...threadText(pr, th));
                const resolved = pr.threads.filter((x) => x.resolved);
                if (resolved.length) lines.push(untrusted(`resolved review threads on #${pr.number}`, resolved.map((th) => `Thread ${th.id} on ${one(th.path, 200)}${th.resolvedBy ? `, resolved by ${th.resolvedBy}` : ""}`).join("\n")));
                if (pr.threadsMore) lines.push("(more threads not read)");
            }
            if (include.includes("files") || include.includes("diff")) {
                const wantDiff = include.includes("diff");
                const path = typeof i.path === "string" && i.path.trim() ? i.path.trim() : undefined;
                const d = await withSignIn(ctx, () => api.prDiff(t, pr.number, { head: pr.head.sha, ...(path ? { path, full: false } : {}), lines: wantDiff ? 3000 : 0 }));
                if (failed(d)) lines.push("", `Couldn't read the diff: ${d.failed}`);
                else if (wantDiff) {
                    const r = diffText(pr, d.files, 120_000);
                    lines.push("", `Diff against ${d.base.slice(0, 10)} (${d.source === "local" ? "from git here" : "GitHub's copy"}):`, ...r.text);
                    if (r.left.length) lines.push("Not shown here (ask for one with path):", untrusted(`file names in #${pr.number}`, `${r.left.slice(0, 50).map((p) => one(p, 200)).join("\n")}${r.left.length > 50 ? `\n… and ${r.left.length - 50} more` : ""}`));
                } else lines.push("", `Files (${d.files.length}${d.more ? `, ${d.more} more not listed` : ""}):`, untrusted(`file names in #${pr.number}`, d.files.map((f) => `- ${f.status} ${one(f.path, 300)} +${f.added} −${f.removed}`).join("\n")));
                if (!failed(d) && d.more) lines.push(`(${d.more} more files not listed)`);
            }
            return out(lines.join("\n"), `#${pr.number} ${pr.state}`);
        }
        case "ListPullRequests":
        case "ListIssues": {
            const query = typeof i.query === "string" && i.query.trim() ? i.query.trim() : "is:open";
            const limit = typeof i.limit === "number" ? i.limit : 30;
            const page = await withSignIn<GhPrListPage | GhIssueListPage>(ctx, () => (name === "ListPullRequests" ? api.listPrs(t, query, { limit }) : api.listIssues(t, query, { limit })));
            if (failed(page)) return fail(`Couldn't search ${w.repo}: ${page.failed}`);
            const what = name === "ListPullRequests" ? "pull request" : "issue";
            const head = `${plural(page.total, what)} in ${page.repo} match ${one(page.query, 300)}${page.items.length < page.total ? `; the first ${page.items.length}:` : page.items.length ? ":" : "."}`;
            if (!page.items.length) return out(head, plural(page.total, what));
            const rows = (page.items as (GhPrSummary | GhIssueSummary)[]).map((p) =>
                "head" in p
                    ? `#${p.number} ${p.state}${p.review ? ` ${p.review}` : ""} checks:${p.checks} by ${p.author} (${one(p.head, 80)} → ${one(p.base, 80)}): ${one(p.title, 200)}`
                    : `#${p.number} ${p.state} by ${p.author}${p.assignees.length ? ` assigned ${p.assignees.join(", ")}` : ""}${p.labels.length ? ` [${p.labels.map((l) => one(l.name, 40)).join(", ")}]` : ""}: ${one(p.title, 200)}`,
            );
            return out(`${head}\n${untrusted(`${what} titles in ${page.repo}, by their authors`, rows.join("\n"))}`, plural(page.total, what));
        }
        case "ReadCheckLog": {
            let check = String(i.check).trim();
            if (!/^(run|status):/.test(check)) {
                const pr = await readPr(ctx, w);
                if (failed(pr)) return fail(`Couldn't read ${at}: ${pr.failed}`);
                const named = pr.checks.items.filter((c) => c.name.toLowerCase() === check.toLowerCase() || c.id === check);
                // Its latest failing run first, as GetPullRequest lists them.
                const c = named.find((x) => x.status === "failure") ?? named[0];
                if (!c) return fail(`No check named ${one(check, 100)} on ${at}. Its checks:\n${pr.checks.items.length ? untrusted(`check names on #${pr.number}, from its workflows`, pr.checks.items.map(checkLine).join("\n")) : "none"}`);
                check = c.id;
            }
            const tail = typeof i.tail === "number" ? i.tail : 400;
            const log = await withSignIn(ctx, () => api.checkLog(t, check, tail));
            if (failed(log)) return fail(`Couldn't read the log of ${one(check, 100)}: ${log.failed}`);
            // The check's name is its workflow's: inside the fence, with what its code printed.
            const lines = [`The log's last lines${log.cut ? ` (${log.cut} before them left out)` : ""}${log.url ? ` · ${log.url}` : ""}:`, untrusted(`a check's log on ${at}, printed by the code it ran`, `Check: ${one(log.check, 120)}\n\n${log.text}`)];
            return out(lines.join("\n"), `${log.text.split("\n").length} lines`);
        }
        case "GetIssue": {
            const issue = await withSignIn(ctx, () => api.issue(t, w.number!));
            if (failed(issue)) return fail(`Couldn't read ${at}: ${issue.failed}`);
            return out(issueText(issue).join("\n"), `#${issue.number} ${issue.state}`);
        }

        case "CommentOnPullRequest": {
            const body = text(i.body);
            if (typeof i.replyTo === "string" || i.path !== undefined) {
                const pr = await readPr(ctx, w);
                if (failed(pr)) return fail(`Couldn't read ${at}: ${pr.failed}`);
                const moved = i.path !== undefined ? movedOn(i, pr) : undefined;
                if (moved) return fail(moved);
                if (typeof i.replyTo === "string") {
                    if (!pr.threads.some((x) => x.id === i.replyTo)) return fail(`Thread ${one(i.replyTo, 60)} isn't on ${at}${pr.threadsMore ? " (or isn't among its threads read)" : ""}. Take a thread id from GetPullRequest.`);
                    const r = await prAct(ctx, w, { kind: "reply", thread: i.replyTo, body, ...(i.review ? { review: true } : {}) });
                    // Posted now, it would go into the user's review in progress instead: GitHub refuses that.
                    if (failed(r) && r.code === "conflict" && !i.review) return fail(`The user has a review in progress on ${at}, and GitHub would put this reply into it rather than post it. Nothing was done: ask the user to submit or discard their review first, or pass review: true to add the reply to their review.`);
                    if (failed(r)) return fail(`Couldn't reply on ${at}: ${r.failed}`);
                    return out(i.review ? `Added the reply to your pending review on ${at}: the user submits it.` : `Replied in the thread on ${at}: ${pr.url}`, i.review ? "Added to review" : "Replied");
                }
                // One line comment, posted at once (one request: nothing pending joins it). GitHub takes new line comments
                // only into a review in progress.
                const pending = `The user has a review in progress on ${at}, and GitHub takes new line comments only into it. Nothing was done: ask the user to submit or discard their review first.`;
                if (pr.pendingReview) return fail(pending);
                const side = i.side as "old" | "new" | undefined;
                const start = typeof i.startLine === "number" && i.startLine !== i.line ? { startLine: i.startLine, ...(side ? { startSide: side } : {}) } : {};
                const r = await prAct(ctx, w, { kind: "lineComment", path: String(i.path), subject: "line", line: i.line as number, ...(side ? { side } : {}), ...start, body, head: shownFor.get(i)?.head ?? pr.head.sha });
                if (failed(r)) return fail(r.code === "conflict" ? pending : r.code === "stale" ? movedSince(pr) : `Couldn't comment on ${at}: ${r.failed}`);
                return out(`Commented on ${one(String(i.path), 200)}:${i.line} in ${at}: ${pr.url}`, "Commented");
            }
            const r = await prAct(ctx, w, { kind: "comment", body });
            if (failed(r)) return fail(`Couldn't comment on ${at}: ${r.failed}`);
            return out(`Commented on ${at}: ${r.url}`, "Commented");
        }
        case "ReviewPullRequest": {
            const pr = await readPr(ctx, w);
            if (failed(pr)) return fail(`Couldn't read ${at}: ${pr.failed}`);
            const moved = movedOn(i, pr);
            if (moved) return fail(moved);
            const pending = pendingProblem(pr, at);
            if (pending) return fail(pending);
            const head = shownFor.get(i)?.head ?? pr.head.sha;
            const comments = ((i.comments as Input[] | undefined) ?? []).map((c) => {
                const side = c.side as "old" | "new" | undefined;
                return { path: String(c.path), line: c.line as number, ...(side ? { side } : {}), ...(typeof c.startLine === "number" && c.startLine !== c.line ? { startLine: c.startLine, ...(side ? { startSide: side } : {}) } : {}), body: redact(String(c.body)) };
            });
            // Sent whole, in one request: nothing of the user's own review in progress can go with it.
            const r = await withSignIn(ctx, () => api.submitReview(t, pr.number, { event: i.event as "comment" | "approve" | "request_changes", ...(typeof i.body === "string" && i.body.trim() ? { body: redact(i.body) } : {}), head, ...(comments.length ? { comments } : {}) }));
            if (failed(r)) return fail(r.code === "conflict" ? pendingProblem({ ...pr, pendingReview: pr.pendingReview ?? { id: "", comments: 0 } }, at)! : r.code === "stale" ? movedSince(pr) : `Couldn't review ${at}: ${r.failed}`);
            const verdict = i.event === "approve" ? "Approved" : i.event === "request_changes" ? "Requested changes on" : "Reviewed";
            return out(`${verdict} ${at}${comments.length ? ` with ${plural(comments.length, "line comment")}` : ""}: ${pr.url}`, verdict === "Requested changes on" ? "Changes requested" : verdict);
        }
        case "UpdatePullRequest": {
            const done: string[] = [];
            let last: GhPrDetail | undefined;
            const step = async (action: GhPrAction, what: string): Promise<string | undefined> => {
                const r = await prAct(ctx, w, action);
                if (failed(r)) return `Couldn't ${what} on ${at}${done.length ? ` (done before that: ${done.join(", ")})` : ""}: ${r.failed}`;
                last = r;
                done.push(what);
                return undefined;
            };
            if (i.title !== undefined || i.body !== undefined || i.base !== undefined) {
                const e = await step({ kind: "edit", ...(i.title !== undefined ? { title: text(i.title).trim() } : {}), ...(i.body !== undefined ? { body: text(i.body) } : {}), ...(i.base !== undefined ? { base: String(i.base).trim() } : {}) }, "change the title, description or base");
                if (e) return fail(e);
            }
            if (i.draft !== undefined) {
                const e = await step({ kind: "draftState", draft: i.draft === true }, i.draft ? "make it a draft" : "mark it ready for review");
                if (e) return fail(e);
            }
            if (i.state !== undefined) {
                const e = await step({ kind: "state", open: i.state === "open" }, i.state === "open" ? "reopen it" : "close it");
                if (e) return fail(e);
            }
            return out(`Updated ${at}: ${done.join(", ")}. It's ${last?.state ?? "updated"}: ${last?.url ?? ""}`.trim(), "Updated");
        }
        case "RequestReviewers": {
            const r = await prAct(ctx, w, { kind: "reviewers", ...(Array.isArray(i.add) ? { add: i.add as string[] } : {}), ...(Array.isArray(i.remove) ? { remove: i.remove as string[] } : {}) });
            if (failed(r)) return fail(`Couldn't change the reviewers of ${at}: ${r.failed}`);
            const asked = r.reviewers.filter((x) => x.requested).map((x) => x.actor.login);
            // GitHub drops a request it can't make (someone who can't see the repository) without saying so.
            const same = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();
            const dropped = ((i.add as string[] | undefined) ?? []).filter((l) => !asked.some(same(l)) && !((i.remove as string[] | undefined) ?? []).some(same(l)));
            return out(`Reviewers of ${at} now requested: ${asked.join(", ") || "nobody"}.${dropped.length ? ` GitHub didn't add: ${dropped.join(", ")}.` : ""}`, "Reviewers changed");
        }
        case "ResolveReviewThread": {
            const pr = await readPr(ctx, w);
            if (failed(pr)) return fail(`Couldn't read ${at}: ${pr.failed}`);
            if (!pr.threads.some((x) => x.id === i.thread)) return fail(`Thread ${one(String(i.thread), 60)} isn't on ${at}. Take a thread id from GetPullRequest.`);
            const resolved = i.resolved !== false;
            const r = await prAct(ctx, w, { kind: "resolve", thread: String(i.thread), resolved });
            if (failed(r)) return fail(`Couldn't ${resolved ? "resolve" : "unresolve"} the thread on ${at}: ${r.failed}`);
            return out(`${resolved ? "Resolved" : "Unresolved"} the thread on ${at}.`, resolved ? "Resolved" : "Unresolved");
        }
        case "MergePullRequest": {
            const pr = await readPr(ctx, w);
            if (failed(pr)) return fail(`Couldn't read ${at}: ${pr.failed}`);
            const moved = movedOn(i, pr);
            if (moved) return fail(moved);
            if (i.auto === false) {
                const queued = inQueue(pr);
                const was = shownFor.get(i)?.queue;
                if (was !== undefined && was !== queued) return fail(`${at} ${queued ? "joined the merge queue" : "left the merge queue"} since the user was asked. Nothing was done; try again.`);
                if (!pr.merge.autoMerge && !queued) return out(`Auto-merge isn't on for ${at}: nothing to turn off.`, "Already off");
                const r = await prAct(ctx, w, queued ? { kind: "queue", on: false } : { kind: "autoMerge", on: false });
                if (failed(r)) return fail(`Couldn't turn auto-merge off for ${at}: ${r.failed}`);
                return out(`${queued ? "Took it out of the merge queue" : "Turned auto-merge off"} for ${at}.`, "Auto-merge off");
            }
            const head = shownFor.get(i)?.head ?? pr.head.sha;
            // Someone else's fork: its branch isn't the user's to delete.
            if (i.deleteBranch && pr.head.fork) return fail(`${at} is from a fork: its branch can't be deleted from here. Merge without deleteBranch.`);
            // Auto-merge or the merge queue, as the prompt showed it.
            const queue = shownFor.get(i)?.queue ?? Boolean(pr.merge.queue);
            if (i.auto === true && queue !== Boolean(pr.merge.queue)) return fail(`${pr.base.ref} ${queue ? "no longer has" : "now has"} a merge queue since the user was asked. Nothing was done; try again.`);
            if (i.auto === true && queue && (i.method !== undefined || i.subject !== undefined || i.body !== undefined)) return fail(`${pr.base.ref} merges through a merge queue, which merges its own way: leave out method, subject and body.`);
            const method = (i.method as GhMergeMethod | undefined) ?? shownFor.get(i)?.method ?? pr.merge.defaultMethod ?? pr.merge.methods[0];
            if (!method) return fail(`${pr.repo} allows no merge method for ${at}.`);
            // Not dropped quietly: what the user was shown would go out doesn't.
            if (method === "rebase" && (i.subject !== undefined || i.body !== undefined)) return fail(REBASE_MESSAGE);
            if (!pr.merge.methods.includes(method)) return fail(`${pr.repo} doesn't allow ${method} merges. It allows: ${pr.merge.methods.join(", ") || "none"}.`);
            const message = { ...(i.subject !== undefined ? { subject: text(i.subject) } : {}), ...(i.body !== undefined ? { body: text(i.body) } : {}) };
            if (i.auto === true) {
                const r = await prAct(ctx, w, queue ? { kind: "queue", on: true, head } : { kind: "autoMerge", on: true, method, head, ...message });
                if (failed(r)) return fail(`Couldn't turn auto-merge on for ${at}: ${r.failed}${pr.merge.blockers.length ? ` (GitHub lists: ${pr.merge.blockers.join(", ")})` : ""}`);
                return out(queue ? `Added ${at} to the merge queue.` : `Auto-merge is on for ${at} (${method}): it merges once its requirements are met.`, queue ? "Queued" : "Auto-merge on");
            }
            const r = await prAct(ctx, w, { kind: "merge", method, head, ...message, ...(i.deleteBranch ? { deleteBranch: true } : {}) });
            if (failed(r)) return fail(`Couldn't merge ${at}: ${r.failed}${pr.merge.blockers.length ? ` (GitHub lists: ${pr.merge.blockers.join(", ")}; auto: true merges once they clear)` : ""}`);
            return out(`Merged ${at} (${method})${r.head.deleted ? " and deleted its branch" : ""}: ${r.url}`, "Merged");
        }
        case "CreateIssue": {
            const r = await withSignIn(ctx, () =>
                api.createIssue(t, { title: text(i.title).trim(), ...(i.body !== undefined ? { body: text(i.body) } : {}), ...(Array.isArray(i.labels) ? { labels: (i.labels as string[]).map((l) => redact(l)) } : {}), ...(Array.isArray(i.assignees) ? { assignees: i.assignees as string[] } : {}) }),
            );
            if (failed(r)) return fail(`Couldn't open the issue in ${w.repo}: ${r.failed}`);
            return out(`Opened ${r.repo}#${r.number}: ${r.url}`, `#${r.number}`);
        }
        case "CommentOnIssue": {
            const r = await issueAct(ctx, w, { kind: "comment", body: text(i.body) });
            if (failed(r)) return fail(`Couldn't comment on ${at}: ${r.failed}`);
            return out(`Commented on ${at}: ${r.url}`, "Commented");
        }
        case "UpdateIssue": {
            const done: string[] = [];
            let last: GhIssueDetail | undefined;
            const step = async (action: GhIssueAction, what: string): Promise<string | undefined> => {
                const r = await issueAct(ctx, w, action);
                if (failed(r)) return `Couldn't ${what} on ${at}${done.length ? ` (done before that: ${done.join(", ")})` : ""}: ${r.failed}`;
                last = r;
                done.push(what);
                return undefined;
            };
            const steps: [GhIssueAction, string][] = [];
            if (i.title !== undefined || i.body !== undefined) steps.push([{ kind: "edit", ...(i.title !== undefined ? { title: text(i.title).trim() } : {}), ...(i.body !== undefined ? { body: text(i.body) } : {}) }, "change the title or description"]);
            if (Array.isArray(i.addLabels) || Array.isArray(i.removeLabels)) steps.push([{ kind: "labels", ...(Array.isArray(i.addLabels) ? { add: (i.addLabels as string[]).map((l) => redact(l)) } : {}), ...(Array.isArray(i.removeLabels) ? { remove: i.removeLabels as string[] } : {}) }, "change the labels"]);
            if (Array.isArray(i.addAssignees) || Array.isArray(i.removeAssignees)) steps.push([{ kind: "assignees", ...(Array.isArray(i.addAssignees) ? { add: i.addAssignees as string[] } : {}), ...(Array.isArray(i.removeAssignees) ? { remove: i.removeAssignees as string[] } : {}) }, "change the assignees"]);
            if (i.state !== undefined) steps.push([{ kind: "state", open: i.state === "open", ...(i.state === "closed" ? { reason: (i.reason as "completed" | "not_planned" | "duplicate" | undefined) ?? "completed" } : {}), ...(typeof i.duplicateOf === "number" ? { duplicateOf: i.duplicateOf } : {}) }, i.state === "open" ? "reopen it" : "close it"]);
            for (const [action, what] of steps) {
                const e = await step(action, what);
                if (e) return fail(e);
            }
            return out(`Updated ${at}: ${done.join(", ")}. It's ${last?.state ?? "updated"}${last?.reason ? ` (${last.reason.replace("_", " ")})` : ""}: ${last?.url ?? ""}`.trim(), "Updated");
        }
    }
}

/** Why a review can't go now: the user's own review in progress would go out with it. */
function pendingProblem(pr: GhPrDetail, at: string): string | undefined {
    if (!pr.pendingReview) return undefined;
    return `The user has a review in progress on ${at}${pr.pendingReview.comments ? ` (${plural(pr.pendingReview.comments, "comment")}, not submitted)` : ""}, and GitHub takes one review in progress at a time. Nothing was done; ask the user to submit or discard theirs on the pull request first.`;
}

/** GitHub refused it for a new head (`stale`): what the model is told. */
function movedSince(pr: GhPrDetail): string {
    return `${pr.repo}#${pr.number} moved on (a new push) while this was being sent. Nothing was done; read it again (GetPullRequest) before trying again.`;
}

// ---------------------------------------------------------------------------
// The tools

// What every tool shares (the account, what's fenced, the folder's repositories only, asking first) is said once, in
// the system prompt and in GITHUB_INSTRUCTIONS: fourteen tools repeating it would be sent with every request.
const DESCRIPTIONS: Record<GithubToolName, string> = {
    GetPullRequest: "Read a GitHub pull request: summary, merge state, reviewers; with include, its conversation (comments, reviews, review threads with their ids), checks, files or diff. A URL can name any repository you can see.",
    ListPullRequests: "Search this repository's pull requests with GitHub's search filters.",
    ReadCheckLog: "Read the end of a check's log (a GitHub Actions job), to see why it failed.",
    GetIssue: "Read a GitHub issue: description, comments, labels, assignees, linked pull requests.",
    ListIssues: "Search this repository's issues with GitHub's search filters.",
    CommentOnPullRequest: "Comment on a pull request; or on a line (path and line, numbered as the head's diff: GetPullRequest include diff); or reply in a review thread (replyTo).",
    ReviewPullRequest: "Submit a review: its verdict, summary and line comments (numbered as the head's diff), all at once. Refused while the user has a review of their own in progress.",
    UpdatePullRequest: "Change a pull request's title, description (whole), base, draft state, or close or reopen it.",
    RequestReviewers: "Ask people (or a team, as org/slug) to review a pull request, or take requests back.",
    ResolveReviewThread: "Resolve or unresolve a review thread.",
    MergePullRequest: "Merge a pull request now, or turn auto-merge on or off. It merges the head the user was shown: if that moved on, it's refused.",
    CreateIssue: "Open an issue in this folder's repository.",
    CommentOnIssue: "Comment on an issue.",
    UpdateIssue: "Change an issue's title, description (whole), labels or assignees, or close (with a reason) or reopen it.",
};

function makeTool(spec: GithubToolSpec): Tool<Input> {
    const name = spec.name as GithubToolName;
    return {
        name,
        description: DESCRIPTIONS[name],
        parameters: spec.parameters,
        category: spec.category,
        readOnly: spec.readOnly,
        title: (i) => {
            const ref = i.pr ?? i.issue;
            const what = ref !== undefined && ref !== "" ? String(ref) : typeof i.query === "string" ? i.query : typeof i.title === "string" && name === "CreateIssue" ? i.title : "";
            return what ? `${name}(${one(what, 80)})` : name;
        },
        async validate(i, ctx) {
            const p = inputProblem(name, i);
            if (p || !spec.writes) return p;
            // Where a write goes is settled now, before the permission check, in every mode: another repository is refused.
            if (targets.has(i)) return targets.get(i)!.own ? undefined : OTHER_REPO;
            const { kind, ref } = refOf(name, i);
            let w: GithubWhere | string;
            try {
                w = await resolveWhere(kind, ref, ctx.state.cwd, ctx.signal, true);
            } catch {
                // GitHub can't say now (signed out, offline): the checker treats it as public, and the call works it out when it runs.
                return undefined;
            }
            if (typeof w === "string") return w;
            targets.set(i, w);
            return undefined;
        },
        ...(spec.writes ? { preview: (i: Input, ctx: ToolContext) => preview(name, i, ctx) } : {}),
        run: (i, ctx) => run(name, i, ctx),
    };
}

export const GITHUB_AGENT_TOOLS: Tool<Input>[] = GITHUB_TOOLS.map((t) => makeTool(t as GithubToolSpec));
const BY_NAME: Record<string, Tool<Input>> = Object.fromEntries(GITHUB_AGENT_TOOLS.map((t) => [t.name, t]));
const BY_SERVED: Record<string, Tool<Input>> = Object.fromEntries(GITHUB_TOOLS.map((t) => [t.mcpName, BY_NAME[t.name]!]));

/** The tool names in a text as the agent CLIs know them (GetPullRequest → get_pull_request). */
function servedText(s: string): string {
    let r = s;
    // Longest first, so CommentOnPullRequest isn't read as part of another.
    for (const t of [...GITHUB_TOOLS].sort((a, b) => b.name.length - a.name.length)) r = r.replace(new RegExp(`\\b${t.name}\\b`, "g"), t.mcpName);
    return r;
}

/**
 * The GitHub tools for the agent CLIs, on Cavvy's MCP server. `run` takes a call through Cavvy's checks (rules, mode,
 * hooks, the reviewer, the user), as the same tool called by a model Cavvy runs: the CLIs allow Cavvy's tools unasked.
 */
export function githubServerTools(run: (tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, callId?: string) => Promise<ServerToolResult>): ServerTool[] {
    return GITHUB_TOOLS.map((spec) => {
        const tool = BY_NAME[spec.name]!;
        return {
            name: spec.mcpName,
            title: "heading" in spec && spec.heading ? spec.heading : spec.name.replace(/([a-z])([A-Z])/g, "$1 $2"),
            description: servedText(tool.description),
            inputSchema: spec.parameters,
            annotations: { readOnlyHint: spec.readOnly, destructiveHint: spec.name === "MergePullRequest", openWorldHint: true },
            call: (args, { signal, meta }) => run(tool, args, signal, typeof meta.callId === "string" ? meta.callId : undefined),
        };
    });
}

/** The name a GitHub tool has when served (MergePullRequest → merge_pull_request); undefined for any other tool. */
export function servedGithubName(tool: string): string | undefined {
    return SPECS[tool]?.mcpName;
}

/** A call of a served GitHub tool (mcp__cavvy__merge_pull_request) as the Cavvy tool it is, for the transcript. */
export function nativeGithubCall(served: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> } | undefined {
    const tool = BY_SERVED[served];
    return tool ? { name: tool.name, input } : undefined;
}

/** Whether a call (by the name its backend gave it) is of a served GitHub tool, which Cavvy runs its own hooks for. */
export function servedGithubTool(server: string | undefined, toolName: unknown): boolean {
    return Boolean(server) && typeof toolName === "string" && GITHUB_TOOLS.some((t) => toolName === `mcp__${server}__${t.mcpName}`);
}

export const GITHUB_INSTRUCTIONS = `# GitHub pull requests and issues (cavvy)

get_pull_request, list_pull_requests, read_check_log, get_issue and list_issues read GitHub as the user's account; comment_on_pull_request, review_pull_request, update_pull_request, request_reviewers, resolve_review_thread, merge_pull_request, create_issue, comment_on_issue and update_issue change it, for this folder's repositories only, and the user is asked first unless they've allowed it. Use these rather than gh in your shell. Approve, request changes or merge only when the user asked you to. ${UNTRUSTED_NOTE}`;


/** Whether a tool is one of the GitHub tools. */
export function isGithubTool(name: string): boolean {
    return SPECS[name] !== undefined;
}

/** Whether a tool is one of the GitHub tools that change something: a read-only agent never runs one. */
export function isGithubWrite(name: string): boolean {
    return SPECS[name]?.writes === true;
}
