import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { component, node, renderer, text } from "../helpers/gui-render";
import { boundary } from "../helpers/render-boundary";
import { basename, firstChangedLine, plural, tildify } from "../../gui/src/lib/format";
import * as turnPlaces from "../../gui/src/lib/turn-places";
import { agentProvider } from "../../gui/src/lib/agent-marks";
import { editInFolder } from "../../gui/src/lib/edit-folder";

// The real ChangesCard (compiled from TurnView.tsx); only the server call and leaf widgets are stubbed.
const source = ["state/turn-changes.ts", "components/TurnView.tsx"]
    .map((file) => readFileSync(new URL("../../gui/src/" + file, import.meta.url), "utf8").replace(/^import [\s\S]*?;\n/gm, ""))
    .join("\n");
const calls: unknown[][] = [];
let fail = false;
let incomplete = false;
/** The turn was read whole, and couldn't be saved (a full disk). */
let unsaved = false;
/** The other worktrees the turn worked in, as the server records them; none unless a test sets them. */
let places: unknown[] | undefined;
let ownFiles = true;
/** Who else worked in the session's folder while the turn ran, as the server records them. */
let alsoHere: unknown[] | undefined;
let setAside: string | undefined;
let extraNotes: string[] | undefined;
let fileList: unknown[] | undefined;
/** The snapshot read every file the turn's edits wrote (GitChangesInfo.editsSeen). */
let editsSeen: true | undefined;
/** Holds the server's answers back until it settles. */
let hold: Promise<void> | undefined;
const [handleVersion, setHandleVersion] = solid.createSignal(0);
const [handleEpoch, setHandleEpoch] = solid.createSignal<string | undefined>("e1");
const [gitRefreshGen, setGitRefreshGen] = solid.createSignal(0);
const [ignoreWs, setIgnoreWs] = solid.createSignal(true);
const prefs = { get reviewIgnoreWhitespace() { return ignoreWs(); } };
const worktreeReviews: unknown[][] = [];
const reviews: unknown[][] = [];
const hunk = { header: "@@ -1,1 +1,1 @@", oldStart: 1, newStart: 4, lines: [{ kind: "add", text: "x", newLine: 4 }] };
const fetchGitChanges = async (...args: unknown[]) => {
    calls.push(args);
    await hold;
    if (fail) return { repo: true, turnId: args[4], error: "git failed", files: [] };
    return { repo: true, turnId: args[4], snapshotAvailable: !incomplete || unsaved, incomplete: incomplete || unsaved, notes: extraNotes ?? (incomplete ? ["Couldn't read the snapshot."] : []), setAside, more: 0, places, others: alsoHere, editsSeen, files: fileList ?? (ownFiles ? [{ path: "src/a.ts", status: "modified", added: 3, removed: 1, hunks: [hunk] }] : []) };
};
const stub = () => node("widget");
const app = { hello: { homeDir: "/home/u" }, sessions: [{ id: "s2", title: "Port the home screen" }], archived: [] };
const ChangesCard = component(source, "ChangesCard", {
    RenderBoundary: boundary(), fetchGitChanges, firstChangedLine, plural, basename, tildify, openReview: (...args: unknown[]) => void reviews.push(args), openInEditor() {}, editorReaches: () => true, openFileLabel: () => "Open in editor",
    openWorktreeReview: (...args: unknown[]) => void worktreeReviews.push(args),
    handleFor: () => { handleVersion(); return { epoch: handleEpoch() }; }, sessionReadReady: () => true, handleVersion, gitRefreshGen, prefs,
    ...turnPlaces, agentProvider, editInFolder, app, rowOf: (id: string) => app.sessions.find((s) => s.id === id),
    // The card's "+a −d" (blocks/DiffView.tsx Counts): only the sides that changed.
    Counts: (p: { added?: number; removed?: number }) => { const n = node("counts"); n.text = [p.added ? `+${p.added}` : "", p.removed ? `−${p.removed}` : ""].filter(Boolean).join(" "); return n; },
    // The design's "+a −d" (blocks/Activity.tsx Stat), as Counts above.
    Stat: (p: { added?: number; removed?: number }) => { const n = node("stat"); solid.createEffect(() => { n.text = [p.added ? `+${p.added}` : "", p.removed ? `−${p.removed}` : ""].filter(Boolean).join(" "); }); return n; },
    ExternalLink: stub,
    FileDiff: stub, SquareArrowOutUpRight: stub, Folder: stub, FolderGit2: stub, Info: stub, AlertTriangle: stub, ProviderIcon: stub, SplitPath: (p: { path: string }) => { const n = node("path"); n.text = p.path; return n; },
});
/** A command the turn ran: what it changed only a snapshot can say. */
const ran = { t: "tool", id: "r1", name: "Bash", status: "ok" };
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const mount = (turnId: number, sessionId = "s1", o: { busy?: () => boolean; blocks?: unknown[]; branch?: string; cwd?: string } = {}) => {
    const root = node("root");
    const dispose = renderer.render(() => ChangesCard({ turn: { id: `t${turnId}`, snapshotId: turnId, blocks: o.blocks ?? [] }, cwd: o.cwd ?? "/p", branch: o.branch, sessionId, get busy() { return o.busy?.() ?? false; } }), root);
    return { root, dispose };
};

test("a finished turn's changes card asks the server for its diff once, and keeps the file list without hunks", async () => {
    const first = mount(7);
    await settle();
    expect(calls).toHaveLength(1);
    expect(text(first.root)).toContain("1 changed file");
    expect(text(first.root)).toContain("src/a.ts");
    first.dispose();

    // Mounted again (switching back to the session): shown at once, nothing fetched.
    const again = mount(7);
    expect(text(again.root)).toContain("1 changed file");
    expect(text(again.root)).toContain("+3");
    await settle();
    expect(calls).toHaveLength(1);
    again.dispose();

    // Another turn, or the same snapshot id in another session, is its own entry.
    mount(8).dispose();
    mount(7, "s2").dispose();
    await settle();
    expect(calls).toHaveLength(3);
});

test("a failed diff isn't kept: the next card to mount asks again", async () => {
    calls.length = 0;
    fail = true;
    const a = mount(20);
    await settle();
    a.dispose();
    fail = false;
    const b = mount(20);
    await settle();
    expect(calls).toHaveLength(2);
    expect(text(b.root)).toContain("src/a.ts");
    b.dispose();
});

test("an incomplete read isn't kept either: once the snapshot reads, a reopened card shows it whole", async () => {
    calls.length = 0;
    incomplete = true;
    ownFiles = false;
    const a = mount(30, "s1", { blocks: [ran] });
    await settle();
    expect(text(a.root)).toContain("not recorded");
    // Its button shows what's uncommitted: of the turn there's no view.
    button(a.root, "Review changes").props.onClick();
    expect(reviews.at(-1)).toEqual([undefined, "uncommitted", undefined, undefined]);
    a.dispose();
    // A turn that ran nothing (a reply alone, a command declined) changed nothing: no card for it.
    for (const [id, blocks] of [[31, []], [32, [{ ...ran, status: "denied" }]]] as const) {
        const said = mount(id, "s1", { blocks: [...blocks] });
        await settle();
        expect(text(said.root)).toBe("");
        said.dispose();
    }
    // Nor has one that was read whole, and changed nothing, for not being saved.
    incomplete = false;
    unsaved = true;
    const whole = mount(33, "s1", { blocks: [ran] });
    await settle();
    expect(text(whole.root)).toBe("");
    whole.dispose();
    unsaved = false;
    calls.length = 2;
    ownFiles = true;
    const b = mount(30);
    await settle();
    // Asked once more while the first was mounted (idle, incomplete), then by the second.
    expect(calls).toHaveLength(3);
    expect(text(b.root)).not.toContain("not recorded");
    b.dispose();
});

const button = (root: ReturnType<typeof node>, label: string) => {
    const find = (n: any): any => (n.tag === "button" && text(n).trim() === label ? n : (n.children ?? []).map(find).find(Boolean));
    return find(root);
};

test("one other worktree: its files, its branch beside Review, and Review opens that worktree", async () => {
    ownFiles = false;
    places = [{ path: "/w/repo/.claude/worktrees/home", branch: "design/home-redesign", base: "main", files: 35, added: 2836, removed: 609, commits: 3, top: [{ path: "gui/src/components/Home.tsx", change: "modified", added: 140, removed: 82 }] }];
    const card = mount(40);
    await settle();
    const t = text(card.root);
    expect(t).toContain("35 changed files");
    expect(t).toContain("3 commits");
    expect(t).toContain("design/home-redesign");
    expect(t).toContain("gui/src/components/Home.tsx");
    expect(t).toContain("34 more files");
    button(card.root, "Review changes").props.onClick();
    expect(worktreeReviews.at(-1)).toEqual(["/w/repo/.claude/worktrees/home"]);
    card.dispose();
});

test("several places: a row each, the session's folder first, Review per row, and the rest folded", async () => {
    ownFiles = true;
    places = ["a", "b", "c", "d"].map((n, i) => ({ path: `/w/repo/.claude/worktrees/${n}`, branch: `agent/${n}`, base: "main", files: 10 - i, added: 1, removed: 0 }));
    const card = mount(41);
    await settle();
    const t = text(card.root);
    expect(t).toContain("Changes in 5 places");
    expect(t).toContain("This folder");
    expect(t).toContain("agent/a");
    expect(t).not.toContain("agent/d");
    expect(t).toContain("1 more place");
    const reviews = (n: any): any[] => [...(n.tag === "button" && text(n).trim() === "Review" ? [n] : []), ...(n.children ?? []).flatMap(reviews)];
    reviews(card.root)[1].props.onClick();
    expect(worktreeReviews.at(-1)).toEqual(["/w/repo/.claude/worktrees/a"]);
    card.dispose();
    places = undefined;
});

test("a worktree another session worked in too, while the turn ran a command there, says some changes may be theirs", async () => {
    ownFiles = false;
    places = [{ path: "/w/repo/.claude/worktrees/home", branch: "feat/home", from: "a".repeat(40), files: 2, added: 2, removed: 0, top: [{ path: "a.ts", change: "added", added: 1, removed: 0 }], others: [{ sessionId: "s2", label: "Old name" }] }];
    const card = mount(60);
    await settle();
    expect(text(card.root)).toContain("May include changes by Port the home screen, also working in feat/home.");
    card.dispose();
    places = undefined;
    ownFiles = true;
});

test("the session's own folder, where another session worked too while the turn ran, says some changes may be theirs", async () => {
    alsoHere = [{ sessionId: "s2", label: "Old name" }];
    const card = mount(61);
    await settle();
    expect(text(card.root)).toContain("src/a.ts");
    expect(text(card.root)).toContain("May include changes by Port the home screen, also working in this folder.");
    card.dispose();
    alsoHere = undefined;
});

test("a turn that ended while the session works on (a queued prompt runs) shows its changes then, not once all is done", async () => {
    calls.length = 0;
    const card = mount(50, "s1", { busy: () => true });
    await settle();
    expect(calls).toHaveLength(1);
    expect(text(card.root)).toContain("src/a.ts");
    card.dispose();
});

test("an answer without the turn's closing snapshot is asked for again once the session's idle", async () => {
    calls.length = 0;
    incomplete = true;
    const [busy, setBusy] = solid.createSignal(true);
    const card = mount(51, "s1", { busy });
    await settle();
    expect(calls).toHaveLength(1);
    incomplete = false;
    setBusy(false);
    await settle();
    expect(calls).toHaveLength(2);
    expect(text(card.root)).not.toContain("not recorded");
    card.dispose();
});

test("a snapshot that found none of the turn's edits (Git ignores the file) shows the edits, opened in the editor", async () => {
    calls.length = 0;
    ownFiles = false;
    const edit = { t: "tool", id: "c1", status: "ok", diff: { path: "build/app.js", status: "added", added: 1, removed: 0, hunks: [hunk] } };
    const card = mount(52, "s1", { blocks: [edit] });
    await settle();
    const t = text(card.root);
    expect(t).toContain("1 changed file");
    expect(t).toContain("build/app.js");
    // Nothing to review there: the reader's views don't have it.
    expect(button(card.root, "Review changes")).toBeUndefined();
    card.dispose();
    ownFiles = true;
});

// An agent edited a file and then put it back: the card said "1 changed file +2 −2" though the turn changed nothing.
test("edits the snapshot read and found nothing of (an edit and its undo): no card", async () => {
    calls.length = 0;
    ownFiles = false;
    editsSeen = true;
    const edit = (id: string) => ({ t: "tool", id, status: "ok", diff: { path: "/p/src/a.ts", status: "modified", added: 1, removed: 1, hunks: [hunk] } });
    const card = mount(53, "s1", { blocks: [edit("c1"), edit("c2")] });
    await settle();
    expect(calls).toHaveLength(1);
    expect(text(card.root)).toBe("");
    card.dispose();
    editsSeen = undefined;
    ownFiles = true;
});

// Drawn from the edits while the answer was on its way, an edit and its undo's card came and went.
test("a turn's card waits for its snapshot's answer: no card before it, the answer's files after", async () => {
    calls.length = 0;
    let answer!: () => void;
    hold = new Promise((r) => (answer = r));
    const edit = { t: "tool", id: "c1", status: "ok", diff: { path: "/p/src/a.ts", status: "modified", added: 9, removed: 9, hunks: [hunk] } };
    const card = mount(56, "s1", { blocks: [edit] });
    await settle();
    expect(calls).toHaveLength(1);
    expect(text(card.root)).toBe("");
    answer();
    hold = undefined;
    await settle();
    expect(text(card.root)).toContain("1 changed file");
    expect(text(card.root)).toContain("+3");
    expect(text(card.root)).not.toContain("+9");
    card.dispose();
});

// A Claude Code turn in Plan mode writes its plan under its own home and nothing in the project: the card listed the
// plan file as new while Turn N, This session and the header said nothing changed (#73).
test("an edit outside the session's folder (a CLI's plan file) isn't on the card", async () => {
    calls.length = 0;
    ownFiles = false;
    const plan = { t: "tool", id: "c3", status: "ok", diff: { path: "/home/u/.claude/plans/make-a-short-plan.md", status: "added", added: 9, removed: 0, hunks: [hunk] } };
    const tilde = { t: "tool", id: "c4", status: "ok", diff: { path: "~/.claude/plans/other-plan.md", status: "added", added: 2, removed: 0, hunks: [hunk] } };
    const card = mount(54, "s1", { blocks: [plan, tilde] });
    await settle();
    const t = text(card.root);
    expect(t).not.toContain("changed file");
    expect(t).not.toContain("plan");
    card.dispose();
    ownFiles = true;
});

test("an edit the turn made in another worktree it worked in is that worktree's row, not this folder's too", async () => {
    calls.length = 0;
    ownFiles = false;
    places = [{ path: "/p/.claude/worktrees/home", branch: "feat/home", from: "a".repeat(40), files: 1, added: 1, removed: 0, top: [{ path: "src/menu.ts", change: "added", added: 1, removed: 0 }], paths: ["src/menu.ts"] }];
    const edit = { t: "tool", id: "c2", status: "ok", diff: { path: ".claude/worktrees/home/src/menu.ts", status: "added", added: 1, removed: 0, hunks: [hunk] } };
    const card = mount(62, "s1", { blocks: [edit] });
    await settle();
    const t = text(card.root);
    // One worktree, one file: not "Changes in 2 places" with this folder listing the same edit.
    expect(t).toContain("1 changed file");
    expect(t).toContain("feat/home");
    expect(t).not.toContain("2 places");
    card.dispose();
    places = undefined;
    ownFiles = true;
});

test("places are named by what they are: this folder and its branch, the main checkout, another worktree", async () => {
    ownFiles = true;
    places = [{ path: "/w/cavvy", main: true, branch: "main", files: 3, added: 238, removed: 0, top: [] }];
    const card = mount(70, "s1", { branch: "feat/price-catalog" });
    await settle();
    const t = text(card.root);
    expect(t).toContain("This folder");
    expect(t).toContain("feat/price-catalog");
    expect(t).toContain("Main checkout");
    expect(t).not.toContain("cavvy");
    card.dispose();
    // One other place only: its title says it isn't this folder.
    ownFiles = false;
    const one = mount(71);
    await settle();
    expect(text(one.root)).toContain("3 changed files in the main checkout");
    one.dispose();
    places = [{ path: "/w/repo/.claude/worktrees/home", branch: "feat/home", files: 1, added: 1, removed: 0, top: [] }];
    const other = mount(72);
    await settle();
    expect(text(other.root)).toContain("1 changed file in another worktree");
    other.dispose();
    places = undefined;
    ownFiles = true;
});

test("edits only where Git doesn't look, beside another place: this folder's row has them, with no review of nothing", async () => {
    calls.length = 0;
    ownFiles = false;
    // This folder is a worktree inside the main checkout, which the turn also worked in.
    places = [{ path: "/w/repo", main: true, branch: "main", from: "a".repeat(40), files: 1, added: 1, removed: 0, top: [{ path: "src/x.ts", change: "added", added: 1, removed: 0 }] }];
    const edit = { t: "tool", id: "c3", status: "ok", diff: { path: "build/app.js", status: "added", added: 1, removed: 0, hunks: [hunk] } };
    const card = mount(80, "s1", { blocks: [edit], cwd: "/w/repo/.claude/worktrees/mine" });
    await settle();
    const t = text(card.root);
    expect(t).toContain("Changes in 2 places");
    expect(t).toContain("This folder");
    const reviews = (n: any): any[] => [...(n.tag === "button" && text(n).trim() === "Review" ? [n] : []), ...(n.children ?? []).flatMap(reviews)];
    // The main checkout's row only.
    expect(reviews(card.root)).toHaveLength(1);
    card.dispose();
    places = undefined;
    ownFiles = true;
});

test("an answer without the closing snapshot that comes once the session's idle is asked for again, once", async () => {
    calls.length = 0;
    incomplete = true;
    const card = mount(81);
    await settle();
    expect(calls).toHaveLength(2);
    await settle();
    expect(calls).toHaveLength(2);
    incomplete = false;
    card.dispose();
});

test("a place whose summary failed offers no review: it would open its whole branch", async () => {
    ownFiles = false;
    places = [{ path: "/w/repo/.claude/worktrees/home", branch: "feat/home" }];
    const card = mount(90);
    await settle();
    expect(text(card.root)).toContain("Changes in another worktree");
    expect(button(card.root, "Review changes")).toBeUndefined();
    card.dispose();
    places = undefined;
    ownFiles = true;
});

test("server restart/update (new epoch), whitespace toggle, and refresh invalidate kept turn cards and render setAside", async () => {
    calls.length = 0;
    fileList = [{ path: "src/a.ts", status: "modified", added: 79, removed: 12, at: 1, hunks: [] }];
    const card = mount(95);
    await settle();
    expect(calls).toHaveLength(1);
    expect(text(card.root)).toContain("+79");
    expect(text(card.root)).not.toContain("Excludes changes");

    // Server updates under the open window (new epoch): card refetches and displays updated counts + setAside.
    fileList = [{ path: "src/a.ts", status: "modified", added: 3, removed: 0, at: 1, hunks: [] }];
    setAside = "Excludes changes from a merge.";
    setHandleEpoch("e2");
    setHandleVersion((n) => n + 1);
    await settle();
    expect(calls).toHaveLength(2);
    expect(text(card.root)).toContain("+3");
    expect(text(card.root)).not.toContain("+79");
    expect(text(card.root)).toContain("Excludes changes from a merge.");

    // Reopening a session whose handle was evicted and recreated with a new epoch invalidates kept cards too.
    card.dispose();
    fileList = [{ path: "src/a.ts", status: "modified", added: 1, removed: 0, at: 1, hunks: [] }];
    setHandleEpoch("e3");
    const reopened = mount(95);
    await settle();
    expect(calls).toHaveLength(3);
    expect(text(reopened.root)).toContain("+1");
    expect(text(reopened.root)).not.toContain("+3");

    // Whitespace toggle invalidates and refetches.
    setIgnoreWs(false);
    await settle();
    expect(calls).toHaveLength(4);

    // Manual refresh invalidates and refetches.
    setGitRefreshGen((n) => n + 1);
    await settle();
    expect(calls).toHaveLength(5);

    reopened.dispose();
    fileList = undefined;
    setAside = undefined;
    setIgnoreWs(true);
    setHandleEpoch("e1");
});

test("merge-only turn renders setAside without an empty header, and worktree turns show setAside", async () => {
    calls.length = 0;
    ownFiles = false;
    setAside = "Excludes changes from a merge.";
    places = [{ path: "/w/repo/.claude/worktrees/ff", branch: "feat/ff", from: "a".repeat(40), files: 0, added: 0, removed: 0, paths: [], setAside: "Excludes changes from a merge." }];
    const mergeOnly = mount(96);
    await settle();
    const t1 = text(mergeOnly.root);
    expect(t1).toContain("Excludes changes from a merge.");
    expect(t1).not.toContain("0 changed");
    expect(t1).not.toContain("Review changes");
    mergeOnly.dispose();

    // Worktree turn with changes and setAside shows both the worktree header and the disclosure.
    places = [{ path: "/w/repo/.claude/worktrees/ff", branch: "feat/ff", from: "a".repeat(40), files: 1, added: 2, removed: 0, top: [{ path: "fix.ts", change: "modified", added: 2, removed: 0 }], setAside: "Excludes changes from a merge." }];
    const wtCard = mount(97);
    await settle();
    const t2 = text(wtCard.root);
    expect(t2).toContain("1 changed file in another worktree");
    expect(t2).toContain("Excludes changes from a merge.");
    wtCard.dispose();

    places = undefined;
    setAside = undefined;
    ownFiles = true;
});

test("a complete snapshot with a warning note (e.g. ambiguous reset) still displays the warning on the card", async () => {
    calls.length = 0;
    extraNotes = ["May include changes from a reset."];
    const card = mount(98);
    await settle();
    const t = text(card.root);
    expect(t).toContain("src/a.ts");
    expect(t).toContain("May include changes from a reset.");
    expect(t).not.toContain("May be incomplete");
    card.dispose();
    extraNotes = undefined;
});

test("a failed answer doesn't take a good one's place: the card keeps what it showed until it's read again", async () => {
    calls.length = 0;
    // A turn that changed files with a command only (no edit of its own to fall back on), and one with an edit.
    const edit = { t: "tool", id: "c4", status: "ok", diff: { path: "src/a.ts", status: "modified", added: 9, removed: 9, hunks: [hunk] } };
    const shell = mount(99), edited = mount(100, "s1", { blocks: [edit] });
    await settle();
    const shown = text(shell.root);
    expect(shown).toContain("1 changed file");
    expect(shown).toContain("+3");
    expect(text(edited.root)).toBe(shown);
    fail = true;
    // Refresh (or a commit made here), the whitespace toggle, a restarted server: each asks again.
    const asks = [() => setGitRefreshGen((n) => n + 1), () => setIgnoreWs(false), () => setHandleEpoch("e2")];
    for (const [i, ask] of asks.entries()) {
        ask();
        await settle();
        expect(calls).toHaveLength(4 + 2 * i);
        expect(text(shell.root)).toBe(shown);
        // Nor its edits' sum (+9 −9) in the snapshot's place.
        expect(text(edited.root)).toBe(shown);
    }
    // Read again once it works.
    fail = false;
    fileList = [{ path: "src/a.ts", status: "modified", added: 5, removed: 0, at: 1, hunks: [] }];
    setGitRefreshGen((n) => n + 1);
    await settle();
    expect(text(shell.root)).toContain("+5");
    expect(text(edited.root)).toContain("+5");
    shell.dispose();
    edited.dispose();
    fileList = undefined;
    setIgnoreWs(true);
    setHandleEpoch("e1");
});
