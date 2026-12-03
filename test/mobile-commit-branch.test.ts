// When the phone's commit sheet offers a new branch (mobile/src/git/commit-branch.ts): as the machine says, else by
// the desktop's rule.

import { expect, test } from "bun:test";
import { branchWarning } from "../mobile/src/git/commit-branch";

test("the machine's word wins over the name", () => {
    expect(branchWarning({ repo: true, head: { branch: "main", onDefault: false, detached: false } })).toBeUndefined();
    expect(branchWarning({ repo: true, head: { branch: "trunk", onDefault: true, detached: false } })).toBe("This is the default branch.");
    expect(branchWarning({ repo: true, head: { sha: "abc", onDefault: false, detached: true } })).toBe("This commit won't be on a branch.");
});

test("an older machine: the desktop's rule", () => {
    expect(branchWarning({ repo: true, head: { branch: "main" } })).toBe("This is the default branch.");
    expect(branchWarning({ repo: true, head: { branch: "dev" }, defaultBase: "origin/dev" })).toBe("This is the default branch.");
    expect(branchWarning({ repo: true, head: { branch: "main" }, defaultBase: "origin/trunk" })).toBeUndefined();
    expect(branchWarning({ repo: true, head: { sha: "abc" } })).toBe("This commit won't be on a branch.");
});

test("no repository: nothing to say", () => {
    expect(branchWarning({ repo: false })).toBeUndefined();
    expect(branchWarning(undefined)).toBeUndefined();
});
