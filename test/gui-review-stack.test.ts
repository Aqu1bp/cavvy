// The diff reader's stacked files (gui/src/lib/review-stack.ts): which files have one side, what the view
// menu offers and calls each view, how tall a file not drawn yet is guessed to be, which file's header is
// stuck, and how far the scroll moves when files above the view change height.
import { describe, expect, test } from "bun:test";
import { anchorShift, cardAt, defaultScope, foldsSmoothly, oneSided, pieceDiffs, refusesScope, sessionShownBy, shownFor, SINCE, stackRows, viewBefore } from "../gui/src/lib/review-stack";
import { viewLabel, viewMenu, VIEWS } from "../gui/src/lib/review-menu";

const line = (t: "add" | "del" | "ctx") => ({ t, text: "x" });
const hunk = (lines: ReturnType<typeof line>[], oldStart = 1) => ({ oldStart, oldLines: 1, newStart: 1, newLines: 1, lines });

describe("one side", () => {
    test("a new, untracked or deleted file has one side: its own lines only", () => {
        expect(oneSided({ status: "added", change: "untracked", hunks: [hunk([line("add"), line("add")])] })).toBe(true);
        expect(oneSided({ status: "added", hunks: [hunk([line("add")])] })).toBe(true);
        expect(oneSided({ status: "deleted", change: "deleted", hunks: [hunk([line("del")])] })).toBe(true);
        // Nothing to draw (a binary file, a new empty one): one side all the same.
        expect(oneSided({ status: "added", change: "added", hunks: [] })).toBe(true);
    });

    test("an edit has two sides, and so does a new or deleted file whose lines say otherwise", () => {
        expect(oneSided({ status: "modified", change: "modified", hunks: [hunk([line("add")])] })).toBe(false);
        // A rename with edits, a type change: both sides are there.
        expect(oneSided({ status: "modified", change: "renamed", hunks: [hunk([line("del"), line("add")])] })).toBe(false);
        expect(oneSided({ status: "modified", change: "typechange", hunks: [hunk([line("add")])] })).toBe(false);
        // Git's change wins over the edit tools' status.
        expect(oneSided({ status: "added", change: "modified", hunks: [hunk([line("add")])] })).toBe(false);
        // A line of the other side (or context) would lose its number in one column: two sides.
        expect(oneSided({ status: "added", change: "added", hunks: [hunk([line("add"), line("ctx")])] })).toBe(false);
        expect(oneSided({ status: "deleted", hunks: [hunk([line("del"), line("add")])] })).toBe(false);
    });
});

describe("the view menu", () => {
    const turns = [
        { id: 4, prompt: "Bump the schema", startedAt: 1, endedAt: 2 },
        { id: 7, prompt: "Fix the docs", startedAt: 3, endedAt: 4 },
        { id: 9, prompt: "Plan the fix", startedAt: 5 },
    ];
    const rows = (m: ReturnType<typeof viewMenu>) => m.views.map((v) => [v.scope, v.label, v.on, v.disabled]);

    test("the button names the view, or the turn by its place in the session", () => {
        expect(viewLabel("session")).toBe("This session");
        expect(viewLabel("uncommitted")).toBe("Uncommitted");
        expect(viewLabel("branch")).toBe("Branch");
        expect(viewLabel("commit")).toBe("Commit");
        expect(viewLabel("last-turn")).toBe("Last turn");
        // Cavvy's record of its edits, outside a Git repository: the session's changes there.
        expect(viewLabel("cavvy")).toBe("This session");
        expect(viewLabel("turn", 7, turns)).toBe("Turn 2");
        // Not listed (yet): no number to give it.
        expect(viewLabel("turn", 12, turns)).toBe("Turn");
        expect(viewLabel("turn", undefined, undefined)).toBe("Turn");
        // Names only: what each covers is in docs/git.md, not in the menu.
        expect(Object.values(VIEWS).every((v) => Object.keys(v).join() === "label")).toBe(true);
    });

    test("at home, a turn finished: This session, Uncommitted, Branch; the recorded turns newest first, a running one not yet pickable", () => {
        const m = viewMenu({ place: { scope: "turn" }, turnId: 7, repo: true, turns, busy: true, branch: "main", base: "origin/main", session: true });
        expect(rows(m)).toEqual([
            ["session", "This session", false, undefined],
            ["uncommitted", "Uncommitted", false, undefined],
            ["branch", "Branch", false, undefined],
        ]);
        // Branch has a second line: what it's compared with. No Last turn (the newest Turn N), no Commit row (Branch's picker).
        expect(m.views.map((v) => v.desc)).toEqual([undefined, undefined, "vs origin/main"]);
        expect(m.turns.map((t) => [t.id, t.label, t.on, Boolean(t.disabled)])).toEqual([
            [9, "Turn 3", false, true],
            [7, "Turn 2", true, false],
            [4, "Turn 1", false, false],
        ]);
        // Not running (the turn ended without its end recorded): pickable, as today.
        expect(viewMenu({ place: { scope: "uncommitted" }, repo: true, turns, busy: false, session: true }).turns[0]!.disabled).toBeUndefined();
        expect(viewMenu({ place: { scope: "session" }, repo: true, turns, busy: false, session: true }).views[0]!.on).toBe(true);
        // A commit picked from Branch's picker: the Commit view, no row checked; any row picked leaves it.
        expect(viewMenu({ place: { scope: "commit" }, repo: true, busy: false, session: true }).views.some((v) => v.on)).toBe(false);
    });

    test("at home, nothing finished yet: This session can't be picked, and Uncommitted is what's shown", () => {
        const m = viewMenu({ place: { scope: "session" }, repo: true, turns: [{ id: 9, prompt: "Plan the fix", startedAt: 5 }], busy: true, session: false });
        expect(rows(m)).toEqual([
            ["session", "This session", false, "Nothing recorded yet"],
            ["uncommitted", "Uncommitted", true, undefined],
            ["branch", "Branch", false, undefined],
        ]);
        expect(m.views[0]!.desc).toBe("Nothing recorded yet");
    });

    test("a server that can't show This session (an older one, or no answer yet): today's menu, Uncommitted shown, no error", () => {
        // An older server's answer has no sessionShown: it says nothing, so there's nothing to say either way.
        const old = { repo: true, scope: "uncommitted" as const, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, turns };
        expect(sessionShownBy(old)).toBeUndefined();
        // Nor does a failed answer, or another worktree's.
        expect(sessionShownBy({ ...old, sessionShown: false, error: "Unknown changes scope" })).toBeUndefined();
        expect(sessionShownBy({ ...old, sessionShown: true, worktree: "/repo/wt" })).toBeUndefined();
        expect(sessionShownBy({ ...old, sessionShown: true })).toBe(true);
        expect(sessionShownBy({ ...old, sessionShown: false })).toBe(false);
        const m = viewMenu({ place: { scope: "session" }, repo: true, turns, busy: false, session: sessionShownBy(old) });
        expect(rows(m)).toEqual([
            ["uncommitted", "Uncommitted", true, undefined],
            ["branch", "Branch", false, undefined],
        ]);
        expect(m.views.some((v) => v.disabled)).toBe(false);
        // An older server reached after a newer one said yes refuses the scope by name: that's what's forgotten.
        expect(refusesScope(Object.assign(new Error("Unknown changes scope"), { code: "invalid" }))).toBe(true);
        expect(refusesScope(Object.assign(new Error("Not connected"), { code: "disconnected" }))).toBe(false);
        expect(refusesScope(Object.assign(new Error("turnId must be a checkpoint id"), { code: "invalid" }))).toBe(false);
        expect(refusesScope(undefined)).toBe(false);
    });

    test("another worktree: Uncommitted and Branch only, no turns", () => {
        // Where the reader doesn't say This session can be had (an older server's answers): Git's views.
        const m = viewMenu({ place: { worktree: "/repo/wt", scope: "branch" }, repo: true, turns, busy: false, session: undefined });
        expect(rows(m)).toEqual([
            ["uncommitted", "Uncommitted", false, undefined],
            ["branch", "Branch", true, undefined],
        ]);
        expect(m.turns).toEqual([]);
    });

    test("the worktree the session's latest changes are in has This session too, before Git's views", () => {
        // The reader says so for that worktree (ReviewPane): what its own folder has doesn't matter there.
        const m = viewMenu({ place: { worktree: "/repo/wt", scope: "session" }, repo: true, turns, busy: false, session: true });
        expect(rows(m)).toEqual([
            ["session", "This session", true, undefined],
            ["uncommitted", "Uncommitted", false, undefined],
            ["branch", "Branch", false, undefined],
        ]);
        expect(m.turns).toEqual([]);
    });

    test("outside a Git repository: This session, Cavvy's record of its edits, is all there is", () => {
        for (const session of [undefined, false]) {
            const m = viewMenu({ place: { scope: "session" }, repo: false, reason: "Not a Git repository.", turns: undefined, busy: false, session });
            expect(rows(m)).toEqual([["cavvy", "This session", true, undefined]]);
            expect(m.turns).toEqual([]);
        }
    });
});

describe("the view opened", () => {
    test("This session once the server says it has something to show; else, or with a server that never says, Uncommitted", () => {
        expect(defaultScope(true)).toBe("session");
        expect(defaultScope(false)).toBe("uncommitted");
        expect(defaultScope(undefined)).toBe("uncommitted");
        // The place keeps This session; it's shown as Uncommitted until there's something to show, and then as itself.
        expect(shownFor("session", undefined)).toBe("uncommitted");
        expect(shownFor("session", false)).toBe("uncommitted");
        expect(shownFor("session", true)).toBe("session");
        for (const scope of ["uncommitted", "branch", "commit", "turn"] as const) expect(shownFor(scope, false)).toBe(scope);
    });

});

describe("the stack", () => {
    test("a file not drawn yet is as many rows as DiffView draws: its lines, and a header for each hunk after the file's top", () => {
        expect(stackRows({ hunks: [hunk([line("add"), line("add")])] })).toBe(2);
        expect(stackRows({ hunks: [hunk([line("ctx")], 10)] })).toBe(2);
        expect(stackRows({ hunks: [hunk([line("ctx"), line("add")]), hunk([line("del")], 40)] })).toBe(4);
        // Its hunks still to come (deferred): guessed from its counts, with some context.
        expect(stackRows({ hunks: [], added: 10, removed: 5 })).toBe(21);
        expect(stackRows({ hunks: [] })).toBe(0);
        // Deferred and not counted: a screenful, so files waiting for their hunks aren't all fetched at once.
        expect(stackRows({ hunks: [], added: 0, removed: 0, deferred: true })).toBe(24);
    });

    test("folding is smooth for ordinary files, instant for very long ones", () => {
        expect(foldsSmoothly(40)).toBe(true);
        expect(foldsSmoothly(400)).toBe(true);
        expect(foldsSmoothly(401)).toBe(false);
    });

    test("the file under a point: the last one starting at or above it", () => {
        const tops = [0, 100, 250, 900];
        const at = (y: number) => cardAt(tops.length, (i) => tops[i]!, y);
        expect(at(-1)).toBe(-1);
        expect(at(0)).toBe(0);
        expect(at(99)).toBe(0);
        expect(at(100)).toBe(1);
        expect(at(899)).toBe(2);
        expect(at(5000)).toBe(3);
        expect(cardAt(0, () => 0, 10)).toBe(-1);
    });

    test("files above the view that change height move the scroll by as much; the one in view and those below don't", () => {
        // In view from 1000: a file above grew by 300 (drawn at last), one further up shrank by 50.
        expect(anchorShift([{ top: 0, before: 400, after: 350 }, { top: 350, before: 200, after: 500 }], 1000)).toBe(250);
        // The file the view is in (it keeps its own rows in place) and files below: nothing.
        expect(anchorShift([{ top: 900, before: 600, after: 900 }], 1000)).toBe(0);
        expect(anchorShift([{ top: 1400, before: 100, after: 900 }], 1000)).toBe(0);
        // Ending right at the view's top is above it.
        expect(anchorShift([{ top: 600, before: 400, after: 420 }], 1000)).toBe(20);
        // Tops are taken after the change: a file below one that grew is still found above the view.
        expect(anchorShift([{ top: 0, before: 100, after: 400 }, { top: 400, before: 500, after: 520 }], 700)).toBe(320);
        expect(anchorShift([], 10)).toBe(0);
    });

    test("a page that got shorter than the view's place: files are placed against where the view was, not the page's end", () => {
        // At 75,158 when a file over the view lost 18,012: the page now ends at 69,140, where the view was pulled to.
        const from = viewBefore(69_140, 75_158, 75_150, 69_140);
        expect(from).toBe(75_158);
        // The file ended above where the view was (not above the page's new end): the view goes up by what it lost.
        expect(from + anchorShift([{ top: 26_981, before: 48_166, after: 30_154 }], from)).toBe(57_146);
        expect(anchorShift([{ top: 26_981, before: 48_166, after: 30_154 }], 69_140)).toBe(0);
        // The pull's own scroll event came first: where the view was is the event before it.
        expect(viewBefore(69_140, 69_140, 75_158, 69_140)).toBe(75_158);
        // Not at the page's end: the view is where it says it is, whatever was seen (scrolled since, up or down).
        expect(viewBefore(4_000, 5_000, 6_000, 69_140)).toBe(4_000);
        expect(viewBefore(4_000, 4_000, 5_000, 69_140)).toBe(4_000);
        // At the end, having come down to it or been there: nothing pulled it.
        expect(viewBefore(69_140, 69_140, 69_140, 69_140)).toBe(69_140);
        expect(viewBefore(69_140, 69_140, 60_000, 69_140)).toBe(69_140);
        expect(viewBefore(69_140, 60_000, 50_000, 69_140)).toBe(69_140);
    });
});

describe("a file drawn in pieces", () => {
    const mk = (text: string) => ({ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ t: "add" as const, text, b: 1 }] });
    test("each piece is a diff of its own: its hunks out of the file's, in order, with its counts and its note", () => {
        const file = { path: "a.txt", status: "modified" as const, added: 3, removed: 1, hunks: [mk("one"), mk("two"), mk("three")], pieces: [{ label: "Turn 1", hunks: 2, added: 2, removed: 0 }, { label: "Turn 3", hunks: 1, added: 1, removed: 1 }, { label: "Turn 4", hunks: 0, added: 0, removed: 0, note: "Binary file" }] };
        const pieces = pieceDiffs(file)!;
        expect(pieces.map((p) => [p.label, p.diff.hunks.map((h) => h.lines[0]!.text), p.diff.added, p.diff.removed, p.diff.note])).toEqual([["Turn 1", ["one", "two"], 2, 0, undefined], ["Turn 3", ["three"], 1, 1, undefined], ["Turn 4", [], 0, 0, "Binary file"]]);
        // Every hunk of the file's is in one piece, and the pieces' counts are the file's.
        expect(pieces.flatMap((p) => p.diff.hunks)).toEqual(file.hunks);
        expect([pieces.reduce((n, p) => n + p.diff.added, 0), pieces.reduce((n, p) => n + p.diff.removed, 0)]).toEqual([file.added, file.removed]);
        // A piece isn't itself in pieces.
        expect(pieces.every((p) => !("pieces" in p.diff))).toBe(true);
    });
    test("a file drawn as one diff has none, and a label's row is counted in its height", () => {
        expect(pieceDiffs({ hunks: [mk("one")], added: 1, removed: 0 })).toBeUndefined();
        expect(stackRows({ hunks: [mk("one"), mk("two")], pieces: [{}, {}] })).toBe(stackRows({ hunks: [mk("one"), mk("two")] }) + 2);
    });
    test("the mark's words", () => {
        expect(SINCE).toEqual({ changed: "Changed since", gone: "Not in folder" });
    });
});
