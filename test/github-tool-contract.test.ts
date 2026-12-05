import { expect, test } from "bun:test";
import { GITHUB_TOOLS, githubCallMatches } from "../src/github/tool-contract";

test("reading tools are meta and read-only; writing ones execute and aren't", () => {
    for (const t of GITHUB_TOOLS) {
        expect(t.category).toBe(t.writes ? "execute" : "meta");
        expect(t.readOnly).toBe(!t.writes);
    }
});

test("merging, approving and requesting changes always ask in Auto and are never granted", () => {
    const tool = (n: string) => GITHUB_TOOLS.find((t) => t.name === n) as (typeof GITHUB_TOOLS)[number] & { autoAsks?: any; noGrant?: any };
    const merge = tool("MergePullRequest");
    expect(githubCallMatches(merge.autoAsks?.always, {})).toBe(true);
    expect(githubCallMatches(merge.noGrant, {})).toBe(true);
    const review = tool("ReviewPullRequest");
    for (const event of ["approve", "request_changes"]) {
        expect(githubCallMatches(review.autoAsks?.always, { event })).toBe(true);
        expect(githubCallMatches(review.noGrant, { event })).toBe(true);
    }
    expect(githubCallMatches(review.autoAsks?.always, { event: "comment" })).toBe(false);
    expect(githubCallMatches(review.noGrant, { event: "comment" })).toBe(false);
});

test("updates ask on a public repository only when they publish text, labels included", () => {
    const update = GITHUB_TOOLS.find((t) => t.name === "UpdateIssue") as { autoAsks?: any };
    expect(githubCallMatches(update.autoAsks?.public, { issue: 1, body: "x" })).toBe(true);
    // A label added is a word everyone reads: it counts. Assignees and labels taken off don't.
    expect(githubCallMatches(update.autoAsks?.public, { issue: 1, addLabels: ["bug"] })).toBe(true);
    expect(githubCallMatches(update.autoAsks?.public, { issue: 1, addLabels: [] })).toBe(false);
    expect(githubCallMatches(update.autoAsks?.public, { issue: 1, removeLabels: ["bug"], addAssignees: ["kim"] })).toBe(false);
});

test("names are unique, for Cavvy's models and on the MCP server", () => {
    expect(new Set(GITHUB_TOOLS.map((t) => t.name)).size).toBe(GITHUB_TOOLS.length);
    expect(new Set(GITHUB_TOOLS.map((t) => t.mcpName)).size).toBe(GITHUB_TOOLS.length);
});
