// A turn's changes card lists the turn's own edits only where they're in the session's folder (gui/src/lib/edit-folder.ts).
// A Plan-mode turn of Claude Code that changed nothing in the project listed the plan file Claude Code wrote under its
// own home ("1 changed file +9", the file as new) while Turn N, This session and the header said no changes (#73).
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { editInFolder } from "../gui/src/lib/edit-folder";

const home = "/Users/me", cwd = "/Users/me/code/app";

test("a CLI's plan file in its home isn't the project's, however its path is written", () => {
    expect(editInFolder("/Users/me/.claude/plans/make-a-short-plan.md", cwd, [], home)).toBe(false);
    expect(editInFolder("~/.claude/plans/make-a-short-plan.md", cwd, [], home)).toBe(false);
    // Nor is any other file outside the folder, one beside it with a name it starts with included.
    expect(editInFolder("/Users/me/code/app2/a.ts", cwd, [], home)).toBe(false);
    expect(editInFolder("/etc/hosts", cwd, [], home)).toBe(false);
});

test("an edit in the folder is the folder's, unless another worktree inside it has it", () => {
    expect(editInFolder("src/a.ts", cwd, [], home)).toBe(true);
    expect(editInFolder("./a.ts", cwd, [], home)).toBe(true);
    expect(editInFolder(`${cwd}/.env`, cwd, [], home)).toBe(true);
    expect(editInFolder(`${cwd}/.claude/worktrees/wt/a.ts`, cwd, [`${cwd}/.claude/worktrees/wt`], home)).toBe(false);
    // This folder is a worktree inside a main checkout the turn also worked in: its own edits are still its own.
    const wt = `${cwd}/.claude/worktrees/wt`;
    expect(editInFolder("a.ts", wt, [cwd], home)).toBe(true);
    expect(editInFolder(`${cwd}/b.ts`, wt, [cwd], home)).toBe(false);
});

test("the card's own edits go through it", () => {
    const view = readFileSync(new URL("../gui/src/components/TurnView.tsx", import.meta.url), "utf8");
    expect(view).toContain("turnChanges(p.turn).filter((f) => editInFolder(f.path, p.cwd, others, app.hello?.homeDir))");
});
