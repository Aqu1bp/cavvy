import { RenderBoundary } from "../ui/ErrorBoundary";
// Tool calls, the way the transcript shows them: a run of calls is one quiet
// line that says what it did ("Read 3 files and searched twice", "Run the test
// suite"), which opens into a card with a row per call, which opens into the
// call's details.

import { createContext, createEffect, createMemo, createResource, createSignal, For, lazy, Match, on, onCleanup, onMount, Show, Suspense, Switch, useContext, type JSX, type Signal } from "solid-js";
import {
    AlertTriangle,
    Bot,
    ChevronRight,
    CircleCheck,
    CircleX,
    ClipboardList,
    Clock,
    FileDiff,
    FilePen,
    FilePlus2,
    FileText,
    FolderTree,
    Globe,
    Hand,
    ListChecks,
    MessageCircleQuestion,
    Layers,
    Plug,
    Radar,
    Search,
    Sparkles,
    ShieldCheck,
    SquareArrowOutUpRight,
    Smartphone,
    SquareTerminal,
    Wrench,
    X, Ban, Brain, GitCommitHorizontal, ArrowUpFromLine, GitPullRequestArrow } from "lucide-solid";
import type { AgentRun, Block, ThinkingBlock, TodoEntry, ToolBlock } from "@shared/protocol";
import { duration, firstChangedLine, plural, sleepSeconds, stripAnsi } from "../../lib/format";
import { commandDescription, isLive, resultEchoes, runningVerb, sameInARow, shortModelRef, toolKind, toolLabel } from "../../lib/tool-words";
import { commandCut, commandLabel, commandMeta, exitCode, firstLine, highlightShell, outputLines, passTally, taskOf, type ShellToken } from "../../lib/command-row";
import { enterRow, lineTone, STAGGER_MS } from "../../lib/live-line";
import { short, summarize } from "../../lib/run-summary";
import { backgroundOf } from "../../lib/background";
import { agentProvider, agentStep } from "../../lib/agent-marks";
import { now } from "../../lib/clock";
import { app, handleFor, loadBlock, reportError, rpc } from "../../state/app";
import { prefs } from "../../state/prefs";
import { openAgents, openInEditor, openReview, stopBackground } from "../../state/actions";
import { openExternal } from "../../lib/platform";
import { findReveal, setGithubPage, setViewedImage } from "../../state/ui";
import { toolGithub, type ToolTarget } from "../../lib/tool-github";
import { imagesReady, toolImage, toolThumb } from "../../state/images";
import { CopyButton, Shine, Spinner } from "../ui/bits";
import { AgentMark } from "../ui/AgentMark";
import { CodeBlock } from "./CodeBlock";
import { Counts, DiffView } from "./DiffView";
import { Markdown } from "./Markdown";
import { PlanCard } from "./PlanCard";
import { motionMs } from "../LiveLine";
import { cardOf, EDIT_TOOLS, type Card } from "../../lib/cards";

/** A task the agent suggested, as a card: loaded with the first one (its styles too). */
const SuggestCard = lazy(() => import("./SuggestCard"));

export type Item =
    | { kind: "block"; block: Block }
    | { kind: "activity"; id: string; tools: ToolBlock[]; steps: (ToolBlock | ThinkingBlock)[]; card?: Card };

/** A call shown as its own card rather than a line in a group: an edit (its diff), a command (its output), or a plan (PlanCard). */

/**
 * Fold runs of tool calls (and the thinking between them) into activity groups.
 * Edits, commands and plans stand on their own, as cards, between the groups.
 */
export function groupBlocks(blocks: Block[]): Item[] {
    const out: Item[] = [];
    let group: Extract<Item, { kind: "activity" }> | undefined;
    // One reverse pass avoids slicing/scanning the remaining turn for every thought.
    const nextKind: (Block["t"] | undefined)[] = new Array(blocks.length);
    let next: Block["t"] | undefined;
    for (let i = blocks.length - 1; i >= 0; i--) {
        nextKind[i] = next;
        if (blocks[i]!.t !== "thinking") next = blocks[i]!.t;
    }
    blocks.forEach((b, i) => {
        if (b.t === "tool") {
            const card = cardOf(b);
            if (card) {
                out.push({ kind: "activity", id: `g-${b.id}`, tools: [b], steps: [b], card });
                group = undefined;
                return;
            }
            if (!group) out.push((group = { kind: "activity", id: `g-${b.id}`, tools: [], steps: [] }));
            group.tools.push(b);
            group.steps.push(b);
            return;
        }
        if (b.t === "thinking") {
            // Thinking between two tool calls belongs to the work, not the reply.
            if (group && nextKind[i] === "tool") {
                group.steps.push(b);
                return;
            }
        }
        group = undefined;
        out.push({ kind: "block", block: b });
    });
    return out;
}


// ---------------------------------------------------------------------------
// Icons and summaries (the words are lib/tool-words.ts's)

export function ToolIcon(p: { name: string; size?: number; agent?: boolean }) {
    const s = () => p.size ?? 15;
    const kind = () => toolKind(p.name);
    return (
        <Switch fallback={<Wrench size={s()} />}>
            <Match when={p.agent}><Bot size={s()} /></Match>
            <Match when={kind().startsWith("Browser")}><Globe size={s()} /></Match>
            <Match when={kind().startsWith("Simulator")}><Smartphone size={s()} /></Match>
            <Match when={kind().startsWith("Theme")}><Layers size={s()} /></Match>
            <Match when={/PullRequest|Issue|CheckLog|Review/.test(kind())}><GitPullRequestArrow size={s()} /></Match>
            <Match when={p.name === "Read"}><FileText size={s()} /></Match>
            <Match when={p.name === "Grep" || p.name === "Glob"}><Search size={s()} /></Match>
            <Match when={p.name === "LS"}><FolderTree size={s()} /></Match>
            <Match when={p.name === "Edit" || p.name === "MultiEdit" || p.name === "NotebookEdit"}><FilePen size={s()} /></Match>
            <Match when={p.name === "Write"}><FilePlus2 size={s()} /></Match>
            <Match when={p.name === "Bash" || p.name === "BashOutput" || p.name === "KillShell"}><SquareTerminal size={s()} /></Match>
            <Match when={p.name === "Monitor"}><Radar size={s()} /></Match>
            <Match when={p.name === "WebFetch" || p.name === "WebSearch"}><Globe size={s()} /></Match>
            <Match when={p.name === "Task"}><Bot size={s()} /></Match>
            <Match when={p.name === "Skill"}><Sparkles size={s()} /></Match>
            <Match when={p.name === "TodoWrite"}><ListChecks size={s()} /></Match>
            <Match when={p.name === "AskUserQuestion"}><MessageCircleQuestion size={s()} /></Match>
            <Match when={p.name === "ExitPlanMode"}><ClipboardList size={s()} /></Match>
            <Match when={p.name.startsWith("mcp__")}><Plug size={s()} /></Match>
            <Match when={p.name === "GitCommit"}><GitCommitHorizontal size={s()} /></Match>
            <Match when={p.name === "GitPush"}><ArrowUpFromLine size={s()} /></Match>
            <Match when={p.name === "CreatePullRequest" || p.name === "WatchPullRequest" || p.name === "UnwatchPullRequest"}><GitPullRequestArrow size={s()} /></Match>
        </Switch>
    );
}

/** Inline `code` in a summary line. */
function Inline(p: { text: string }) {
    const parts = () => p.text.split(/(`[^`]+`)/g);
    return <For each={parts()}>{(s) => (s.startsWith("`") && s.endsWith("`") ? <code>{s.slice(1, -1)}</code> : <>{s}</>)}</For>;
}

// ---------------------------------------------------------------------------
// A run of work in a turn: everything between two things the model said.

/** A question the user answered: its images are what they attached, not what it looked at, and its answer is worth a look. */
const answered = (t: ToolBlock) => t.name === "AskUserQuestion" && t.status === "ok" && Boolean(t.summary);

/** One finished call, said as itself: what a command is for, the file an edit changed, else its verb and what it acted on. */
function oneCall(t: ToolBlock): string {
    if (t.status === "denied" || t.status === "error" || t.agent) return summarize([t]);
    if (t.name === "Bash") return commandDescription(t) ?? summarize([t]);
    const path = String(t.input?.file_path ?? t.input?.notebook_path ?? "");
    if (path && EDIT_TOOLS.has(t.name)) return `${t.name === "Write" && t.diff?.status === "added" ? "Created" : "Edited"} ${short(path)}`;
    const { verb, arg } = toolLabel(t);
    // A search for tools is that and no more here: which ones is a list of other steps' names.
    return arg && t.name !== "ToolSearch" ? `${verb} ${arg}` : verb;
}

/**
 * A run of a turn's work (`items`: its steps and the thoughts between them), as one line: what its finished steps
 * came to, what they added and removed, and a chevron. It opens into `children`, the steps' own rows, in a card;
 * closed, they aren't built. Whether it's open is kept with the session's other rows (CardFolds), so it comes back
 * as it was left. Nothing finished in it yet (only thoughts, or calls under way): just `children`.
 */
export function WorkRun(p: { items: Item[]; /** The turn's live line says what's under way: calls still running aren't rows. */ hideLive?: boolean; children: JSX.Element }) {
    const folds = useContext(CardFoldsContext);
    const tools = createMemo(() => p.items.flatMap((it) => (it.kind === "activity" && it.card !== "plan" ? it.tools : [])));
    const done = createMemo(() => tools().filter((t) => !isLive(t)));
    const key = () => `run:${tools()[0]?.id ?? ""}`;
    // A call under way with no live line to say so (a turn a steered message ended keeps the calls that began in
    // it): its row is the only thing that does, so the run opens while there is one, and its line has a spinner
    // while the reader keeps it closed.
    const unshown = createMemo(() => (p.hideLive ? 0 : tools().filter(isLive).length));
    // Once shown that way it stays open until the reader closes it: its row isn't taken away as the call ends.
    createEffect(() => unshown() && folds.get(key()) === undefined && folds.set(key(), true));
    const open = () => folds.get(key()) ?? (unshown() > 0 || prefs.expandActivity);
    // Find's match in one of its steps, or in a thought among them, opens it.
    createEffect(on(findReveal, (r) => r && p.items.some((it) => (it.kind === "activity" ? it.steps.some((b) => b.id === r.part) : it.block.id === r.part)) && folds.set(key(), true)));
    const title = createMemo(() => (done().length === 1 ? oneCall(done()[0]!) : summarize(done())));
    const stats = createMemo(() => done().reduce((a, t) => (t.diff && t.status === "ok" ? { added: a.added + t.diff.added, removed: a.removed + t.diff.removed } : a), { added: 0, removed: 0 }));
    const failed = createMemo(() => done().filter((t) => t.status === "error").length);
    const denied = createMemo(() => done().filter((t) => t.status === "denied").length);
    // The line, once a step is done. The rows, while it's open; and before any step is done, whatever there is to
    // show (a thought, a call with no live line), with no card around it. One place for the rows either way, so a
    // row drawn before its run had a line is the same row after.
    // Sub-agents alone have their own line ("2 sub-agents · 1 working · 1 done"): no second one over it.
    const onlyAgents = createMemo(() => tools().length > 0 && tools().every((t) => t.agent) && p.items.every((it) => it.kind === "activity"));
    const lined = createMemo(() => done().length > 0 && !onlyAgents());
    // What its calls looked at (an image read, a screenshot): at the line's far right, the viewer a click away.
    const looked = createMemo(() => done().flatMap((t) => (t.imageKeys ?? []).map((_, index) => ({ tool: t, index }))).slice(0, 3));
    /** Its one step is an image read, and the image is all there is to see: the line opens the viewer, not a card. */
    const pictured = createMemo(() => {
        const only = done().length === 1 && tools().length === 1 && !p.items.some((it) => it.kind !== "activity") ? done()[0]! : undefined;
        return only?.imageKeys?.length && !only.diff && only.status === "ok" && !answered(only) ? only : undefined;
    });
    /** Its one step is a question answered: what was answered and attached, after the question (the row opens to both in full). */
    const answer = createMemo(() => {
        const only = done().length === 1 ? done()[0]! : undefined;
        return only && answered(only) ? only.summary : undefined;
    });
    return (
        <div class="tools run" data-open={(lined() && open() && !pictured()) || undefined}>
            <Show when={lined()}>
                <div class="tools-line">
                    <button class={`tools-head run-h ${pictured() ? "pictured" : ""}`} data-find-skip aria-expanded={pictured() ? undefined : open()} onClick={(e) => (pictured() ? viewToolImages(folds.sessionId, pictured()!, 0, e.currentTarget) : folds.set(key(), !open()))}>
                        <Show
                            when={answer()}
                            fallback={
                                <span class="tools-summary truncate">
                                    <Inline text={title()} />
                                </span>
                            }
                        >
                            {(a) => (
                                // The answer whole, the question giving way to it; short of room for a few of its words, the
                                // question steps aside (onto a line out of sight) and only the answer is cut: one "…" at most.
                                <span class="run-qa">
                                    <span class="run-q">
                                        <span class="tools-summary truncate">
                                            <Inline text={title()} />
                                        </span>
                                    </span>
                                    <span class="run-a truncate">{a()}</span>
                                </span>
                            )}
                        </Show>
                        <Stat added={stats().added} removed={stats().removed} />
                        <Show when={groupDiagnostics(done())}>{(r) => <DiagnosticsChip report={r()} />}</Show>
                        <Show when={failed()}>
                            <span class="tools-flag" data-tone="amber" title={`${plural(failed(), "call")} failed`}>
                                <AlertTriangle size={12} />
                                {failed()}
                            </span>
                        </Show>
                        <Show when={denied()}>
                            <span class="tools-flag" title={`${plural(denied(), "call")} declined`}>
                                <Ban size={12} />
                                {denied()}
                            </span>
                        </Show>
                        <Show when={unshown() && !open()}>
                            <span class="tools-flag run-live" title={`${plural(unshown(), "call")} running`}>
                                <Spinner size={12} class="tone-accent" />
                                <span class="sr-only">{`${plural(unshown(), "call")} running`}</span>
                            </span>
                        </Show>
                        <Show when={!pictured()}>
                            <ChevronRight size={13} class="chev" data-open={open() || undefined} />
                        </Show>
                    </button>
                    <For each={looked()}>{(l) => <ToolImage tool={l.tool} index={l.index} />}</For>
                </div>
            </Show>
            <Show when={!lined() || (open() && !pictured())}>
                <div class={lined() ? "tools-list run-rows" : "run-bare"}>{p.children}</div>
            </Show>
        </div>
    );
}

/** What a step or a run added and removed (the design's .stat): nothing when it's neither. */
export function Stat(p: { added?: number; removed?: number }) {
    return (
        <Show when={p.added || p.removed}>
            <span class="stat">
                <Show when={p.added}>
                    <span class="stat-add">+{p.added!.toLocaleString()}</span>
                </Show>
                <Show when={p.removed}>
                    <span class="stat-del">−{p.removed!.toLocaleString()}</span>
                </Show>
            </span>
        </Show>
    );
}

// ---------------------------------------------------------------------------
// The rows of a run: a plain line per call; sub-agents get their own row; the
// call running now shimmers.

const elapsed = (ms: number) => duration(Math.max(0, ms)).replace(/^(\d+)ms$/, "0s");

/** How long a running call has run; a wait, against how long it waits. */
function liveTime(t: ToolBlock): string | undefined {
    if (!t.startedAt) return undefined;
    const ran = elapsed(now() - t.startedAt);
    const wait = t.name === "Bash" && t.status === "running" ? sleepSeconds(t.input?.command) : undefined;
    return wait ? `${ran} of ${elapsed(wait * 1000)}` : ran;
}

type GroupProps = {
    tools: ToolBlock[];
    steps: (ToolBlock | ThinkingBlock)[];
    turnRunning: boolean;
    keepTail?: boolean;
    agents?: AgentRun[];
    card?: Card;
    /** A turn's work log: a quiet row per finished step, no summary line (a sub-agent's view keeps its summaries). */
    flat?: boolean;
    /** The turn's live line says what's under way: calls still running aren't rows until they're done. */
    hideLive?: boolean;
};

export function ActivityGroup(p: GroupProps) {
    const folds = useContext(CardFoldsContext);
    // A suggested task's card, once the session has the suggestion: a call without one (a fork's copy, an older
    // Cavvy's) is a plain row, with nothing to start.
    const suggestion = () => {
        const t = p.card === "suggest" ? p.tools[0] : undefined;
        return t && folds.sessionId ? handleFor(folds.sessionId)?.view.state.suggestions?.find((s) => s.id === t.id) : undefined;
    };
    const plain = () => (p.flat ? <StepRows {...p} card={undefined} /> : <ActivityGroupContent {...p} card={undefined} />);
    return (
        <RenderBoundary raw={() => p.steps}>
            <Show when={p.card !== "suggest"} fallback={<Show when={suggestion()?.id} keyed fallback={plain()}>{(_id: string) => <Suspense><SuggestCard suggestion={suggestion()!} sessionId={folds.sessionId!} /></Suspense>}</Show>}>
            <Show when={p.card && p.tools[0]} fallback={p.flat ? <StepRows {...p} /> : <ActivityGroupContent {...p} />}>
                {(t) => (
                    <Show
                        when={p.card !== "plan"}
                        // A plan's card shows from when it's presented, waiting on you included; while it's still written, the live line says so.
                        fallback={<Show when={t().status !== "streaming" && t().status !== "queued"}><PlanCard tool={t()} sessionId={folds.sessionId} /></Show>}
                    >
                        <Show when={!(p.hideLive && isLive(t()))}>
                            {p.card === "edit" ? <EditCard tool={t()} /> : <CommandCard tool={t()} />}
                        </Show>
                    </Show>
                )}
            </Show>
            </Show>
        </RenderBoundary>
    );
}

/**
 * The model's reasoning, as a row of the work's list like a call's: its icon, "Thought for 41s", and a chevron that
 * opens it to the text. While it's written, the turn's live line shows it (with its latest line); Settings → Show
 * thinking hides finished ones. Its own `.steps` around it, so it's drawn as the rows are wherever it is (between a
 * run's calls, or before or after them).
 */
export function Thinking(p: { block: ThinkingBlock; live: boolean }) {
    const [open, setOpen] = createSignal(false);
    // A finished turn's thought comes without its text (ThinkingBlock.omitted): asked for as the pointer comes to it,
    // so it's there by the click, or as it's opened.
    const folds = useCardFolds();
    const fetch = () => {
        if (p.block.omitted && folds.sessionId) void loadBlock(folds.sessionId, p.block.id);
    };
    const label = () => (p.live ? "Thinking" : p.block.durationMs && p.block.durationMs >= 1500 ? `Thought for ${duration(p.block.durationMs)}` : "Thought briefly");
    const preview = () => p.block.text.trim().split("\n").filter(Boolean).slice(-2).join(" ");
    return (
        <Show when={prefs.showThinking || p.live}>
            <div class="steps">
                <div ref={(el) => enterRow(el, motionMs(STAGGER_MS))} class={`tool thinking ${p.live ? "live" : ""}`} data-state={p.live ? "running" : "done"} data-open={open() || undefined}>
                    <div class="tool-head">
                        <button class="tool-row tool-line" onPointerEnter={fetch} onFocus={fetch} onClick={() => (fetch(), setOpen(!open()))} aria-expanded={open()}>
                            <span class="tool-icon">
                                <Brain size={14} />
                            </span>
                            <span class={p.live ? "tool-verb shimmer" : "tool-verb"}>{label()}<Show when={p.live}><Shine text={label()} /></Show></span>
                            <span class="tool-meta" />
                            <ChevronRight size={13} class="chev" data-open={open() || undefined} />
                        </button>
                    </div>
                    <Show when={open()} fallback={<Show when={p.live && preview()}><p class="think-text thinking-peek">{preview()}</p></Show>}>
                        <div class="tool-detail">
                            <p class="think-text">{p.block.text.trim()}</p>
                        </div>
                    </Show>
                </div>
            </div>
        </Show>
    );
}

/** A run of calls in a turn's work: a row per step (icon, verb, what, and what it came to), and its sub-agents. */
function StepRows(p: GroupProps) {
    const agentIds = createMemo(() => new Set(p.tools.filter((t) => t.agent).map((t) => t.id)));
    const runs = createMemo(() => (p.agents ?? []).filter((a) => agentIds().has(a.id)));
    const runIds = createMemo(() => new Set(runs().map((a) => a.id)));
    // A sub-agent with a run is a row in the sub-agents' card; a call still under way is the live line's.
    const shown = createMemo(() => p.steps.filter((b) => b.t === "thinking" || (!runIds().has(b.id) && !(p.hideLive && isLive(b)))));
    const repeats = createMemo(() => sameInARow(shown()));
    // The rows are the blocks themselves, so a call that joins the row above it only adds to that row's count.
    const rows = createMemo(() => shown().filter((b) => !repeats().joined.has(b.id)));
    return (
        <div class="steps">
            <For each={rows()}>{(b) => (b.t === "tool" ? <ToolRow tool={b} also={repeats().more.get(b.id)} /> : <Thinking block={b} live={false} />)}</For>
            <Show when={runs().length}>
                <SubAgentsRow runs={runs()} />
            </Show>
        </div>
    );
}

function ActivityGroupContent(p: GroupProps) {
    const [open, setOpen] = createSignal(prefs.expandActivity);
    createEffect(on(findReveal, (r) => r && p.tools.some((t) => t.id === r.part) && setOpen(true)));
    const agentIds = createMemo(() => new Set(p.tools.filter((t) => t.agent).map((t) => t.id)));
    const runs = createMemo(() => (p.agents ?? []).filter((a) => agentIds().has(a.id)));
    const runIds = createMemo(() => new Set(runs().map((a) => a.id)));
    const plain = createMemo(() => p.tools.filter((t) => !runIds().has(t.id)));
    const plainIds = createMemo(() => new Set(plain().map((t) => t.id)));
    // Membership depends on structure, never on progress or elapsed time.
    const steps = createMemo(() => p.steps.filter((b) => b.t === "thinking" || plainIds().has(b.id)));
    // Keep the last call in place after it finishes, until more work arrives.
    const tail = createMemo(() => {
        const last = p.tools.at(-1);
        return p.turnRunning && p.keepTail !== false && last && plainIds().has(last.id) ? last : undefined;
    });
    const done = createMemo(() => plain().filter((t) => !isLive(t) && t !== tail()));
    const stats = createMemo(() => {
        let added = 0;
        let removed = 0;
        for (const t of done()) {
            if (t.diff && t.status === "ok") {
                added += t.diff.added;
                removed += t.diff.removed;
            }
        }
        return { added, removed };
    });
    const failed = createMemo(() => done().filter((t) => t.status === "error").length);
    const denied = createMemo(() => done().filter((t) => t.status === "denied").length);
    const single = createMemo(() => done().length === 1 && !steps().some((b) => b.t === "thinking"));
    const agentRow = { t: "agents" as const };
    const current = (b: ToolBlock | ThinkingBlock) => b.t === "tool" && (isLive(b) || b === tail());
    // Preserve the original finished-work / agents / live-call order. For moves
    // existing nodes within this list when necessary, retaining their owners.
    const rows = createMemo(() => {
        const finished: (ToolBlock | ThinkingBlock | typeof agentRow)[] = [];
        const live: (ToolBlock | ThinkingBlock)[] = [];
        for (const b of steps()) (current(b) ? live : finished).push(b);
        return [...finished, agentRow, ...live];
    });

    // While a call runs the rows say what's happening; the header only sums up what's done.
    const live = createMemo(() => plain().some(isLive));
    const working = () => live() && (open() || !done().length);

    return (
        <div class={`acts ${open() ? "open" : ""} ${live() ? "live" : ""}`}>
            <Show when={done().length || live()}>
                <button class="acts-h wrow" data-find-skip onClick={() => setOpen(!open())} aria-expanded={open()}>
                    <Show when={live()} fallback={<ChevronRight size={13} class="chev" />}>
                        <Spinner size={12} class="tone-accent" />
                    </Show>
                    <Show when={!working()} fallback={<span class="wtext">Working</span>}>
                        <span class="wtext truncate">
                            <Inline text={summarize(done())} />
                        </span>
                        <Show when={stats().added || stats().removed}>
                            <span class="stat">
                                <Counts added={stats().added} removed={stats().removed} />
                            </span>
                        </Show>
                        <Show when={groupDiagnostics(done())}>{(r) => <DiagnosticsChip report={r()} />}</Show>
                        <Show when={failed()}>
                            <span class="wflag err" title={`${plural(failed(), "call")} failed`}>
                                <AlertTriangle size={12} /> {failed()}
                            </span>
                        </Show>
                        <Show when={denied()}>
                            <span class="wflag warn" title={`${plural(denied(), "call")} declined`}>
                                <X size={12} /> {denied()}
                            </span>
                        </Show>
                    </Show>
                </button>
            </Show>
            {/* A call has one owner through streaming, running and completion.
                Disclosure changes visibility, not ownership or local detail state. */}
            <div class="activity-steps">
                <For each={rows()}>{(b) => {
                    if (b.t === "agents") return <Show when={runs().length}><SubAgentsRow runs={runs()} /></Show>;
                    const isCurrent = () => current(b);
                    const visible = () => open() || isCurrent();
                    const [mounted, setMounted] = createSignal(visible());
                    createEffect(() => { if (visible()) setMounted(true); });
                    return <div class={isCurrent() ? `activity-step current${b.t === "tool" && isLive(b) ? " live" : ""}` : "activity-step"} hidden={!visible()}>
                        <Show when={mounted()}>
                            {b.t === "tool" ? <ToolRow tool={b} activity={isCurrent()} detailsOnly={open() && single() && !isCurrent() && findReveal()?.part !== b.id} /> : <div class="wthought">{b.text.trim().split("\n")[0]}</div>}
                        </Show>
                    </div>;
                }}</For>
            </div>
        </div>
    );
}

const AGENT_STATUS: Record<AgentRun["status"], string> = {
    running: "Working",
    waiting: "Needs your approval",
    done: "Done",
    failed: "Failed",
    stopped: "Stopped",
};

const agentLive = (a: AgentRun) => a.status === "running" || a.status === "waiting";

export function agentElapsed(a: AgentRun): string {
    return duration(Math.max(0, (a.endedAt ?? (agentLive(a) ? now() : a.startedAt)) - a.startedAt)).replace(/^(\d+)ms$/, "0s");
}

/** One line of what a sub-agent is up to (its step in a few words: agentStep), or what it found. */
export function agentLine(a: AgentRun): string {
    if (a.status === "waiting") return AGENT_STATUS.waiting;
    if (agentLive(a)) return agentStep(a)?.text ?? "Working";
    const report = a.report
        ?.replace(/```[\s\S]*?```/g, " ")
        .replace(/[*_`>#]/g, "")
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean);
    return report ?? AGENT_STATUS[a.status];
}

/** A row like a call's ("Ran 2 sub-agents", then what's worth knowing and how long), opening into a row per agent that
 * opens its own view. */
export function SubAgentsRow(p: { runs: AgentRun[] }) {
    const [open, setOpen] = createSignal(p.runs.some(agentLive));
    // Who runs each: its model's provider, else its parent's, else the session's.
    const folds = useCardFolds();
    const view = () => handleFor(folds.sessionId)?.view;
    const providerOf = (a: AgentRun) => agentProvider(a, view()?.state.model?.provider, view()?.agents);
    createEffect(on(findReveal, (r) => r && p.runs.some((a) => a.id === r.part) && setOpen(true)));
    const live = () => p.runs.some(agentLive);
    const span = () => {
        const start = Math.min(...p.runs.map((a) => a.startedAt));
        const end = live() ? now() : Math.max(...p.runs.map((a) => a.endedAt ?? a.startedAt));
        return duration(Math.max(0, end - start)).replace(/^(\d+)ms$/, "0s");
    };
    // At its end, only what the verb doesn't say (no "done" once all are, no "working" while they run), and how long.
    const meta = () =>
        (["waiting", "done", "failed", "stopped"] as const)
            .map((s) => {
                const k = p.runs.filter((a) => a.status === s).length;
                return k && (s !== "done" || live()) ? `${k} ${s === "waiting" ? "needs you" : s}` : "";
            })
            .concat(span())
            .filter(Boolean)
            .join(" · ");
    return (
        // One agent: its row alone, which opens it. Several: how many and how they're doing, opening into a row each.
        <Show when={p.runs.length > 1} fallback={<div class="agents subagents single"><div class="agents-list"><Show when={p.runs[0]} keyed>{(a) => <AgentRow a={a} providerOf={providerOf} />}</Show></div></div>}>
            <div class="agents subagents" data-open={open() || undefined}>
                {/* A call's row's parts, so its icon, words, end and chevron are where every other row's are. */}
                <div class="tool-head">
                    <button class="tool-row tool-line ag-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
                        <span class="tool-icon"><ToolIcon name="Task" size={14} /></span>
                        <span class="tool-verb">{`${live() ? "Running" : "Ran"} ${plural(p.runs.length, "sub-agent")}`}</span>{" "}
                        <span class="tool-meta num">{meta()}</span>
                        <ChevronRight size={13} class="chev" data-open={open() || undefined} />
                    </button>
                </div>
                <Show when={open()}>
                    <div class="agents-list">
                        <For each={p.runs}>{(a) => <AgentRow a={a} providerOf={providerOf} />}</For>
                    </div>
                </Show>
            </div>
        </Show>
    );
}

/** A sub-agent's row: what it's for, its model and what it's up to (or found), how long; it opens its own view. */
function AgentRow(p: { a: AgentRun; providerOf: (a: AgentRun) => string | undefined }) {
    const a = p.a;
    const providerOf = p.providerOf;
    const meta = () => `${a.model ? `${shortModelRef(a.model)} · ` : ""}${a.effort ? `${a.effort} effort · ` : ""}`;
    // The whole call it's making, for the tooltip and a screen reader: the line says it in a few words.
    const full = () => (a.status === "running" ? agentStep(a)?.full : undefined);
    return (
        <button class={`agent-row agr ${findReveal()?.part === a.id ? "found" : ""}`} data-find={a.id} onClick={() => openAgents(a.id)} title={a.model ? `${a.description ?? ""}\n${shortModelRef(a.model)}` : a.description}>
            {/* Its maker's mark (the design's is a robot for every agent), and a dot for how it's doing. */}
            <span class="agent-mark" data-state={a.status === "running" ? "working" : a.status}>
                <AgentMark provider={providerOf(a)} />
                <span class="agent-dot" />
            </span>
            <span class="agent-text">
                <span class="agent-name">{a.description?.trim() || "Sub-agent"}</span>{" "}
                <span class={`agent-sub ${a.status === "failed" ? "tone-err" : ""}`} title={full()} aria-label={full() && `${meta()}${full()}`}>
                    {meta()}
                    {agentLine(a)}
                </span>
            </span>
            <span class="agent-when num">{agentElapsed(a)}</span>
        </button>
    );
}

// ---------------------------------------------------------------------------

function StatusIcon(p: { tool: ToolBlock }) {
    return (
        <Switch>
            <Match when={p.tool.status === "running" || p.tool.status === "streaming"}>
                <Spinner size={12} class="tone-accent" />
            </Match>
            <Match when={p.tool.status === "awaiting"}>
                <span class="tone-warn pulse"><Hand size={12} /></span>
            </Match>
            <Match when={p.tool.status === "queued"}>
                <Clock size={12} class="tone-muted" />
            </Match>
        </Switch>
    );
}

/** A result without the verb its row already says: "8 lines", not "Read 8 lines". */
export function resultOf(summary: string | undefined): string | undefined {
    return summary?.replace(/^(?:Read|Found|Listed|Fetched|Wrote|Matched) (?=\d)/, "");
}

const FILE_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** The file a call read or changed, and the line to open it at, while there's a file to open. */
export function toolFile(t: ToolBlock): { path: string; line?: number } | undefined {
    if (!FILE_TOOLS.has(t.name) || t.agent || t.status === "error" || t.status === "denied") return undefined;
    const i = t.input ?? {};
    const path = i.file_path ?? i.notebook_path;
    if (typeof path !== "string" || !path) return undefined;
    const offset = t.name === "Read" && typeof i.offset === "number" && i.offset >= 1 ? Math.floor(i.offset) : undefined;
    return { path, line: offset ?? firstChangedLine(t.diff) };
}

/** A small "Open in editor" button for a row. */
export function OpenFileButton(p: { path: string; line?: number }) {
    return (
        <button
            class="icon-btn row-open"
            data-find-skip
            title="Open in editor"
            aria-label={`Open ${p.path} in editor`}
            onClick={(e) => {
                e.stopPropagation();
                void openInEditor(p.path, p.line);
            }}
        >
            <SquareArrowOutUpRight size={13} />
        </button>
    );
}

/** A call's pull request or issue, on the GitHub page: the session's folder's, the repository a link named. */
function openOnGithub(to: ToolTarget, sessionId: string | undefined) {
    const cwd = handleFor(sessionId)?.view.state.cwd;
    setGithubPage({ kind: to.kind, number: to.number, ...(to.repo ? { repo: to.repo } : {}), ...(cwd ? { cwd, sessionId } : {}) });
}

/** One call, as a plain line; opens into its details. */
/** `also`: the same call made again right after (sameInARow), counted in this row and opened with it. */
type ToolRowProps = { tool: ToolBlock; activity?: boolean; detailsOnly?: boolean; also?: ToolBlock[] };

export function ToolRow(p: ToolRowProps) {
    return <RenderBoundary raw={() => p.tool}><ToolRowContent {...p} /></RenderBoundary>;
}

/** A call's state as the design's rows name it (data-state). */
const STATE_OF: Partial<Record<ToolBlock["status"], string>> = { ok: "done", error: "failed", denied: "declined" };

const CODE_TOOLS = new Set(["Bash", "Grep", "Glob", "Skill", "ToolSearch"]);
/** What follows a row's verb: a file's path (its folder quiet, its name plain), code (a command, a pattern), or words. */
function targetKind(t: ToolBlock): "path" | "code" | "plain" {
    const k = toolKind(t.name);
    if (FILE_TOOLS.has(k)) return "path";
    return CODE_TOOLS.has(k) || /^mcp__(?!cavvy__)/.test(t.name) ? "code" : "plain";
}

/** A file's path as the design writes it: the folder quiet, the name plain. */
export function Path(p: { path: string }) {
    const cut = () => p.path.lastIndexOf("/");
    return (
        <span class="path" title={p.path}>
            <Show when={cut() >= 0}>
                <span class="path-dir">{p.path.slice(0, cut() + 1)}</span>
            </Show>
            <span class="path-base">{p.path.slice(cut() + 1)}</span>
        </span>
    );
}

/** A row's header that holds buttons of its own (so it isn't a button element): Enter or Space on it toggles, as on a button. */
const headerKeys = (toggle: (e: Event) => void) => (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    toggle(e);
};

function ToolRowContent(p: ToolRowProps) {
    const [open, setOpen] = createSignal(false);
    const folds = useContext(CardFoldsContext);
    /** What it brought is an image, and the image is all there is to see: its row opens the viewer, not itself. */
    const pictured = () => Boolean(p.tool.imageKeys?.length) && !p.tool.diff && !p.also?.length && !answered(p.tool);
    createEffect(() => { if (p.detailsOnly) setOpen(true); });
    // Shown by find: its whole title, where the match may be past the cut.
    const found = () => findReveal()?.part === p.tool.id;
    const label = createMemo(() => toolLabel(p.tool));
    const github = createMemo(() => toolGithub(p.tool));
    /** Running in the turn's activity: its verb has the light crossing it. */
    const shines = () => p.activity && isLive(p.tool) && p.tool.status !== "awaiting" && p.tool.status !== "queued";
    const all = () => [p.tool, ...(p.also ?? [])];
    // Opened, a counted row shows each different call once: the same file read three times is one output.
    const distinct = createMemo(() => {
        const seen = new Set<string>();
        return all().filter((t) => {
            const k = JSON.stringify([t.input ?? null, t.output ?? t.summary ?? null]);
            return !seen.has(k) && Boolean(seen.add(k));
        });
    });
    const ms = () => (p.also?.length ? all().reduce((n, t) => n + (t.durationMs ?? 0), 0) : p.tool.durationMs);
    const target = () => `tool-target tool-arg ${p.activity ? "warg" : ""}`;
    const skip = () => p.tool.status === "streaming" || undefined;
    const meta = () => {
        const t = p.tool;
        // Counted calls each have their own result: they're in its details.
        if (p.also?.length) return undefined;
        if (t.status === "denied") return "Declined";
        if (t.diff && t.status === "ok") return undefined;
        if (t.status === "error") return t.summary?.trim() || "Failed";
        if (resultEchoes(t)) return undefined;
        // A commit's result is its hash and its subject: the row has the subject already.
        if (t.name === "GitCommit" && label().arg && t.summary?.endsWith(` ${label().arg}`)) return t.summary.slice(0, -label().arg!.length - 1);
        return resultOf(t.summary);
    };
    /** Pictures in the row's end, in place of Open: what it brought, or what was attached to an answer. */
    const thumbs = () => pictured() || (answered(p.tool) && p.tool.imageKeys?.length);
    const toggle = (e: Event) => (pictured() ? viewToolImages(folds.sessionId, p.tool, 0, e.currentTarget as Element) : setOpen(!open()));
    return (
        <div ref={(el) => enterRow(el, motionMs(STAGGER_MS))} class={`tool st-${p.tool.status} ${found() ? "found" : ""}`} data-open={open() || undefined} data-state={STATE_OF[p.tool.status] ?? "running"} data-find={p.tool.id}>
            <div class="tool-head" style={p.detailsOnly ? { display: "none" } : undefined}>
                {/* Like an edit's or a command's header: the whole row is the toggle, and its Open button comes in on hover
                    after the file, so the row's result and chevron stay where every other row's are. */}
                <div
                    class={p.activity ? `tool-row tool-line wrow ${isLive(p.tool) ? "live" : ""} ${p.tool.status === "awaiting" || p.tool.status === "queued" ? p.tool.status : ""}` : "tool-row tool-line"}
                    role="button"
                    tabindex={0}
                    onClick={toggle}
                    onKeyDown={headerKeys(toggle)}
                    aria-expanded={pictured() ? undefined : open()}
                >
                    <span class="tool-icon" title={p.tool.sandboxed ? "Ran in the sandbox" : undefined}>
                        <Switch fallback={<ToolIcon name={p.tool.name} agent={p.tool.agent} size={14} />}>
                            <Match when={p.activity && p.tool.status === "awaiting"}><Hand size={14} /></Match>
                            <Match when={p.activity && p.tool.status === "queued"}><Clock size={14} /></Match>
                        </Switch>
                    </span>
                    {/* Spaces between the parts, as find counts them ("Read src/a.ts"); a flex row doesn't draw them. */}
                    <span class={shines() ? "tool-verb wverb shimmer" : p.activity && isLive(p.tool) ? "tool-verb wverb" : "tool-verb"} data-find-skip={isLive(p.tool) || undefined}>{p.activity && isLive(p.tool) ? runningVerb(p.tool) : label().verb}<Show when={shines()}><Shine text={runningVerb(p.tool)} /></Show></span>{!isLive(p.tool) && " "}
                    <Show when={label().arg}>
                        {(arg) => (
                            <Switch fallback={<span class={`${target()} tool-target-plain`} data-find-skip={skip()}>{arg()}</span>}>
                                {/* A pull request or an issue: its title opens it here (the row around it still opens the call). */}
                                <Match when={github()}>
                                    {(to) => (
                                        <button
                                            class={`${target()} tool-target-plain tool-link`}
                                            data-find-skip={skip()}
                                            title={`Open ${to().kind === "pr" ? "pull request" : "issue"} #${to().number}`}
                                            onClick={(e) => (e.stopPropagation(), openOnGithub(to(), folds.sessionId))}
                                            onKeyDown={(e) => e.stopPropagation()}
                                        >
                                            {arg()}
                                        </button>
                                    )}
                                </Match>
                                <Match when={targetKind(p.tool) === "path"}>
                                    <span class={target()} data-find-skip={skip()}><Path path={arg()} /></span>
                                </Match>
                                <Match when={targetKind(p.tool) === "code"}>
                                    <code class={target()} data-find-skip={skip()}>{arg()}</code>
                                </Match>
                            </Switch>
                        )}
                    </Show>
                    {!isLive(p.tool) && label().arg && " "}
                    <Show when={p.also?.length}>
                        <span class="tool-times num" title={`${all().length} times in a row`} data-find-skip>×{all().length}</span>
                    </Show>
                    <Show when={!thumbs() && toolFile(p.tool)}>
                        {(f) => (
                            <span class="tcard-tools" data-find-skip>
                                <OpenFileButton path={f().path} line={f().line} />
                            </span>
                        )}
                    </Show>
                    <span class="tool-meta" data-find-skip={isLive(p.tool) || undefined}>
                        <Show when={p.activity && isLive(p.tool) && p.tool.job}>
                            {(job) => <span class="wjob num" data-find-skip>started {elapsed(now() - job().startedAt)} ago</span>}
                        </Show>
                        <Show when={p.activity && isLive(p.tool) && liveTime(p.tool)}>
                            {(time) => <span class="wtime num" data-find-skip>{time()}</span>}
                        </Show>
                        <Show when={p.tool.status === "denied" && !p.also?.length}>
                            <span class="tool-flag" data-tone="red">Declined</span>
                        </Show>
                        <Show when={meta() && meta() !== "Declined" && !pictured()}>
                            <span class={`truncate ${p.tool.status === "error" ? "tone-err" : ""}`}>{meta()}</span>
                        </Show>
                        <Show when={p.tool.diff && p.tool.status === "ok"}>
                            <Stat added={p.tool.diff!.added} removed={p.tool.diff!.removed} />
                        </Show>
                        <Show when={p.tool.diagnostics}>{(r) => <DiagnosticsChip report={r()} />}</Show>
                        <Show when={ms() !== undefined && ms()! >= 1000}>
                            <span class="tool-dur num" data-find-skip>
                                {duration(ms()!)}
                            </span>
                        </Show>
                        <Show when={!p.activity || !isLive(p.tool)}><StatusIcon tool={p.tool} /></Show>
                    </span>
                    <Show when={!pictured()}>
                        <ChevronRight size={13} class="chev" data-open={open() || undefined} />
                    </Show>
                </div>
                {/* What it brought, in place of its result's words (the file itself may be one the session can't open). */}
                {/* An answer's images are what was attached to it: there too. */}
                <Show when={thumbs()}>
                    <span class="tool-thumbs">
                        <For each={p.tool.imageKeys!.slice(0, 3)}>{(_, i) => <ToolImage tool={p.tool} index={i()} />}</For>
                    </span>
                </Show>
            </div>
            <Show when={!open() && p.tool.status === "running" && p.tool.progress}>
                <pre class={p.activity ? "activity-tail" : "activity-tail nested"} data-find-skip>
                    {stripAnsi(p.tool.progress!).trimEnd().split("\n").slice(p.activity ? -4 : -6).join("\n")}
                </pre>
            </Show>
            <Show when={open()}>
                <div class="tool-detail" data-find-skip>
                    <For each={distinct()}>{(t) => <ToolDetails tool={t} openLink={p.detailsOnly} />}</For>
                </div>
            </Show>
        </div>
    );
}

/** The name an image a call brought goes by: its file's, else "Image". */
const imageName = (t: ToolBlock) => toolLabel(t).arg?.split("/").pop() || "Image";

/** The viewer on the images a call's result brought, at `index`: each as it comes in. */
function viewToolImages(sessionId: string | undefined, t: ToolBlock, index: number, from: Element) {
    const keys = t.imageKeys ?? [];
    if (!sessionId || !keys.length) return;
    void Promise.all(keys.map((k) => toolImage(sessionId, k).catch(() => undefined))).then((got) => {
        const shown = keys.flatMap((_, i) => (got[i] ? [{ name: keys.length > 1 ? `${imageName(t)} (${i + 1})` : imageName(t), full: got[i]!, preview: got[i]!.thumb }] : []));
        if (shown.length) setViewedImage({ images: shown, index: Math.max(0, Math.min(index, shown.length - 1)), from });
    });
}

/** Thumbnails waiting to come near the view, each with what asks for it then. */
const farThumbs = new WeakMap<Element, () => void>();
let thumbsSeen: IntersectionObserver | undefined;
/** `then` once `el` is within 300 px of the view (at once without an observer); the returned function stops waiting. */
function whenNear(el: Element, then: () => void): () => void {
    if (typeof IntersectionObserver === "undefined") return then(), () => {};
    thumbsSeen ??= new IntersectionObserver(
        (entries) => {
            for (const e of entries) {
                if (!e.isIntersecting) continue;
                const near = farThumbs.get(e.target);
                farThumbs.delete(e.target);
                thumbsSeen!.unobserve(e.target);
                near?.();
            }
        },
        { rootMargin: "300px" },
    );
    farThumbs.set(el, then);
    thumbsSeen.observe(el);
    return () => {
        farThumbs.delete(el);
        thumbsSeen?.unobserve(el);
    };
}

/**
 * An image a call's result brought (what the model looked at), as a thumbnail that opens the viewer. Asked for as it
 * comes near the view, its place kept meanwhile; nothing once it's gone.
 */
function ToolImage(p: { tool: ToolBlock; index: number }) {
    const folds = useContext(CardFoldsContext);
    const [near, setNear] = createSignal(false);
    let place: HTMLSpanElement | undefined;
    onMount(() => place && onCleanup(whenNear(place, () => setNear(true))));
    const [img] = createResource(
        () => (near() && folds.sessionId && imagesReady(folds.sessionId) ? p.tool.imageKeys?.[p.index] : undefined),
        (key) => toolThumb(folds.sessionId!, key).catch(() => null),
    );
    return (
        <Show when={img()} fallback={<Show when={img() !== null}>{<span ref={place} class="tool-thumb wait" aria-hidden="true" />}</Show>}>
            {(i) => (
                <button
                    class="tool-thumb"
                    title="View full size"
                    aria-label={`View ${imageName(p.tool)}`}
                    data-find-skip
                    onClick={(e) => {
                        e.stopPropagation();
                        viewToolImages(folds.sessionId, p.tool, p.index, e.currentTarget);
                    }}
                >
                    <img src={i()} alt="" />
                </button>
            )}
        </Show>
    );
}

// ---------------------------------------------------------------------------
// Cards: an edit with its diff, a command with its output. Find reads a
// card's header as the argument and the summary; the verb is there for the
// screen reader only, and like the rest it isn't searched, since it isn't seen.

/** How a change stands, when it isn't simply done: said in words at the end of its row, as a command's exit is. */
function EditStatus(p: { tool: ToolBlock }) {
    return (
        <Switch>
            <Match when={p.tool.status === "awaiting"}>
                <span class="tstate warn" data-find-skip>
                    <Hand size={12} /> {runningVerb(p.tool)}
                </span>
            </Match>
            <Match when={p.tool.status === "error"}>
                <span class="tstate err" data-find-skip>Failed</span>
            </Match>
            <Match when={p.tool.status === "denied"}>
                <span class="tstate warn">Declined</span>
            </Match>
        </Switch>
    );
}

/** Approved by the auto-mode reviewer: said briefly in the header, its reason on hover. */
function Approved(p: { tool: ToolBlock }) {
    return (
        <Show when={p.tool.approval && p.tool.approval !== "sandboxed" && p.tool.approval !== "hook"}>
            <span class="tcard-dim truncate" title={`Approved by the auto-mode reviewer: ${p.tool.approval}`} data-find-skip>
                <ShieldCheck size={12} /> Approved by reviewer
            </span>
        </Show>
    );
}

/** An edit: the file, what it added and removed, and the change itself, folded until opened. */
export function EditCard(p: { tool: ToolBlock }) {
    return <RenderBoundary raw={() => p.tool}><EditCardContent {...p} /></RenderBoundary>;
}

function EditCardContent(p: { tool: ToolBlock }) {
    const t = () => p.tool;
    // Folded until the reader opens it (or asked for activity open in Settings), as a command's row is; kept in the
    // session's folds, so it's as it was left when drawn again. Find opens it on a match.
    const folds = useCardFolds();
    createEffect(on(findReveal, (r) => r?.part === p.tool.id && folds.set(p.tool.id, true)));
    const label = createMemo(() => toolLabel(t()));
    const live = () => isLive(t());
    const ok = () => t().status === "ok";
    const meta = () => (t().status === "denied" || (t().diff && ok()) ? undefined : t().summary);
    // Refused before it changed anything (not read first, old text not found): the row says Failed, and why under it,
    // as a failed command's does; what it would have written isn't worth opening.
    const refused = () => t().status === "error" && !t().diff;
    // Its first sentence, in a reader's words: the rest is advice to the model ("It must match the file exactly…").
    const why = createMemo(() => (refused() ? (t().output ?? "").trim().split(/(?<=\.)\s/)[0]?.replace(/^old_string( and new_string are)?/, (_, both) => (both ? "The old and new text are" : "The text to replace")) || undefined : undefined));
    const input = () => (t().diff || refused() ? undefined : Object.keys(t().input ?? {}).length ? JSON.stringify(t().input, null, 2) : undefined);
    const showOutput = () => !refused() && (!t().diff || t().status === "error") && Boolean(t().output?.trim());
    const hasBody = () => Boolean(t().diff || t().diagnostics || input() || showOutput());
    const open = () => folds.get(t().id) ?? prefs.expandActivity;
    const toggle = () => hasBody() && folds.set(t().id, !open());
    // Under way: its time, once it has one (a write still arriving has only its size).
    const time = () => (t().status === "running" || t().status === "queued" ? liveTime(t()) : undefined);
    return (
        <div ref={(el) => enterRow(el, motionMs(STAGGER_MS))} class={`tcard edit-card st-${t().status} ${open() && hasBody() ? "open" : ""} ${live() ? "live" : ""} ${findReveal()?.part === t().id ? "found" : ""}`} data-find={t().id}>
            {/* Like a command's row: the whole row opens and folds the change; its buttons come in on hover, after the file. */}
            <div
                class="tcard-h"
                role={hasBody() ? "button" : undefined}
                tabindex={hasBody() ? 0 : undefined}
                aria-expanded={hasBody() ? open() : undefined}
                onClick={toggle}
                onKeyDown={headerKeys(toggle)}
            >
                <span class="tcard-ic">
                    <Show when={!live()} fallback={<Spinner size={14} class="tone-accent" />}>
                        <Show when={t().diff?.status === "added" || (t().name === "Write" && !t().diff)} fallback={<FilePen size={14} />}>
                            <FilePlus2 size={14} />
                        </Show>
                    </Show>
                </span>
                <span class={`tcard-verb ${live() && t().status !== "awaiting" ? "shimmer" : ""}`} data-find-skip>{live() ? runningVerb(t()) : label().verb}<Show when={live() && t().status !== "awaiting"}><Shine text={runningVerb(t())} /></Show>{" "}</span>
                {/* Still arriving, its file is named as soon as that much has (the server reads it from the start of the input). */}
                <Show when={label().arg}>
                    <span class="tcard-p truncate" title={label().arg} data-find-skip={t().status === "streaming" || undefined}>{label().arg}</span>{!live() && " "}
                </Show>
                <span class="tcard-tools" data-find-skip>
                    <Show when={t().diff && ok()}>
                        <button class="icon-btn tcard-btn" title="Review in the side panel" aria-label={`Review ${t().diff!.path}`} onClick={(e) => (e.stopPropagation(), openReview(t().diff!.path, "uncommitted"))}>
                            <FileDiff size={14} />
                        </button>
                    </Show>
                    <Show when={toolFile(t())}>{(f) => <OpenFileButton path={f().path} line={f().line} />}</Show>
                </span>
                <span class="tcard-end">
                    <Approved tool={t()} />
                    <Show when={t().diagnostics}>{(r) => <DiagnosticsChip report={r()} />}</Show>
                    <Show when={meta()}>
                        <span class="tcard-dim truncate" data-find-skip={live() || undefined}>{meta()}</span>
                    </Show>
                    <Show when={t().diff && ok()}>
                        <span class="stat" data-find-skip>
                            <Counts added={t().diff!.added} removed={t().diff!.removed} />
                        </span>
                    </Show>
                    <Show when={time()}>{(tm) => <span class="tcard-dim num" data-find-skip>{tm()}</span>}</Show>
                    <EditStatus tool={t()} />
                </span>
                <span class="chev-w" aria-hidden="true">
                    <Show when={hasBody()}>
                        <ChevronRight size={13} class="chev" />
                    </Show>
                </span>
            </div>
            <Show when={why()}>
                <div class="cmd-tail err" title={why()} data-find-skip>{why()}</div>
            </Show>
            <Show when={open() && hasBody()}>
                <div class="tcard-body" data-find-skip>
                    <Show when={t().diff}>{(d) => <DiffView diff={d()} maxLines={16} class="inline" />}</Show>
                    <Show when={input()}>
                        {(code) => (
                            <div class="tcard-sec">
                                <Section label="Input">
                                    <CodeBlock code={code()} lang="json" bare maxHeight={240} />
                                </Section>
                            </div>
                        )}
                    </Show>
                    <Show when={t().diagnostics}>
                        {(r) => (
                            <div class="tcard-sec">
                                <Diagnostics report={r()} />
                            </div>
                        )}
                    </Show>
                    <Show when={showOutput()}>
                        <Output tool={t()} bare />
                    </Show>
                </div>
            </Show>
        </div>
    );
}

/** The last lines of a running command's output; the whole of it once it's done. */
const LIVE_LINES = 40;

/** Which command rows the reader opened (or folded again), by call id; and the session they're in. */
export type CardFolds = { get(id: string): boolean | undefined; set(id: string, open: boolean): void; sessionId?: string };

function cardFolds(): CardFolds {
    const open = new Map<string, Signal<boolean | undefined>>();
    const of = (id: string) => {
        let s = open.get(id);
        if (!s) open.set(id, (s = createSignal<boolean>()));
        return s;
    };
    return { get: (id) => of(id)[0](), set: (id, value) => of(id)[1](value) };
}

/** Each session's, kept while the app runs: a row drawn again (the work log folded and opened, another session and back) is as it was left. */
const sessionFolds = new Map<string, CardFolds>();
function foldsOf(sessionId: string): CardFolds {
    let folds = sessionFolds.get(sessionId);
    if (!folds) {
        sessionFolds.set(sessionId, (folds = cardFolds()));
        if (sessionFolds.size > 100) sessionFolds.delete(sessionFolds.keys().next().value!);
    }
    return folds;
}

/** Outside a session's views (a test, a preview), the rows share one set. */
const CardFoldsContext = createContext<CardFolds>(cardFolds());

/** The command rows under it keep their open state in `sessionId`'s set, and find their background tasks there. */
export function CardFoldsProvider(p: { sessionId: string; children: JSX.Element }) {
    const folds: CardFolds = {
        get: (id) => foldsOf(p.sessionId).get(id),
        set: (id, open) => foldsOf(p.sessionId).set(id, open),
        get sessionId() {
            return p.sessionId;
        },
    };
    return <CardFoldsContext.Provider value={folds}>{p.children}</CardFoldsContext.Provider>;
}

/** The folds the command rows here keep: the live line opens a running command in them, so its row commits as it was left. */
export function useCardFolds(): CardFolds {
    return useContext(CardFoldsContext);
}

/**
 * The last line a command printed: the latest of its live output, or of its output once it failed,
 * passing over the exit code the tool adds at the end ("Exit code: 1"), which the row already says.
 */
/** Words a line that says why a command failed has; a failure's last line without them (a file's closing "}") says nothing. */
const SAYS_WHY = /\berror\b|\bfailed\b|\bfatal\b|not found|no such|denied|\bcannot\b|can't|\bunable\b|exception|traceback|refused|\binvalid\b|^usage:/i;

/** Its last line; with `why`, the last that says why it failed, if one does. */
function lastLine(text: string | undefined, why = false): string | undefined {
    if (!text) return undefined;
    // Only the end is wanted: don't clean a long output to read one line of it.
    const lines = stripAnsi(text.slice(-4096)).split(/\r\n|\r|\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (line && !/^Exit code:? -?\d+\b/.test(line) && (!why || SAYS_WHY.test(line))) return line;
    }
    return undefined;
}

/**
 * A command, as a quiet row: what it's for (Claude Code's description), or the command itself, shortened, when it
 * has none (Codex). On the right, in columns shared with the rows around it, what it came to: a test run's tally,
 * or a red "Exit 1" with its last line under the row; and its time. One run in the background says so, with Stop
 * on hover. Opened (a click, Enter or Space), the whole command, highlighted, over its output, each with Copy, and
 * a footer with the exit and the time.
 */
export function CommandCard(p: { tool: ToolBlock }) {
    // Still arriving, with nothing of it here yet: no row (it would be a spinner with no words beside it).
    return <RenderBoundary raw={() => p.tool}><Show when={p.tool.status !== "streaming" || commandLabel(p.tool)}><CommandCardContent {...p} /></Show></RenderBoundary>;
}

function CommandCardContent(p: { tool: ToolBlock }) {
    const folds = useContext(CardFoldsContext);
    const t = () => p.tool;
    const label = createMemo(() => toolLabel(t()));
    const live = () => isLive(t());
    const command = () => String(t().input?.command ?? "").trim();
    const description = () => commandDescription(t());
    const rowLabel = createMemo(() => commandLabel(t()));
    const meta = () => commandMeta(t());
    // The task it started in the background (Claude Code's run_in_background, Codex's terminals, Cavvy's shells).
    const task = createMemo(() => {
        const id = folds.sessionId;
        if (!id) return undefined;
        return taskOf(t(), backgroundOf(handleFor(id)?.view.state));
    });
    const background = () => task()?.status === "running";
    const failed = () => t().status === "error";
    const code = createMemo(() => (failed() ? exitCode(t()) : undefined));
    const exitText = () => (code() !== undefined ? `Exit ${code()}` : "Failed");
    // Folded until the reader opens it (or asked for activity open in Settings); find opens it on a match.
    const open = () => folds.get(t().id) ?? prefs.expandActivity;
    const setOpen = (value: boolean) => folds.set(t().id, value);
    createEffect(on(findReveal, (r) => r?.part === p.tool.id && setOpen(true)));
    const running = () => t().status === "running";
    const hasBody = () => Boolean(command()) && t().status !== "streaming";
    const shown = () => open() && hasBody();
    const tail = createMemo(() => (shown() ? undefined : running() ? lastLine(t().progress) : failed() ? lastLine(t().output, true) : undefined));
    // Its time: a background task's own (so far, or how long it ran), else the call's.
    const time = () => {
        const tk = task();
        if (tk) return tk.status === "running" ? elapsed(now() - tk.startedAt) : tk.endedAt !== undefined ? duration(tk.endedAt - tk.startedAt) : undefined;
        return live() ? liveTime(t()) : t().durationMs !== undefined && t().durationMs! >= 1000 ? duration(t().durationMs!) : undefined;
    };
    // What became of its background task, as its tag and footer say it.
    const taskWord = () => {
        const s = task()?.status;
        return s === undefined ? undefined : s === "running" ? "In the background" : s === "done" ? "Finished" : s === "failed" ? "Failed" : "Stopped";
    };
    const toggle = () => hasBody() && setOpen(!open());
    const [stopping, setStopping] = createSignal(false);
    const stop = async (e: MouseEvent) => {
        e.stopPropagation();
        const id = folds.sessionId;
        const tk = task();
        if (!id || !tk) return;
        setStopping(true);
        try {
            await stopBackground(id, [tk.id]);
        } finally {
            setStopping(false);
        }
    };
    return (
        <div ref={(el) => enterRow(el, motionMs(STAGGER_MS))} class={`tcard cmd-card cmd-row st-${t().status} ${shown() ? "open" : ""} ${failed() ? "fail" : ""} ${background() ? "in-bg" : ""} ${findReveal()?.part === t().id ? "found" : ""}`} data-find={t().id}>
            <div
                class="cmd-h"
                role="button"
                tabindex={hasBody() ? 0 : -1}
                aria-expanded={hasBody() ? shown() : undefined}
                aria-disabled={hasBody() ? undefined : true}
                onClick={toggle}
                onKeyDown={headerKeys(toggle)}
            >
                {/* Its columns (the label, then tags, result, time, chevron) line up with the rows around it (transcript.css). */}
                <span class="cmd-what">
                    <span class="ic" title={t().sandboxed ? "Ran in the sandbox" : undefined}>
                        <Show when={live() || background()} fallback={<SquareTerminal size={14} />}>
                            <Spinner size={14} />
                        </Show>
                    </span>
                    <span class="sr-only" data-find-skip>{label().verb}{" "}</span>
                    {/* Folded, only what it's for: the command is in the row opened. Under way, find counts the command
                        (as on the live line, whose label the description is), so not this. */}
                    <Show when={rowLabel()}>
                        <span class={`cmd-l ${description() ? "" : "solo"}`} data-find-skip={live() || undefined}>{rowLabel()}</span>{" "}
                    </Show>
                    <span class="cmd-tools" data-find-skip>
                        <Show when={background() && task()!.stoppable && folds.sessionId}>
                            <button class="icon-btn stop" title="Stop this task" aria-label={`Stop the background command: ${task()!.label}`} disabled={stopping()} onClick={(e) => void stop(e)}>
                                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                                    <rect x="1" y="1" width="8" height="8" rx="2" fill="currentColor" />
                                </svg>
                            </button>
                        </Show>
                    </span>
                </span>
                <span class="cmd-tags">
                    <Approved tool={t()} />
                    {/* Started in the background: how its task is doing, when the session still lists it. */}
                    <Show when={task()} fallback={<Show when={t().input?.run_in_background === true && t().status === "ok"}><span class="cmd-tag cmd-bg" data-find-skip>Started in the background</span></Show>}>
                        <span class="cmd-tag cmd-bg" data-find-skip>
                            {taskWord()}
                        </span>
                    </Show>
                    <Show when={t().status === "awaiting"}>
                        <span class="cmd-tag warn" data-find-skip>
                            <Hand size={12} /> {runningVerb(t())}
                        </span>
                    </Show>
                </span>
                {/* What it came to: its summary ("(no output)", "Timed out", "Declined"), its exit, a test run's tally. */}
                <span class="cmd-res">
                    <Show when={meta()}>
                        <span class={`cmd-dim ${t().status === "denied" ? "exit" : ""}`} data-find-skip={live() || undefined}>{meta()}</span>
                    </Show>
                    <Show when={failed()}>
                        <span class="exit" data-find-skip>{exitText()}</span>
                    </Show>
                    <Show when={t().status === "ok" && !task() && passTally(t())}>{(sum) => <span class="cmd-sum" data-find-skip>{sum()}</span>}</Show>
                </span>
                <span class="cmd-time num" data-find-skip>{time()}</span>
                <span class="chev-w" aria-hidden="true">
                    <Show when={hasBody()}>
                        <ChevronRight size={13} class="chev" />
                    </Show>
                </span>
            </div>
            {/* Its last line, under the row while it's folded: a failure's, or what it's printing. Find counts it in the body it opens. */}
            <Show when={tail()}>
                <div class={`cmd-tail ${failed() ? "err" : ""}`} title={tail()} data-find-skip>{tail()}</div>
            </Show>
            <Show when={shown()}>
                {/* Find counts a finished command's body (see blockText): a line between it and the header, as there. */}
                {"\n"}
                <CommandBody tool={t()} live={live()} running={running()} code={code()} task={background() ? "Running" : taskWord()} time={time()} />
            </Show>
        </div>
    );
}

/** A command under way, opened on the turn's live line (LiveLine.tsx): the block its row opens to. */
export function LiveCommandBody(p: { tool: ToolBlock }) {
    return <CommandBody tool={p.tool} live running={p.tool.status === "running"} code={undefined} task={undefined} time={liveTime(p.tool)} />;
}

/** An opened command: the whole of it after "$", highlighted, over its output; then how it ended. Built when first opened. */
function CommandBody(p: { tool: ToolBlock; live: boolean; running: boolean; code: number | undefined; task: string | undefined; time: string | undefined }) {
    // The conversation it's in (a side chat's is not the session shown).
    const session = useContext(CardFoldsContext).sessionId;
    const command = () => String(p.tool.input?.command ?? "").trim();
    const tokens = createMemo(() => firstLine(highlightShell(command())));
    const token = (tk: ShellToken) => (tk.cls ? <span class={tk.cls}>{tk.text}</span> : tk.text);
    const [full, setFull] = createSignal<string>();
    const [loading, setLoading] = createSignal(false);
    const lines = createMemo(() => outputLines(full() ?? p.tool.output, p.tool.status === "error"));
    const progress = () => (p.running && p.tool.progress ? stripAnsi(p.tool.progress).trimEnd().split("\n").slice(-LIVE_LINES).join("\n") : "");
    const load = async () => {
        setLoading(true);
        try {
            setFull((await rpc.call("session.toolOutput", { id: session ?? app.activeId!, toolId: p.tool.id })).output);
        } catch (e) {
            reportError(e);
        } finally {
            setLoading(false);
        }
    };
    let out: HTMLPreElement | undefined;
    // Follow the output while it runs, unless the reader has scrolled up in it. Whether they're at
    // the end is taken as they scroll: measured after new lines arrive, a burst would look like a scroll away.
    let atEnd = true;
    createEffect(on(progress, () => {
        if (out && atEnd) out.scrollTop = out.scrollHeight;
    }));
    const failed = () => p.tool.status === "error";
    return (
        <div class="cmd-body">
            <div class="cmd-in tsec">
                <div class="tsec-head" data-find-skip>
                    <span>Command</span>
                    <Show when={!commandCut(command())}>
                        <CopyButton text={command} label="Copy command" words="Copy" />
                    </Show>
                </div>
                {/* Under way, find counts its first line, as the live line shows it (find.ts). */}
                <pre class="cmd-text">
                    <span class="ps" aria-hidden="true" data-find-skip>${" "}</span>
                    <For each={tokens()[0]}>{token}</For>
                    <span data-find-skip={p.live || undefined}>
                        <For each={tokens()[1]}>{token}</For>
                    </span>
                </pre>
            </div>
            {"\n"}
            {/* Under way, find counts only the command (find.ts): its output keeps changing. */}
            <div class="cmd-out tsec" data-find-skip={p.live || undefined}>
                <div class="tsec-head" data-find-skip>
                    <span>Output</span>
                </div>
                <Show
                    when={p.live}
                    fallback={
                        <Show when={lines().length} fallback={<p class="none" data-find-skip>{p.tool.status === "ok" || failed() ? "No output" : p.tool.status === "denied" ? "It didn't run" : "Nothing yet"}</p>}>
                            <pre class={failed() ? "err" : ""}>
                                <For each={lines()}>{(l, i) => <>{i() > 0 && "\n"}<span class={lineTone(l) ?? ""}>{l}</span></>}</For>
                            </pre>
                        </Show>
                    }
                >
                    <Show when={progress()} fallback={<p class="none">Nothing yet</p>}>
                        <pre ref={(el) => ((out = el), (atEnd = true))} onScroll={() => out && (atEnd = out.scrollHeight - out.scrollTop - out.clientHeight < 40)}>
                            {progress()}
                        </pre>
                    </Show>
                </Show>
            </div>
            <div class="cmd-foot" data-find-skip>
                <Show when={!p.live && !p.task && p.tool.status !== "denied"} fallback={<span>{p.live ? "Running" : p.task ? p.task : "Declined"}</span>}>
                    <span class={`pill ${failed() ? "red" : ""}`}>{p.code !== undefined ? `Exit ${p.code}` : failed() ? "Failed" : "Exit 0"}</span>
                </Show>
                <Show when={p.time}>
                    <span class="num">{p.time}</span>
                </Show>
                <Show when={!p.live && lines().length > 8}>
                    <span class="num">{plural(lines().length, "line")}</span>
                </Show>
                <Show when={!p.live && p.tool.outputTruncated && !full()}>
                    <button class="link-btn" disabled={loading()} onClick={(e) => (e.stopPropagation(), void load())}>
                        {loading() ? "Loading…" : "Show full output"}
                    </button>
                </Show>
            </div>
        </div>
    );
}

function Section(p: { label: string; children: JSX.Element; aside?: JSX.Element }) {
    return (
        <section class="tsec">
            <header class="tsec-head">
                <span>{p.label}</span>
                {p.aside}
            </header>
            {p.children}
        </section>
    );
}

function Output(p: { tool: ToolBlock; bare?: boolean }) {
    const session = useContext(CardFoldsContext).sessionId;
    const [full, setFull] = createSignal<string>();
    const [loading, setLoading] = createSignal(false);
    const text = () => stripAnsi(full() ?? p.tool.output ?? "");
    const load = async () => {
        setLoading(true);
        try {
            setFull((await rpc.call("session.toolOutput", { id: session ?? app.activeId!, toolId: p.tool.id })).output);
        } catch (e) {
            reportError(e);
        } finally {
            setLoading(false);
        }
    };
    const more = () => (
        <Show when={p.tool.outputTruncated && !full()}>
            <button class="link-btn" disabled={loading()} onClick={load}>
                {loading() ? "Loading…" : "Show full output"}
            </button>
        </Show>
    );
    return (
        <Show when={text().trim()}>
            <Show
                when={p.bare}
                fallback={
                    <Section label={p.tool.status === "error" ? "Error" : "Output"} aside={more()}>
                        <pre class={`term-out cmd-out ${p.tool.status === "error" ? "err" : ""}`}>{text()}</pre>
                    </Section>
                }
            >
                <pre class={`tcard-out ${p.tool.status === "error" ? "err" : ""}`}>{text()}</pre>
                <Show when={p.tool.outputTruncated && !full()}>
                    <div class="tcard-more" data-find-skip>{more()}</div>
                </Show>
            </Show>
        </Show>
    );
}

type DiagnosticReport = NonNullable<ToolBlock["diagnostics"]>;

function diagnosticCounts(r: DiagnosticReport) {
    return {
        errors: r.files.reduce((a, f) => a + f.newErrors, 0),
        warnings: r.files.reduce((a, f) => a + f.newWarnings, 0),
        fixed: r.files.reduce((a, f) => a + f.fixed, 0),
    };
}

/** A group's word from the language server: each file as its latest report in the group left it. */
function groupDiagnostics(tools: ToolBlock[]): DiagnosticReport | undefined {
    const last = new Map<string, DiagnosticReport["files"][number]>();
    for (const t of tools) for (const f of t.diagnostics?.files ?? []) last.set(f.path, f);
    const files = [...last.values()];
    return files.length ? { files, omitted: files.reduce((a, f) => a + f.total - f.items.length, 0) } : undefined;
}

/** On the row: what the language server found after the edit, at a glance. */
function DiagnosticsChip(p: { report: DiagnosticReport }) {
    const c = () => diagnosticCounts(p.report);
    const title = () => {
        const { errors, warnings, fixed } = c();
        const parts = [errors && plural(errors, "new error"), warnings && plural(warnings, "new warning"), fixed && `${fixed} fixed`].filter(Boolean);
        return `Language server: ${parts.join(", ")}`;
    };
    return (
        <span class={`diag-chip ${c().errors ? "err" : c().warnings ? "" : "ok"}`} title={title()} data-find-skip>
            <Show when={c().errors}>
                <span><CircleX size={11} />{c().errors}</span>
            </Show>
            <Show when={c().warnings}>
                <span><AlertTriangle size={11} />{c().warnings}</span>
            </Show>
            <Show when={!c().errors && !c().warnings && c().fixed}>
                <span><CircleCheck size={11} />{c().fixed} fixed</span>
            </Show>
        </span>
    );
}

/** In the details: each new problem, its place opening the file there. */
function Diagnostics(p: { report: DiagnosticReport }) {
    const items = () => p.report.files.flatMap((f) => f.items);
    const more = () => p.report.omitted;
    const multi = () => p.report.files.length > 1;
    const aside = () => {
        const { errors, warnings, fixed } = diagnosticCounts(p.report);
        return [errors && plural(errors, "error"), warnings && plural(warnings, "warning"), fixed && `${fixed} fixed`].filter(Boolean).join(" · ");
    };
    return (
        <Section label="Diagnostics" aside={<span class="diag-aside">{aside()}</span>}>
            <Show when={items().length} fallback={<div class="detail-note">Earlier problems are fixed.</div>}>
                <ul class="diag-list">
                    <For each={items()}>
                        {(i) => (
                            <li class={`diag-item ${i.severity}`}>
                                <span class="diag-icon">{i.severity === "error" ? <CircleX size={12} /> : <AlertTriangle size={12} />}</span>
                                <button class="diag-at mono" title={`Open ${i.path} at line ${i.line}`} onClick={() => void openInEditor(i.path, i.line, { col: i.col })}>
                                    {multi() ? `${i.path}:` : ""}{i.line}:{i.col}
                                </button>
                                <span class="diag-msg" title={i.message}>{i.message}</span>
                                <Show when={i.code}>
                                    <span class="diag-code mono">{i.source ? `${i.source}(${i.code})` : i.code}</span>
                                </Show>
                            </li>
                        )}
                    </For>
                </ul>
                <Show when={more() > 0}>
                    <div class="detail-note">and {plural(more(), "more problem")}</div>
                </Show>
            </Show>
        </Section>
    );
}

function Todos(p: { todos: TodoEntry[] }) {
    return (
        <ul class="todo-list">
            <For each={p.todos}>
                {(t) => (
                    <li class={t.status}>
                        <span class="todo-box" />
                        <span>{t.status === "in_progress" ? (t.activeForm ?? t.content) : t.content}</span>
                    </li>
                )}
            </For>
        </ul>
    );
}

/** `openLink`: the row's header (and its open button) is hidden, so the details offer to open the file. */
function ToolDetails(p: { tool: ToolBlock; openLink?: boolean }) {
    return <RenderBoundary raw={() => p.tool}><div class="tool-card"><ToolDetailsContent {...p} /></div></RenderBoundary>;
}

function ToolDetailsContent(p: { tool: ToolBlock; openLink?: boolean }) {
    const folds = useContext(CardFoldsContext);
    const t = () => p.tool;
    const input = () => t().input ?? {};
    return (
        <>
            <Show when={t().approval && t().approval !== "sandboxed" && t().approval !== "hook"}>
                <div class="approval-note">
                    <ShieldCheck size={13} /> Approved by the auto-mode reviewer: {t().approval}
                </div>
            </Show>
            <Show when={p.openLink && !t().diff && toolFile(t())}>
                {(f) => (
                    <button class="link-btn tool-open" data-find-skip onClick={() => void openInEditor(f().path, f().line)}>
                        <SquareArrowOutUpRight size={13} /> Open in editor
                    </button>
                )}
            </Show>
            <Show when={toolKind(t().name) === "CreatePullRequest" && toolGithub(t())}>
                {(to) => (
                    <div>
                        <button class="link-btn tool-open" data-find-skip onClick={() => openOnGithub(to(), folds.sessionId)}>
                            Review
                        </button>
                        <Show when={/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.exec(t().output ?? "")}>
                            {(url) => (
                                <>
                                    {" · "}
                                    <button class="link-btn tool-open" data-find-skip onClick={() => void openExternal(url()[0])}>
                                        Open
                                    </button>
                                </>
                            )}
                        </Show>
                    </div>
                )}
            </Show>
            <Switch
                fallback={
                    <>
                        <Show when={Object.keys(input()).length}>
                            <Section label="Input">
                                <CodeBlock code={JSON.stringify(input(), null, 2)} lang="json" bare maxHeight={240} />
                            </Section>
                        </Show>
                        <Output tool={t()} />
                    </>
                }
            >
                <Match when={t().diff}>
                    <DiffView diff={t().diff!} maxLines={80} header headerAction={<Show when={toolFile(t())}>{(f) => <OpenFileButton path={f().path} line={f().line} />}</Show>} />
                    <Show when={t().diagnostics}>{(r) => <Diagnostics report={r()} />}</Show>
                    <Show when={t().status === "error"}>
                        <Output tool={t()} />
                    </Show>
                </Match>
                <Match when={t().name === "Bash" || t().name === "Monitor"}>
                    <Section label="Command">
                        <CodeBlock code={String(input().command ?? "")} lang="bash" bare />
                    </Section>
                    <Show when={t().status === "running" && t().progress} fallback={<Output tool={t()} />}>
                        <Section label="Output">
                            <pre class="term-out cmd-out">{stripAnsi(t().progress ?? "")}</pre>
                        </Section>
                    </Show>
                </Match>
                <Match when={t().agent}>
                    <button class="link-btn" onClick={() => openAgents(t().id)}>
                        <Bot size={13} /> View its activity
                    </button>
                    <Show when={t().output && t().status !== "running"}>
                        <Section label="Report">
                            <Markdown text={t().output ?? ""} class="small" />
                        </Section>
                    </Show>
                </Match>
                <Match when={t().name === "TodoWrite"}>
                    <Todos todos={(input().todos as TodoEntry[]) ?? []} />
                </Match>
                <Match when={t().name === "AskUserQuestion"}>
                    <Section label="Question">
                        <div class="detail-q">{String(input().question ?? "")}</div>
                    </Section>
                    <Show when={t().summary}>
                        <Section label="Answer">
                            <div class="detail-q">{t().summary}</div>
                        </Section>
                    </Show>
                </Match>
                <Match when={t().name === "Read" || t().name === "Grep" || t().name === "Glob" || t().name === "LS"}>
                    <Output tool={t()} />
                </Match>
            </Switch>
        </>
    );
}
