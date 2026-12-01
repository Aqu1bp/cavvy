import { boundary } from "../helpers/render-boundary";
import { tip } from "../../gui/src/lib/tip";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import * as format from "../../gui/src/lib/format";
import * as live from "../../gui/src/lib/live-line";
import * as notices from "../../gui/src/lib/notices";
import { splitComments } from "../../gui/src/lib/review-comments";
import * as cards from "../../gui/src/lib/cards";

// Compile the actual turn, its live line and activity grouping; replace only leaf widgets and
// the DOM boundary. The real Solid renderer maintains child order and removal.
const read = (file: string) => readFileSync(new URL(`../../gui/src/${file}`, import.meta.url), "utf8").replace(/^import [\s\S]*?;\n/gm, "");
const source = read("components/TurnView.tsx");
const activity = read("components/blocks/Activity.tsx");
const grouping = activity.slice(activity.indexOf("export function groupBlocks"), activity.indexOf("// ---------------------------------------------------------------------------"));
const [clock, setClock] = solid.createSignal(61_000);
const [opened, setOpened] = solid.createSignal<Record<string, boolean>>({});
const folds = { get: (id: string) => opened()[id], set: (id: string, open: boolean) => setOpened({ ...opened(), [id]: open }) };
const stub = () => node("widget");
const prefs = { showThinking: true, expandActivity: false, motion: "instant" };
const scope = {
    RenderBoundary: boundary(undefined, (e) => console.error(e)), splitComments,
    ...format, ...live, ...notices, ...cards, now: clock, prefs, findReveal: () => undefined,
    // Each state here is a moment of its own, long after the last: the line moves on at once (its dwell is gui-fast-pacing's).
    dwellLeft: () => 0,
    ActivityGroup: stub, Markdown: stub, CopyButton: stub, Spinner: stub, Thinking: stub, Notice: stub,
    // The drawn tooltips (lib/tip.ts), and the app with no server hello (no home folder to name files from).
    tip, app: {},
    // The run's line (Activity.tsx): here just what it opens into, the steps' rows.
    WorkRun: (p: any) => p.children,
    // A running command opens to its row's block (Activity.tsx), kept in the rows' folds.
    LiveCommandBody: (p: any) => { const n = node("cmd-body"); n.props.class = "cmd-body"; solid.createRenderEffect(() => (n.text = String(p.tool.progress ?? ""))); return n; },
    useCardFolds: () => folds,
    ...Object.fromEntries(["Brain", "ChevronRight", "SquareTerminal", "Info", "AlertCircle", "AlertTriangle", "Square", "GitFork", "Hand", "Clock", "CornerDownRight", "RotateCcw", "BellRing", "MessageSquareText", "FileText"].map((n) => [n, stub])),
};
const { LiveLine, motionMs } = component(`${read("components/LiveLine.tsx")}\nconst both = { LiveLine, motionMs };`, "both", scope);
const TurnView = component(grouping + source, "TurnView", { ...scope, LiveLine, motionMs });
// Archived: no changes card (it asks the server for the turn's diff).
const [turn, setTurn] = solid.createSignal<any>({ id: "turn", status: "running", archived: true, startedAt: 1000, prompt: { text: "go" }, blocks: [] });
const [state, setState] = solid.createSignal<any>({ id: "session", busy: true, interactions: [], activity: { label: "Thinking", since: 50_000 } });
const [last, setLast] = solid.createSignal(true);
const [held, setHeld] = solid.createSignal(false);
let keepWorkOpen = false;
const openChanges: boolean[] = [];
const root = node("root");
const dispose = renderer.render(() => TurnView({ get turn() { return turn(); }, get state() { return state(); }, get last() { return last(); }, get held() { return held(); }, keepWorkOpen: () => keepWorkOpen, onWorkOpen: (open: boolean) => openChanges.push(open) }), root);
const hasClass = (n: Node, cls: string) => n.props.class?.split(" ").includes(cls);
const lines = () => all(root).filter((n) => hasClass(n, "live-line"));
const layers = () => all(root).filter((n) => hasClass(n, "layer"));
const blocks = (value: any[]) => setTurn({ ...turn(), blocks: value });
const activityIs = (label?: string, since = 50_000) => setState({ ...state(), activity: label ? { label, since, detail: "current detail" } : undefined });
/** One live line, the turn's last row, saying `label` (and only one state: no roll without motion). */
const assertLine = (label: string, time?: string) => {
    const reply = all(root).find((n) => hasClass(n, "reply"))!;
    const children = reply.children.filter((n) => n.tag !== "#text");
    assert.equal(lines().length, 1, `exactly one live line (${label})`);
    assert.equal(children.at(-1), lines()[0], `the live line is the turn's last row (${label})`);
    assert.equal(layers().length, 1, `one state on the line (${label})`);
    const said = text(layers()[0]!);
    assert.ok(said.includes(label), `the line says "${label}", not "${said}"`);
    if (time) assert.ok(said.endsWith(time), `its timer reads ${time}: "${said}"`);
};
try {
    const done = { t: "tool", id: "tool", name: "Bash", title: "Bash", status: "ok" };
    blocks([done]);
    assertLine("Thinking", "11s"); // #71: a finished tool used to leave the live head above the log.
    setClock(62_000);
    assertLine("Thinking", "12s"); // Its own timer, from when the state began.
    blocks([]);
    assertLine("Thinking");
    blocks([{ t: "text", id: "text", text: "One moment" }]);
    assertLine("Thinking");
    activityIs("Writing");
    assert.equal(lines().length, 0, "the line steps aside while the answer streams: its caret says it's working");
    activityIs("Thinking");
    prefs.showThinking = true;
    blocks([{ t: "thinking", id: "thought", text: "Checking what's merged.\nMain is at d55ddfac.", startedAt: 60_000 }]);
    assertLine("Thinking", "2s");
    assert.ok(text(layers()[0]!).includes("Main is at d55ddfac."), "the thought's latest line is on the line");
    // The thought going on is the same state, updated in place: the same row, not a new one rolled in.
    const thinking = layers()[0];
    blocks([{ ...turn().blocks[0], text: "Checking what's merged.\nMain is at d55ddfac.\nNow the tests." }]);
    assert.equal(layers()[0], thinking, "a thought's next words don't make a new state");
    assert.ok(text(layers()[0]!).includes("Now the tests."), "they show on the same row");
    blocks([{ ...turn().blocks[0], durationMs: 20_000 }]);
    assertLine("Thinking"); // Finished reasoning must not hide the line, even when thinking is hidden.
    // The step under way: the call's own words, and a command's description when it has one.
    blocks([done, { t: "tool", id: "read", name: "Read", title: "Read(src/a.ts)", input: { file_path: "src/a.ts" }, status: "running", startedAt: 58_000 }]);
    assertLine("Reading", "4s");
    assert.ok(text(layers()[0]!).includes("src/a.ts"));
    blocks([done, { t: "tool", id: "cmd", name: "Bash", title: "Bash", input: { command: "bun test", description: "Run the tests" }, status: "running", progress: "a\nb\nc\nd\n", startedAt: 60_000 }]);
    assertLine("Run the tests");
    // No box under a running command until it's opened (#388); opened, its row's block, with its output.
    const body = () => all(root).filter((n) => hasClass(n, "cmd-body") || hasClass(n, "live-out"));
    assert.equal(body().length, 0, "a running command shows no output box until it's opened");
    const stack = () => all(lines()[0]!).find((n) => hasClass(n, "live-stack"))!;
    assert.equal(stack().props.role, "button", "a running command's line is a button");
    assert.equal(stack().props["aria-expanded"], false);
    stack().props.onClick();
    assert.equal(stack().props["aria-expanded"], true);
    assert.equal(body().length, 1, "opened, the line shows the command's block");
    assert.equal(body()[0]!.text, "a\nb\nc\nd\n");
    blocks([done, { t: "tool", id: "cmd", name: "Bash", title: "Bash", input: { command: "bun test" }, status: "awaiting", startedAt: 60_000 }]);
    assertLine("Waiting for approval");
    assert.equal(body().length, 0, "the block goes with its running command");
    assert.equal(stack().props.role, undefined, "waiting for approval, the line isn't a button (the approval card is)");
    blocks([{ t: "shell", id: "shell", command: "sleep", running: true }]);
    assert.equal(lines().length, 0, "a command the user ran shows itself");
    blocks([done, { t: "notice", id: "notice", level: "info", text: "notice" }]);
    activityIs("Retrying in 5s · Stop to cancel");
    assertLine("Retrying in 5s");
    activityIs("Waiting for background command: bun test · Esc to stop it");
    assertLine("Waiting for background");
    assert.ok(text(layers()[0]!).includes("bun test"));
    activityIs(undefined);
    assertLine("Working");
    setState({ ...state(), interactions: [{ kind: "question", id: "q" }] });
    assertLine("Waiting for your answer");
    setState({ ...state(), interactions: [{ kind: "permission", id: "p", title: "Bash", command: "rm -rf build" }] });
    assertLine("Waiting for approval");
    assert.ok(text(layers()[0]!).includes("rm -rf build"));
    setState({ ...state(), interactions: [] });
    setState({ ...state(), busy: false });
    assert.equal(lines().length, 0);
    setState({ ...state(), busy: true });
    setLast(false);
    assert.equal(lines().length, 0);
    setLast(true);
    const logs = () => all(root).filter((n) => hasClass(n, "wseg"));
    const folds = () => all(root).filter((n) => hasClass(n, "worked"));
    const feet = () => all(root).filter((n) => hasClass(n, "turn-foot"));
    // Ended by a steer whose turn still runs: its work stays open, with no footer, until the chain ends.
    setHeld(true);
    setTurn({ ...turn(), status: "done", endedAt: 1341 });
    assert.equal(lines().length, 0, "completion removes the live line");
    assert.equal(logs().length, 1, "a held turn keeps its work open");
    assert.equal(folds().length, 0, "and has no Worked for");
    assert.equal(feet().length, 0, "and no footer yet");
    setHeld(false);
    assert.equal(logs().length, 0, "the chain's end folds it");
    assert.equal(feet().length, 1, "and gives it its footer");
    assert.equal(text(folds()[0]!), "Worked briefly", "under a second: never 0s");
    setTurn({ ...turn(), status: "running" });
    setTurn({ ...turn(), status: "done", endedAt: 126_000 });
    assert.equal(text(folds()[0]!), "Worked for 2m 5s");
    assert.equal(logs().length, 0, "completion at the bottom (or pushed off it by a row the reader opened) folds work");
    keepWorkOpen = true;
    setTurn({ ...turn(), status: "running" });
    assert.equal(logs().length, 1);
    const readingLog = logs()[0];
    setTurn({ ...turn(), status: "done", endedAt: 1341 });
    assert.equal(logs().length, 1, "completion while the reader reads away from the end keeps their work mounted");
    assert.equal(logs()[0], readingLog, "completion preserves mounted work and its nested disclosure state");
    assert.equal(openChanges.at(-1), true, "retained log is remembered for session restoration");
    const fold = folds()[0]!;
    fold.props.onClick({ currentTarget: fold });
    assert.equal(logs().length, 0, "retained work can still be folded manually");
    assert.equal(openChanges.at(-1), false);
    keepWorkOpen = false;
    setTurn({ ...turn(), status: "running" });
    setTurn({ ...turn(), status: "done" });
    assert.equal(logs().length, 0, "subsequent completion at bottom still folds");
    // Compaction rules only offer "view summary" when there's an actual summary (not empty or legacy CLI placeholder).
    const compactRule = (summary: string) => {
        const host = node("root");
        const off = renderer.render(() => TurnView({ turn: { id: "c", status: "done", archived: true, startedAt: 1000, blocks: [{ t: "compact", id: "c1", summary, auto: false, idle: true }] }, state: state(), last: true }), host);
        const btn = all(host).find((n) => n.tag === "button" && hasClass(n, "link-btn"));
        const label = text(all(host).find((n) => hasClass(n, "rule-label"))!);
        off();
        return { btn, label };
    };
    assert.equal(compactRule("").btn, undefined, "empty compaction summary hides view summary");
    assert.equal(compactRule("").label, "Compacted while idle");
    assert.equal(compactRule("Claude Code compacted its own context.").btn, undefined, "legacy CLI placeholder hides view summary");
    assert.equal(compactRule("Real summary of prior work.").btn !== undefined, true, "real compaction summary keeps view summary");
    // Settings → Expand tool activity: finished turns keep their work open.
    prefs.expandActivity = true;
    const again = node("root");
    const disposeAgain = renderer.render(() => TurnView({ turn: { ...turn(), status: "done", endedAt: 1341 }, state: state(), last: true }), again);
    assert.equal(all(again).filter((n) => hasClass(n, "wseg")).length, 1, "expanded activity starts unfolded");
    disposeAgain();
    prefs.expandActivity = false;
    assert.equal(motionMs(260), 0, "no motion without a browser's reduced-motion query");
    // Stopped before anything came (a steered message, Esc at once): it still says it was stopped.
    const stopped = node("root");
    const disposeStopped = renderer.render(() => TurnView({ turn: { id: "stopped", status: "aborted", archived: true, startedAt: 1000, endedAt: 1200, prompt: { text: "hii", steered: true }, blocks: [] }, state: { ...state(), busy: false }, last: true }), stopped);
    const ends = all(stopped).filter((n) => hasClass(n, "end-note"));
    assert.equal(ends.length, 1, "a stopped turn with no output shows the stop line");
    assert.ok(text(ends[0]!).includes("Stopped"));
    // Under it, when it ended: the time, as a prompt's time is written.
    const times = all(stopped).filter((n) => hasClass(n, "turn-time"));
    assert.equal(times.length, 1, "a finished turn says when it ended");
    assert.equal(text(times[0]!), format.promptTime(1200));
    disposeStopped();
    // A call a steer's turn before shows as its row (Transcript's rowsLive): the line under this turn says only that it's working.
    const steered = node("root");
    const disposeSteered = renderer.render(() => TurnView({ turn: { id: "steered", status: "running", archived: true, startedAt: 1000, prompt: { text: "also lint", steered: true }, blocks: [] }, state: { ...state(), busy: true, interactions: [], activity: { label: "Running bun run typecheck", since: 2000 } }, last: true, rowsLive: () => true } as never), steered);
    const bare = all(steered).filter((n) => hasClass(n, "layer"));
    assert.equal(bare.length, 1, "one line");
    assert.ok(!text(bare[0]!).includes("typecheck") && !text(bare[0]!).includes("Running"), `it doesn't name the call: "${text(bare[0]!)}"`);
    assert.ok(text(bare[0]!).startsWith("Working") && text(bare[0]!).endsWith("s"), `"Working" and its time: "${text(bare[0]!)}"`);
    disposeSteered();
    // A command it started that outlasts it: the line doesn't say nothing ran.
    const ran = (task: Record<string, unknown>) => {
        const root = node("root");
        const done = renderer.render(() => TurnView({
            turn: { id: "left", status: "aborted", archived: true, startedAt: 1000, endedAt: 1200, prompt: { text: "sleep" }, blocks: [{ t: "tool", id: "call-1", name: "Bash", title: "Bash", status: "done", input: {} }] },
            state: { ...state(), busy: false, backgroundTasks: [{ id: "p1", provider: "codex", kind: "shell", label: "sleep 40", startedAt: 1100, stoppable: true, ...task }] }, last: true,
        } as never), root);
        const said = text(all(root).filter((n) => hasClass(n, "end-note"))[0]!);
        done();
        return said;
    };
    assert.ok(ran({ toolUseId: "call-1", status: "running" }).includes("Stopped. A command it started is still running."));
    // Once it has ended, however it did (by itself, by the user's Stop, with Cavvy): it ran on past the stop.
    for (const task of [{ toolUseId: "call-1", status: "done", endedAt: 5000 }, { toolUseId: "call-1", status: "stopped", endedAt: 5000 }, { toolUseId: "call-1", status: "stopped", lost: true, endedAt: 9000 }]) {
        assert.ok(ran(task).includes("Stopped. A command it started ran on after that."), JSON.stringify(task));
    }
    // Ended before the turn did, or another turn's: as before.
    for (const task of [{ toolUseId: "call-1", status: "done", endedAt: 1150 }, { toolUseId: "other", status: "running" }]) {
        assert.ok(ran(task).includes("Stopped"), JSON.stringify(task));
    }
    // With the list of what ran since cleared (or the session opened again), the command's own row still says it.
    const kept = node("root");
    const disposeKept = renderer.render(() => TurnView({
        turn: { id: "kept", status: "aborted", archived: true, startedAt: 1000, endedAt: 1200, prompt: { text: "sleep" }, blocks: [{ t: "tool", id: "call-2", name: "Bash", title: "Bash", status: "done", input: {}, output: "Still running in the background (process 41). Cavvy lists it under Background, and Codex is told when it finishes." }] },
        state: { ...state(), busy: false }, last: true,
    } as never), kept);
    assert.ok(text(all(kept).filter((n) => hasClass(n, "end-note"))[0]!).includes("Stopped. A command it started ran on after that."));
    disposeKept();
    // Those are the words Codex's row ends with: if they change there, they change here.
    assert.ok(readFileSync(new URL("../../src/backends/codex-live.ts", import.meta.url), "utf8").includes("`Still running in the background (process "));
    assert.ok(source.includes('const LEFT_RUNNING = "Still running in the background";'));
} finally { dispose(); }
