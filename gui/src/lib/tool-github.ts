// The pull request or issue a tool call is about, so its row's title can open it on the GitHub page. Loaded with
// the window (a row asks for each call it draws): kept to what that needs.

import type { ToolBlock } from "@shared/protocol";
import { toolKind } from "./tool-words";

export interface ToolTarget {
    kind: "pr" | "issue";
    number: number;
    /** Named by a github.com link: maybe not one of the folder's repositories. */
    repo?: string;
    /** One just made: its page on github.com, as the call's answer gives it. */
    url?: string;
}

/** A number, `#12`, or a github.com link to one, as the tools take them. */
function refOf(ref: unknown): { number: number; repo?: string } | undefined {
    const text = typeof ref === "number" ? String(ref) : typeof ref === "string" ? ref.trim() : "";
    const n = /^#?(\d{1,9})$/.exec(text);
    if (n) return Number(n[1]) > 0 ? { number: Number(n[1]) } : undefined;
    const u = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d{1,9})(?:[/?#].*)?$/i.exec(text);
    return u && Number(u[3]) > 0 ? { repo: `${u[1]}/${u[2]!.replace(/\.git$/i, "")}`, number: Number(u[3]) } : undefined;
}

/**
 * Cavvy's own tools about one pull request (`pr`) or one issue (`issue`): GetPullRequest, CommentOnIssue,
 * ReadCheckLog, RequestReviewers, ResolveReviewThread, CreatePullRequest… Not the lists, which are about none, nor
 * another server's tool of a like name (mcp__github__…).
 */
export function toolGithub(t: ToolBlock): ToolTarget | undefined {
    const name = toolKind(t.name);
    if (t.agent || name.includes("_") || name.startsWith("List") || !/PullRequest|Issue|CheckLog|Review/.test(name)) return undefined;
    const kind = name.includes("Issue") ? "issue" : "pr";
    // Those that make the one they're about know it once they've answered.
    const made = name.startsWith("Create");
    if (made && t.status !== "ok") return undefined;
    // The one it names; else the one its answer starts with ("#12 open": the branch's own, or the one just made).
    const named = made ? undefined : refOf(t.input?.[kind]);
    if (named) return { kind, ...named };
    const answered = t.status === "ok" && /^#(\d{1,9})\b/.exec(t.summary ?? "");
    if (!answered) return undefined;
    const number = Number(answered[1]);
    // One just made is in the repository its answer links to (the push's, which needn't be the folder's first): the
    // link the answer gives on a line of its own ("Opened owner/name#12: <link>", for an issue), not one in a title.
    const m = made && new RegExp(`^(?:Opened \\S+#${number}: )?(https://github\\.com/([\\w.-]+/[\\w.-]+)/${kind === "pr" ? "pull" : "issues"}/${number})$`, "m").exec(t.output ?? "");
    return m ? { kind, number, repo: m[2], url: m[1] } : { kind, number };
}
