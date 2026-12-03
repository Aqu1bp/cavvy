// The pull request or issue a tool call is about (gui/src/lib/tool-github.ts): what its row's title opens.

import { expect, test } from "bun:test";
import type { ToolBlock } from "../src/server/protocol";
import { toolGithub } from "../gui/src/lib/tool-github";

const tool = (name: string, input: Record<string, unknown>, more: Partial<ToolBlock> = {}) => ({ type: "tool", id: "t1", name, input, status: "ok", ...more }) as ToolBlock;

test("a call names its pull request or issue by number, #n or a github.com link", () => {
    expect(toolGithub(tool("GetPullRequest", { pr: 12 }))).toEqual({ kind: "pr", number: 12 });
    expect(toolGithub(tool("CommentOnIssue", { issue: "#45", body: "x" }))).toEqual({ kind: "issue", number: 45 });
    expect(toolGithub(tool("ReviewPullRequest", { pr: "https://github.com/acme/app/pull/7#discussion_r1" }))).toEqual({ kind: "pr", number: 7, repo: "acme/app" });
    expect(toolGithub(tool("GetIssue", { issue: "github.com/acme/app.git/issues/3" }))).toEqual({ kind: "issue", number: 3, repo: "acme/app" });
    // Through Cavvy's own server, under its other name.
    expect(toolGithub(tool("mcp__cavvy__watch_pull_request", { pr: "12" }))).toEqual({ kind: "pr", number: 12 });
});

test("with none named, the one its answer starts with: the branch's own, or the one just made", () => {
    expect(toolGithub(tool("GetPullRequest", {}, { summary: "#31 open" }))).toEqual({ kind: "pr", number: 31 });
    expect(toolGithub(tool("CreatePullRequest", { title: "Add a thing" }, { summary: "#32 Add a thing" }))).toEqual({ kind: "pr", number: 32 });
    expect(toolGithub(tool("CreateIssue", { title: "It breaks" }, { summary: "#9" }))).toEqual({ kind: "issue", number: 9 });
    // One just made is in the repository its answer links to, on a line of its own: not a link its title holds,
    // whatever that one's number.
    const made = "Opened pull request #32 (open): https://github.com/other/repo/pull/32\nhttps://github.com/acme/fork/pull/32\n\nWatching https://github.com/acme/fork/pull/32/checks";
    expect(toolGithub(tool("CreatePullRequest", { title: "https://github.com/other/repo/pull/32" }, { summary: "#32 https://github.com/other/repo/pull/32", output: made }))).toEqual({ kind: "pr", number: 32, repo: "acme/fork", url: "https://github.com/acme/fork/pull/32" });
    // Its answer not loaded: the number alone.
    expect(toolGithub(tool("CreatePullRequest", { title: "x" }, { summary: "#32 x", output: "Opened pull request #32 (open): https://github.com/other/repo/pull/32" }))).toEqual({ kind: "pr", number: 32 });
    expect(toolGithub(tool("CreateIssue", { title: "It breaks" }, { summary: "#9", output: "Opened acme/app#9: https://github.com/acme/app/issues/9" }))).toEqual({ kind: "issue", number: 9, repo: "acme/app", url: "https://github.com/acme/app/issues/9" });
    // Not made yet, or refused: nothing to open. A title that starts with a number names nothing.
    expect(toolGithub(tool("CreatePullRequest", { title: "#5 again" }, { status: "running" }))).toBeUndefined();
    expect(toolGithub(tool("CreateIssue", { title: "x" }, { status: "error", summary: "#9 isn't yours" }))).toBeUndefined();
    expect(toolGithub(tool("GetPullRequest", {}, { status: "error", summary: "#31 isn't in acme/app" }))).toBeUndefined();
});

test("nothing for a list, another tool's `pr`, a sub-agent's call, or what isn't a reference", () => {
    expect(toolGithub(tool("ListPullRequests", { query: "is:open" }, { summary: "3 pull requests" }))).toBeUndefined();
    expect(toolGithub(tool("mcp__github__get_pull_request", { pr: 12 }))).toBeUndefined();
    expect(toolGithub(tool("GetPullRequest", { pr: 12 }, { agent: true } as Partial<ToolBlock>))).toBeUndefined();
    expect(toolGithub(tool("GetPullRequest", { pr: "the latest one" }))).toBeUndefined();
    expect(toolGithub(tool("GetPullRequest", { pr: "https://example.com/acme/app/pull/7" }))).toBeUndefined();
    expect(toolGithub(tool("GetPullRequest", { pr: 0 }))).toBeUndefined();
});
