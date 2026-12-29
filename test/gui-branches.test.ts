import { expect, test } from "bun:test";
import type { GitBranchList, SessionSummary } from "../src/server/protocol";
import { createBranchSearch, pullRequestRows } from "../gui/src/lib/branches";

const list: GitBranchList = {
    current: "main", suggested: "topic",
    local: [
        { name: "one", worktree: "/work" },
        { name: "main", upstream: "origin/main" },
        { name: "gone", worktree: "/old", worktreeGone: true },
        { name: "two", worktree: "/work/nested" },
    ],
    remote: [{ name: "origin/main" }, { name: "origin/other" }],
};

test("the newest matching session per worktree respects path components, nested paths, ties, archive and machine", () => {
    let reads = 0;
    const session = (id: string, cwd: string, updatedAt: number, machine = "Mac", archived = false): SessionSummary => ({
        id, get cwd() { reads++; return cwd; }, title: id, projectName: "Test", createdAt: 1, updatedAt, machine, archived,
        status: "idle", messages: 1, pinned: false, settled: false, live: true, model: "mock:opus",
    });
    const sessions = [
        session("early", "/work", 1), session("latest", "/work/nested/src", 4), session("tie", "/work/nested", 4),
        session("gone", "/work/nested", 8, "Mac", true), session("remote", "/work/nested", 10, "Other"),
        session("sibling", "/work-other", 11),
    ];
    const search = createBranchSearch(() => list, () => sessions, "Mac");
    const all = search("")!;
    expect(all.rows.map((r) => r.kind)).toEqual(["current", "local", "worktree", "worktree", "remote"]);
    expect(all.rows.map((r) => r.branch.name)).toEqual(["main", "gone", "one", "two", "origin/other"]);
    expect(all.rows.flatMap((r) => r.kind === "worktree" ? r.session?.id : [])).toEqual(["latest", "latest"]);
    expect(all.suggested).toBe("topic");
    const before = reads;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThanOrEqual(sessions.length);
    for (const q of ["o", "on", "One", "one", "  #25 ", "25"]) search(q);
    expect(reads).toBe(before);
    expect(search(" oNe ")?.rows.map((r) => r.branch.name)).toEqual(["gone", "one"]);
    expect(search("One")?.create).toBe("One");
    expect(search(" one ")?.create).toBeUndefined();
    expect(search("#25")).toMatchObject({ pr: 25, create: undefined });
    expect(search("25")).toMatchObject({ pr: undefined, create: "25" });
});

test("no worktrees means no session reads", () => {
    const search = createBranchSearch(() => ({ local: [{ name: "main" }], remote: [] }), () => { throw new Error("unnecessary lookup"); });
    expect(search("a")?.rows).toHaveLength(1);
});

test("an exact pull request wins over newer prefix matches before Enter", () => {
    const prs = [42, 44, 4].map((number) => ({ number, title: "Fix", branch: "topic", author: "dev", draft: false, fork: false }));
    for (const query of ["#4", "4"]) {
        expect(pullRequestRows({ repo: "example/project", prs }, query).map((r) => r.ref)).toEqual(["#4", "#42", "#44"]);
    }
});

test("PR choices preserve the repository, search metadata and allow unlisted numbers", () => {
    const prs = { repo: "Example/Project", prs: [
        { number: 42, title: "Add review", branch: "notes", author: "tester", draft: true, fork: true },
    ] };
    for (const text of ["42", "#42", "ADD", "notes", " Tester "]) {
        expect(pullRequestRows(prs, text)).toEqual([{ label: "#42 Add review", ref: "#42", key: "42", desc: "tester · notes · Draft · From a fork", end: undefined }]);
    }
    const url = "https://github.com/example/project/pull/42/files";
    expect(pullRequestRows(prs, url)[0]).toMatchObject({ ref: url, key: "42" });
    const other = url.replace("project", "another");
    expect(pullRequestRows(prs, other)).toEqual([{ label: "Pull request #42", ref: other, desc: "example/another", key: "n42", unlisted: true }]);
    expect(pullRequestRows(prs, url.replace("project", ".."))).toEqual([]);
    expect(pullRequestRows(undefined, " 99 ")[0]).toMatchObject({ key: "n99", ref: "99" });
});
