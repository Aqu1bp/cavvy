// The agent's GitHub tools, as a contract: names, what each takes, and how it's permitted (docs/pull-requests.md,
// "Agent tools"). src/tools/github-tools.ts builds the tools from this list (descriptions, previews, running them
// through GitHubApi); the MCP server offers each to the agent CLIs under `mcpName`, through Agent.runServed so
// Cavvy's checks run (the CLIs allow Cavvy's MCP tools without asking). Nothing here runs.
//
// Permissions (src/permissions/checker.ts):
// - A tool that reads (`writes: false`) is category "meta" and read-only: it runs in every mode, Plan included, as
//   WatchPullRequest does.
// - One that writes is category "execute": Manual and Accept edits ask, Plan refuses, Bypass runs it, Auto asks its
//   reviewer except where `autoAsks` says the user is asked every time. Each is in ONE_CALL_APPROVAL: a yes covers
//   the call it answered, as shown (the same text, pull request and head), as GitPush's covers its commit.
// - `noGrant` calls are never offered "Don't ask again", in any mode, and in Auto they ask even past an allow rule.
// - Writes go only to the session folder's own GitHub repositories (GhContext.repos): a pull request or issue URL
//   naming another repository is refused for writing, in every mode, Bypass included. Reading stays open.

import type { JsonSchema, ToolCategory } from "../tools/types";
import type { GhDiffSide, GhIssueReason, GhMergeMethod, GhReviewEvent } from "./types";

/** Calls named by a tool's input: all of them (true), or those whose input `key` is one of `values`. */
export type GithubCalls = true | { key: string; values: readonly string[] };

export interface GithubToolSpec {
    name: string;
    /** Its name for the agent CLIs, on Cavvy's MCP server (mcp__cavvy__<mcpName>). */
    mcpName: string;
    /** "meta" for reading, "execute" for writing. */
    category: Extract<ToolCategory, "meta" | "execute">;
    readOnly: boolean;
    /** It changes something on GitHub. */
    writes: boolean;
    /**
     * In Auto, the user is asked every time rather than the reviewer deciding. `always`: these calls, whatever the
     * repository. `public`: these calls when the repository is public (text everyone can read, sent to its
     * watchers, that can't be taken back), as GitPush asks.
     */
    autoAsks?: { always?: GithubCalls; public?: GithubCalls };
    /** These calls never offer "Don't ask again" (no grant, no rule suggested), and in Auto ask past an allow rule. */
    noGrant?: GithubCalls;
    /**
     * The rule "Don't ask again" suggests, when it isn't the bare name: `ReviewPullRequest(comment)`, from this input
     * key's value, so allowing comment reviews doesn't allow approvals.
     */
    ruleKey?: string;
    /** The permission prompt's heading. */
    heading?: string;
    parameters: JsonSchema;
}

/** A pull request: its number or github.com URL; omitted, the current branch's. */
const pr = { type: ["string", "integer"], description: "Pull request number or github.com URL; omit for this branch's" } as const;
const issue = { type: ["string", "integer"], description: "Issue number or github.com URL" } as const;
const logins = (what: string) => ({ type: "array", items: { type: "string" }, description: what }) as const;
const side = { type: "string", enum: ["old", "new"], description: "old: a deleted line's number in the old file; new (default): a line of the new file" } as const;

export const GITHUB_TOOLS = [
    // Reading
    {
        name: "GetPullRequest",
        category: "meta",
        readOnly: true,
        mcpName: "get_pull_request",
        writes: false,
        parameters: {
            type: "object",
            properties: {
                pr,
                include: { type: "array", items: { type: "string", enum: ["conversation", "checks", "files", "diff"] }, description: "What to read besides the summary (default: conversation and checks)" },
                path: { type: "string", description: "With diff: only this file's diff" },
            },
        },
    },
    {
        name: "ListPullRequests",
        category: "meta",
        readOnly: true,
        mcpName: "list_pull_requests",
        writes: false,
        parameters: {
            type: "object",
            properties: {
                query: { type: "string", description: "GitHub search filters, e.g. 'is:open review-requested:@me' (default: is:open)" },
                limit: { type: "integer", minimum: 0, maximum: 100, description: "At most this many (default 30); 0 for only how many match" },
            },
        },
    },
    {
        name: "ReadCheckLog",
        category: "meta",
        readOnly: true,
        mcpName: "read_check_log",
        writes: false,
        parameters: {
            type: "object",
            properties: {
                pr,
                check: { type: "string", description: "The check's name as GetPullRequest lists it, or its id" },
                tail: { type: "integer", minimum: 50, maximum: 5000, description: "Lines from the end (default 400)" },
            },
            required: ["check"],
        },
    },
    {
        name: "GetIssue",
        category: "meta",
        readOnly: true,
        mcpName: "get_issue",
        writes: false,
        parameters: { type: "object", properties: { issue }, required: ["issue"] },
    },
    {
        name: "ListIssues",
        category: "meta",
        readOnly: true,
        mcpName: "list_issues",
        writes: false,
        parameters: {
            type: "object",
            properties: {
                query: { type: "string", description: "GitHub search filters, e.g. 'is:open label:bug assignee:@me' (default: is:open)" },
                limit: { type: "integer", minimum: 0, maximum: 100, description: "At most this many (default 30); 0 for only how many match" },
            },
        },
    },

    // Pull requests
    {
        name: "CommentOnPullRequest",
        category: "execute",
        readOnly: false,
        mcpName: "comment_on_pull_request",
        writes: true,
        autoAsks: { public: true },
        heading: "Comment on a pull request",
        parameters: {
            type: "object",
            properties: {
                pr,
                body: { type: "string", description: "The comment (Markdown)" },
                path: { type: "string", description: "A line comment: the file, as the diff names it" },
                line: { type: "integer", minimum: 1, description: "With path: the line (the last one of a range)" },
                startLine: { type: "integer", minimum: 1, description: "With path and line: the range's first line" },
                side,
                replyTo: { type: "string", description: "A review thread's id (from GetPullRequest): reply in it instead" },
                review: { type: "boolean", description: "With replyTo: add the reply to your pending review rather than posting it now" },
            },
            required: ["body"],
        },
    },
    {
        name: "ReviewPullRequest",
        category: "execute",
        readOnly: false,
        mcpName: "review_pull_request",
        writes: true,
        autoAsks: { always: { key: "event", values: ["approve", "request_changes"] }, public: true },
        noGrant: { key: "event", values: ["approve", "request_changes"] },
        ruleKey: "event",
        heading: "Review a pull request",
        parameters: {
            type: "object",
            properties: {
                pr,
                event: { type: "string", enum: ["comment", "approve", "request_changes"], description: "The review's verdict" },
                body: { type: "string", description: "The review's summary (Markdown); needed for request_changes and for a comment with no line comments" },
                comments: {
                    type: "array",
                    description: "Line comments, submitted with the review",
                    items: {
                        type: "object",
                        properties: { path: { type: "string" }, line: { type: "integer", minimum: 1 }, startLine: { type: "integer", minimum: 1 }, side, body: { type: "string" } },
                        required: ["path", "line", "body"],
                    },
                },
            },
            required: ["event"],
        },
    },
    {
        name: "UpdatePullRequest",
        category: "execute",
        readOnly: false,
        mcpName: "update_pull_request",
        writes: true,
        autoAsks: { public: { key: "text", values: ["title", "body"] } },
        heading: "Update a pull request",
        parameters: {
            type: "object",
            properties: {
                pr,
                title: { type: "string" },
                body: { type: "string", description: "The new description, whole (Markdown)" },
                base: { type: "string", description: "The branch to merge into instead" },
                draft: { type: "boolean", description: "true: back to draft; false: ready for review" },
                state: { type: "string", enum: ["open", "closed"], description: "Close it, or reopen it" },
            },
        },
    },
    {
        name: "RequestReviewers",
        category: "execute",
        readOnly: false,
        mcpName: "request_reviewers",
        writes: true,
        heading: "Request reviewers",
        parameters: {
            type: "object",
            properties: { pr, add: logins("Logins to ask; a team as org/slug"), remove: logins("Logins whose request to take back") },
        },
    },
    {
        name: "ResolveReviewThread",
        category: "execute",
        readOnly: false,
        mcpName: "resolve_review_thread",
        writes: true,
        heading: "Resolve a review thread",
        parameters: {
            type: "object",
            properties: { pr, thread: { type: "string", description: "The thread's id (from GetPullRequest)" }, resolved: { type: "boolean", description: "false: unresolve it (default true)" } },
            required: ["thread"],
        },
    },
    {
        name: "MergePullRequest",
        category: "execute",
        readOnly: false,
        mcpName: "merge_pull_request",
        writes: true,
        autoAsks: { always: true },
        noGrant: true,
        heading: "Merge a pull request",
        parameters: {
            type: "object",
            properties: {
                pr,
                method: { type: "string", enum: ["merge", "squash", "rebase"], description: "Default: the repository's default" },
                auto: { type: "boolean", description: "true: merge once its requirements are met (auto-merge, or the merge queue); false: turn auto-merge off" },
                deleteBranch: { type: "boolean", description: "Delete the head branch once merged" },
                subject: { type: "string", description: "The merge or squash commit's subject" },
                body: { type: "string", description: "The merge or squash commit's body" },
            },
        },
    },

    // Issues
    {
        name: "CreateIssue",
        category: "execute",
        readOnly: false,
        mcpName: "create_issue",
        writes: true,
        autoAsks: { public: true },
        heading: "Open an issue",
        parameters: {
            type: "object",
            properties: { title: { type: "string" }, body: { type: "string", description: "Markdown" }, labels: logins("Label names"), assignees: logins("Logins") },
            required: ["title"],
        },
    },
    {
        name: "CommentOnIssue",
        category: "execute",
        readOnly: false,
        mcpName: "comment_on_issue",
        writes: true,
        autoAsks: { public: true },
        heading: "Comment on an issue",
        parameters: { type: "object", properties: { issue, body: { type: "string", description: "Markdown" } }, required: ["issue", "body"] },
    },
    {
        name: "UpdateIssue",
        category: "execute",
        readOnly: false,
        mcpName: "update_issue",
        writes: true,
        autoAsks: { public: { key: "text", values: ["title", "body"] } },
        heading: "Update an issue",
        parameters: {
            type: "object",
            properties: {
                issue,
                title: { type: "string" },
                body: { type: "string", description: "The new description, whole (Markdown)" },
                state: { type: "string", enum: ["open", "closed"] },
                reason: { type: "string", enum: ["completed", "not_planned", "duplicate"], description: "Why it's closed (default completed)" },
                duplicateOf: { type: "integer", description: "With reason duplicate: the issue it duplicates" },
                addLabels: logins("Label names to add"),
                removeLabels: logins("Label names to take off"),
                addAssignees: logins("Logins to assign"),
                removeAssignees: logins("Logins to unassign"),
            },
            required: ["issue"],
        },
    },
] as const satisfies readonly GithubToolSpec[];

export type GithubToolName = (typeof GITHUB_TOOLS)[number]["name"];

// What each tool's run() receives (as the model sends it: validate before use).
type PrRef = string | number;
export interface GetPullRequestInput { pr?: PrRef; include?: ("conversation" | "checks" | "files" | "diff")[]; path?: string }
export interface ListPullRequestsInput { query?: string; limit?: number }
export interface ReadCheckLogInput { pr?: PrRef; check: string; tail?: number }
export interface GetIssueInput { issue: PrRef }
export interface ListIssuesInput { query?: string; limit?: number }
export interface CommentOnPullRequestInput { pr?: PrRef; body: string; path?: string; line?: number; startLine?: number; side?: GhDiffSide; replyTo?: string; review?: boolean }
export interface ReviewPullRequestInput { pr?: PrRef; event: GhReviewEvent; body?: string; comments?: { path: string; line: number; startLine?: number; side?: GhDiffSide; body: string }[] }
export interface UpdatePullRequestInput { pr?: PrRef; title?: string; body?: string; base?: string; draft?: boolean; state?: "open" | "closed" }
export interface RequestReviewersInput { pr?: PrRef; add?: string[]; remove?: string[] }
export interface ResolveReviewThreadInput { pr?: PrRef; thread: string; resolved?: boolean }
export interface MergePullRequestInput { pr?: PrRef; method?: GhMergeMethod; auto?: boolean; deleteBranch?: boolean; subject?: string; body?: string }
export interface CreateIssueInput { title: string; body?: string; labels?: string[]; assignees?: string[] }
export interface CommentOnIssueInput { issue: PrRef; body: string }
export interface UpdateIssueInput {
    issue: PrRef;
    title?: string;
    body?: string;
    state?: "open" | "closed";
    reason?: GhIssueReason;
    duplicateOf?: number;
    addLabels?: string[];
    removeLabels?: string[];
    addAssignees?: string[];
    removeAssignees?: string[];
}

export interface GithubToolInputs {
    GetPullRequest: GetPullRequestInput;
    ListPullRequests: ListPullRequestsInput;
    ReadCheckLog: ReadCheckLogInput;
    GetIssue: GetIssueInput;
    ListIssues: ListIssuesInput;
    CommentOnPullRequest: CommentOnPullRequestInput;
    ReviewPullRequest: ReviewPullRequestInput;
    UpdatePullRequest: UpdatePullRequestInput;
    RequestReviewers: RequestReviewersInput;
    ResolveReviewThread: ResolveReviewThreadInput;
    MergePullRequest: MergePullRequestInput;
    CreateIssue: CreateIssueInput;
    CommentOnIssue: CommentOnIssueInput;
    UpdateIssue: UpdateIssueInput;
}

// Every tool has an input type, and every input type a tool.
type _Covers = [GithubToolName] extends [keyof GithubToolInputs] ? ([keyof GithubToolInputs] extends [GithubToolName] ? true : never) : never;
export const githubToolsCovered: _Covers = true;

/**
 * Whether `calls` names this call. For `public` on UpdatePullRequest and UpdateIssue, `key: "text"` names the
 * inputs that publish text: a call that sets any of `values` (title, body).
 */
export function githubCallMatches(calls: GithubCalls | undefined, input: Record<string, unknown>): boolean {
    if (!calls) return false;
    if (calls === true) return true;
    if (calls.key === "text") return calls.values.some((k) => typeof input[k] === "string");
    return calls.values.includes(String(input[calls.key] ?? ""));
}
