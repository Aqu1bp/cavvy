// A finished turn's changes card in the cases recent fixes were about: the server's answer for the turn
// (session.gitChanges, scope "turn", summary), the turn's own calls, and what the card shows from them.
// test/fixtures/gui-turn-card.ts draws each with the real ChangesCard; test/turn-card.test.ts decides each
// with gui/src/lib/turn-card.ts alone, as a front end without Solid does.
import type { AgentRun, Block, GitChangesInfo } from "../../src/server/protocol";

export const HOME = "/home/u";

/** The card as a reader sees it: its head, its rows, its notes. Undefined: no card. */
export type CardSummary =
    | {
          title: string;
          /** The head's "· 2 commits" and the like. */
          sub?: string[];
          /** The head's "+a −d". */
          stat?: string;
          /** One other worktree's branch, beside Review. */
          branch?: string;
          /** The head has "Review changes". */
          review: boolean;
          /** "path [tag] +a −d", then "editor" when it has Open in editor. */
          files?: string[];
          /** A place each: "name | branch | who | files | +a −d | Review". */
          rows?: string[];
          more?: string;
          /** "text", then " (tooltip)" when it has one. */
          notes: string[];
      }
    | undefined;

export interface CardCase {
    name: string;
    /** The turn's number in its session's snapshots (each case its own, so none is read from another's). */
    snapshotId: number;
    blocks?: Block[];
    /** What the server answered; undefined: it hasn't. */
    view?: Partial<GitChangesInfo> & { error?: string };
    cwd?: string;
    branch?: string;
    agents?: AgentRun[];
    expect: CardSummary;
    /** What the clicks open: the head's Review, the first file, its Open in editor. Drawn card only. */
    clicks?: string[];
}

const hunk = { oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: [{ t: "del", a: 3, text: "x" }, { t: "add", b: 3, text: "y" }] };
/** An edit call that went through, with its diff. */
export const edit = (id: string, path: string, added: number, removed: number, status: "added" | "modified" | "deleted" = "modified"): Block =>
    ({ t: "tool", id, name: "Edit", title: `Edit(${path})`, status: "ok", input: { file_path: path }, diff: { path, status, added, removed, hunks: [hunk] } }) as unknown as Block;
const bash = (id: string, command: string): Block => ({ t: "tool", id, name: "Bash", title: `Bash(${command})`, status: "ok", input: { command } }) as unknown as Block;
const file = (path: string, added: number, removed: number, o: Record<string, unknown> = {}) => ({ path, status: "modified", change: "modified", added, removed, hunks: [], ...o });
const answer = (o: Partial<GitChangesInfo> & { error?: string } = {}) => ({ repo: true, scope: "turn", snapshotAvailable: true, more: 0, bases: [], files: [], ...o }) as Partial<GitChangesInfo>;
const agent = (id: string, description: string, turnId: string, blocks: Block[]): AgentRun =>
    ({ id, turnId, description, agentType: "general-purpose", status: "done", startedAt: 0, toolCount: blocks.length, tokens: 0, blocks }) as unknown as AgentRun;

const SHA = "a".repeat(40);
const parse = edit("a1", "/p/.claude/worktrees/agent-1/src/parse.ts", 5, 0);
const agentPlace = { path: "/p/.claude/worktrees/agent-1", branch: "agent/fix", from: SHA, files: 2, added: 5, removed: 0, top: [{ path: "src/parse.ts", change: "modified" as const, added: 5, removed: 0 }] };

export const CASES: CardCase[] = [
    {
        name: "a turn that changed files with shell commands only: the snapshot's files, to review",
        snapshotId: 101,
        blocks: [bash("c1", "bun run gen")],
        view: answer({ files: [file("src/gen.ts", 12, 0, { status: "added", change: "added" }), file("src/b.ts", 2, 1)] as never }),
        expect: { title: "2 changed files", stat: "+14 −1", review: true, files: ["src/gen.ts [new] +12 editor", "src/b.ts +2 −1 editor"], notes: [] },
        clicks: ["review(-, turn, 101)", "review(src/gen.ts, turn, 101)", "editor(src/gen.ts)"],
    },
    {
        name: "an edit then its undo, from a server that doesn't say what its snapshot read: the edits' sum, opened in the editor",
        snapshotId: 102,
        blocks: [edit("c1", "src/a.ts", 1, 1), edit("c2", "src/a.ts", 1, 1)],
        view: answer(),
        expect: { title: "1 changed file", stat: "+2 −2", review: false, files: ["src/a.ts +2 −2 editor"], notes: [] },
        clicks: ["editor(src/a.ts, 3)", "editor(src/a.ts, 3)"],
    },
    {
        name: "a file the turn moved: one row under its new name, tagged renamed with the old",
        snapshotId: 103,
        blocks: [bash("c1", "git mv src/old.ts src/new.ts")],
        view: answer({ files: [file("src/new.ts", 0, 0, { change: "renamed", from: "src/old.ts" })] as never }),
        expect: { title: "1 changed file", review: true, files: ["src/new.ts [renamed: Renamed from src/old.ts] editor"], notes: [] },
        clicks: ["review(-, turn, 103)", "review(src/new.ts, turn, 103)", "editor(src/new.ts)"],
    },
    {
        name: "a merge left in conflict, a rebase's pick left on its branch: the turn's own lines, and what the folder no longer has",
        snapshotId: 104,
        blocks: [bash("c1", "git rebase main")],
        view: answer({
            files: [
                file("src/conflict.ts", 1, 0),
                file("src/picked.ts", 3, 1, { since: "changed", pieces: [{ label: "Turn 2", hunks: 1, added: 3, removed: 1 }] }),
                file("src/dropped.ts", 0, 2, { status: "deleted", change: "deleted", since: "gone" }),
            ] as never,
        }),
        expect: { title: "3 changed files", stat: "+4 −3", review: true, files: ["src/conflict.ts +1 editor", "src/picked.ts [changed since] +3 −1 editor", "src/dropped.ts [deleted] [not in folder] −2"], notes: [] },
        clicks: ["review(-, turn, 104)", "review(src/conflict.ts, turn, 104)", "editor(src/conflict.ts)"],
    },
    {
        name: "a rebase set aside and nothing of the turn's own: no changed files, and why",
        snapshotId: 105,
        blocks: [bash("c1", "git pull --rebase")],
        view: answer({ setAside: "Excludes changes from a rebase." }),
        expect: { title: "No changed files", review: false, notes: ["Excludes changes from a rebase."] },
    },
    {
        name: "a rebase set aside beside the turn's own work: the work, and the line",
        snapshotId: 106,
        blocks: [bash("c1", "git pull --rebase")],
        view: answer({ setAside: "Excludes changes from a rebase.", files: [file("src/x.ts", 4, 0)] as never }),
        expect: { title: "1 changed file", stat: "+4", review: true, files: ["src/x.ts +4 editor"], notes: ["Excludes changes from a rebase."] },
        clicks: ["review(-, turn, 106)", "review(src/x.ts, turn, 106)", "editor(src/x.ts)"],
    },
    {
        name: "a sub-agent's work in its own worktree beside the turn's: a row each, with who worked there",
        snapshotId: 107,
        blocks: [bash("c1", "bun test")],
        agents: [agent("ag1", "Fix the parser", "t107", [parse])],
        view: answer({ files: [file("src/a.ts", 3, 1)] as never, places: [agentPlace] }),
        expect: { title: "Changes in 2 places", sub: ["3 files"], stat: "+8 −1", review: false, rows: ["This folder |  |  | 1 file | +3 −1 | Review", "agent-1 | agent/fix | Fix the parser | 2 files | +5 | Review"], notes: [] },
    },
    {
        name: "a sub-agent's work in its own worktree only: that worktree's files, its branch beside Review",
        snapshotId: 108,
        agents: [agent("ag1", "Fix the parser", "t108", [parse])],
        view: answer({ places: [agentPlace] }),
        expect: { title: "2 changed files in another worktree", stat: "+5", branch: "agent/fix", review: true, files: ["src/parse.ts +5"], more: "1 more file", notes: [] },
        clicks: ["worktree(/p/.claude/worktrees/agent-1, -, -, 108)", "worktree(/p/.claude/worktrees/agent-1, src/parse.ts, -, 108)"],
    },
    {
        name: "a CLI's plan file under ~/ (however written) and nothing else: no card",
        snapshotId: 109,
        blocks: [edit("c1", "~/.claude/plans/plan.md", 9, 0, "added"), edit("c2", `${HOME}/.claude/plans/other.md`, 2, 0, "added")],
        view: answer(),
        expect: undefined,
    },
    {
        name: "edits outside the session's folder and in another worktree: only that worktree's row",
        snapshotId: 110,
        blocks: [edit("c1", "/elsewhere/notes.md", 3, 0), edit("c2", ".claude/worktrees/home/src/menu.ts", 1, 0, "added")],
        view: answer({ places: [{ path: "/p/.claude/worktrees/home", branch: "feat/home", from: SHA, files: 1, added: 1, removed: 0, top: [{ path: "src/menu.ts", change: "added", added: 1, removed: 0 }] }] }),
        expect: { title: "1 changed file in another worktree", stat: "+1", branch: "feat/home", review: true, files: ["src/menu.ts [new] +1"], notes: [] },
        clicks: ["worktree(/p/.claude/worktrees/home, -, -, 110)", "worktree(/p/.claude/worktrees/home, src/menu.ts, -, 110)"],
    },
    {
        name: "an incomplete snapshot with files: the files, and how many paths it left out",
        snapshotId: 111,
        view: answer({ incomplete: true, notes: ["Not captured: assets/big.bin (too large)", "Not captured: tmp/x"], files: [file("src/a.ts", 3, 1)] as never }),
        expect: { title: "1 changed file", stat: "+3 −1", review: true, files: ["src/a.ts +3 −1 editor"], notes: ["2 paths not captured (Not captured: assets/big.bin (too large)\nNot captured: tmp/x)"] },
        clicks: ["review(-, turn, 111)", "review(src/a.ts, turn, 111)", "editor(src/a.ts)"],
    },
    {
        name: "an incomplete snapshot with nothing: says so, still to review",
        snapshotId: 112,
        view: answer({ incomplete: true, snapshotAvailable: false, notes: ["Couldn't read the snapshot."] }),
        expect: { title: "Turn snapshot incomplete", review: true, notes: ["Snapshot incomplete (Couldn't read the snapshot.)"] },
        clicks: ["review(-, turn, 112)"],
    },
    {
        name: "a snapshot that found nothing where the turn's edits wrote (Git ignores it): the edits, opened in the editor",
        snapshotId: 113,
        blocks: [edit("c1", "build/app.js", 1, 0, "added")],
        view: answer(),
        expect: { title: "1 changed file", stat: "+1", review: false, files: ["build/app.js [new] +1 editor"], notes: [] },
        clicks: ["editor(build/app.js, 3)", "editor(build/app.js, 3)"],
    },
    {
        name: "more changed files than listed: counted in the title, six shown, the rest behind a button",
        snapshotId: 114,
        view: answer({ more: 5, files: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => file(`src/f${n}.ts`, 1, 0)) as never }),
        expect: { title: "13 changed files", stat: "+8", review: true, files: [1, 2, 3, 4, 5, 6].map((n) => `src/f${n}.ts +1 editor`), more: "2 more files", notes: [] },
        clicks: ["review(-, turn, 114)", "review(src/f1.ts, turn, 114)", "editor(src/f1.ts)"],
    },
    {
        name: "an error answer with the turn's edits: the edits, reviewed as uncommitted",
        snapshotId: 115,
        blocks: [edit("c1", "src/a.ts", 1, 1)],
        view: { error: "git failed", repo: true, files: [] } as never,
        expect: { title: "1 changed file", stat: "+1 −1", review: true, files: ["src/a.ts +1 −1 editor"], notes: [] },
        clicks: ["review(src/a.ts, uncommitted)", "review(src/a.ts, uncommitted)", "editor(src/a.ts, 3)"],
    },
    {
        name: "an error answer and no edits: no card",
        snapshotId: 116,
        blocks: [bash("c1", "ls")],
        view: { error: "git failed", repo: true, files: [] } as never,
        expect: undefined,
    },
    {
        name: "an edit then its undo, the snapshot having read the file: no card",
        snapshotId: 117,
        blocks: [edit("c1", "src/a.ts", 1, 1), edit("c2", "src/a.ts", 1, 1)],
        view: answer({ editsSeen: true }),
        expect: undefined,
    },
    {
        name: "the turn's edits before the server has answered: no card yet",
        snapshotId: 118,
        blocks: [edit("c1", "src/a.ts", 1, 1)],
        expect: undefined,
    },
    {
        name: "notes and nothing else (a path not captured, the snapshot complete): the note, with no head",
        snapshotId: 119,
        view: answer({ notes: ["Not captured: big.bin"] }),
        expect: { title: "", review: false, notes: ["1 path not captured (Not captured: big.bin)"] },
    },
];
