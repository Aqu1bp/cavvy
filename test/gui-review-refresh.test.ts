// The review's Refresh (components/ReviewPane.tsx refresh): every view of the session's changes is asked again, the
// header's Changes too, not the review's alone. An edit made outside showed in the review and the header kept the
// count from before, until the next turn.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";

const source = readFileSync(new URL("../gui/src/components/ReviewPane.tsx", import.meta.url), "utf8");
const from = source.indexOf("    const refresh = () => {");
const body = source.slice(from, source.indexOf("\n    };\n", from) + 7);

test("Refresh in the review asks every view of the changes again", () => {
    const asked: string[] = [];
    const deps = {
        refreshGitChanges: () => asked.push("every view"),
        refetchGit: () => asked.push("the review's"),
        refetchWorktrees: () => asked.push("worktrees"),
        refetchCavvy: () => asked.push("cavvy"),
        away: () => false,
        shownScope: () => "uncommitted",
    };
    const refresh = new Function(...Object.keys(deps), `${body}; return refresh;`)(...Object.values(deps));
    refresh();
    expect(asked).toEqual(["every view"]);
});

// The header's Changes said +93 while the review beside it, opened a moment later, said +118: the turn's last edit went
// to a file it had already changed, and the header only asked again when the number of changed files went up.
test("opening the review asks the views beside it again, and every edit asks them all again", () => {
    const state = readFileSync(new URL("../gui/src/state/changes.ts", import.meta.url), "utf8");
    // Opening: before the review's own first read, so both read the folder as it is then.
    expect(state).toContain("export const readerOpened = () => setOutside((n) => n + 1);");
    expect(source).toContain("    readerOpened();\n    const listingFiles = useFileChanges(");
    const reader = readFileSync(new URL("../gui/src/state/file-diff.ts", import.meta.url), "utf8");
    expect(reader).toContain("const [git] = useGitChanges(handle, scope, from, which, worktree, sha, { first: true })");
    // A view that isn't This session is asked again on what the folder's changes are keyed by: each edit among it.
    const key = state.slice(state.indexOf("export function useGitChanges("));
    expect(key).toMatch(/n: handle\(\)\.view\.state\.filesChanged, edits: handle\(\)\.view\.state\.edits, busy: handle\(\)\.view\.state\.busy, side: [^}]*outside: changedOutside\(\) \}/);
});
