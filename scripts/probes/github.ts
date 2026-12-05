// Records GitHub's answers to src/github's queries, scrubbed, as fixtures for test/github-*.test.ts:
//
//   bun scripts/probes/github.ts --repo <owner/name> [--out test/fixtures/github]
//
// The repository should be a throwaway one set up as docs/pull-requests.md's piece 1 describes (pull requests #1
// small with statuses and a review, #2 draft, #3 conflicting, #6 in a 3-deep stack, #8 large; issue #9 with labels).
// Its owner and name, the login, and every node id are replaced by placeholders; read what it wrote before
// committing it (AGENTS.md, "It's public").

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scrub, scrubAlso } from "./lib";
import { ISSUE_DETAIL, ISSUE_LIST, ISSUE_TEMPLATES, PR_DETAIL, PR_FILES, PR_LIST, contextQuery } from "../../src/github/queries";

const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
};
const repo = arg("repo");
const out = arg("out") ?? "test/fixtures/github";
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error("Usage: bun scripts/probes/github.ts --repo <owner/name> [--out <dir>]");
    process.exit(2);
}
const [owner, name] = repo.split("/") as [string, string];
const viewer = JSON.parse(execFileSync("gh", ["api", "user"], { encoding: "utf-8" })).login as string;
scrubAlso(repo, "octo/sandbox");
scrubAlso(owner, "octo");
scrubAlso(name, "sandbox");
scrubAlso(viewer, "octo");

const ids = new Map<string, string>();
/** Node ids (PR_kwDO…, MDQ6…) as <kind>_<n>: they name the account's repository and objects. */
function scrubIds(text: string): string {
    // Comments' and reviews' numbers, in their links (#issuecomment-…, #pullrequestreview-…, #discussion_r…): 1, 2, …
    text = text.replace(/#(issuecomment-|pullrequestreview-|discussion_r)(\d+)/g, (_, kind: string, n: string) => {
        if (!ids.has(n)) ids.set(n, String(ids.size + 1));
        return `#${kind}${ids.get(n)}`;
    });
    return text.replace(/\b([A-Z]{1,6})_kw[A-Za-z0-9_-]{6,}\b/g, (id, kind: string) => {
        if (!ids.has(id)) ids.set(id, `${kind}_${ids.size + 1}`);
        return ids.get(id)!;
    });
}

function query(q: string, variables: Record<string, unknown>): unknown {
    const r = execFileSync("gh", ["api", "graphql", "--input", "-"], { input: JSON.stringify({ query: q, variables }), encoding: "utf-8" });
    return JSON.parse(r);
}

function save(file: string, v: unknown) {
    mkdirSync(out, { recursive: true });
    const text = scrubIds(JSON.stringify(scrub(v), null, 1));
    writeFileSync(join(out, file), `${text}\n`);
    console.log(`wrote ${join(out, file)}`);
}

save("context.json", query(contextQuery(1), { o0: owner, n0: name }));
for (const n of [1, 2, 3, 6, 8]) save(`pr-${n}.json`, query(PR_DETAIL, { owner, name, number: n }));
save("pr-1-files.json", query(PR_FILES, { owner, name, number: 1, after: null }));
save("pr-list.json", query(PR_LIST, { q: `repo:${repo} is:pr is:open sort:updated-desc`, first: 50, after: null, want: `repo:${repo} is:pr is:open review-requested:@me`, wantFirst: 100 }));
save("issue-9.json", query(ISSUE_DETAIL, { owner, name, number: 9 }));
save("issue-list.json", query(ISSUE_LIST, { q: `repo:${repo} is:issue sort:updated-desc`, first: 50, after: null }));
save("issue-templates.json", query(ISSUE_TEMPLATES, { owner, name }));
save("pr-1-files-rest.json", JSON.parse(execFileSync("gh", ["api", `repos/${repo}/pulls/1/files?per_page=100`], { encoding: "utf-8" })));
