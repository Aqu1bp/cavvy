// A sub-agent's own view, in the main area, drawn as a turn of the session is: what the parent asked (on the
// right, as a prompt), what it did (runs of steps, one quiet line each, and what it said on the way), what's
// under way (the live line, at the end), and what it reported. It takes no messages, so where the composer would
// be there's one line saying how it's doing instead. An agent is a Task call, or a task Claude Code or Codex
// delegated.

import { createEffect, createMemo, createSignal, Index, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { ArrowLeft, Bot, ChevronRight, CornerDownLeft, Square } from "lucide-solid";
import { LiveLine } from "./LiveLine";
import { createLiveLine, workSegments } from "../lib/live-line";
import { prefs } from "../state/prefs";
import type { AgentRun, Block, NoticeBlock, TextBlock, ThinkingBlock } from "@shared/protocol";
import { app, homeFolderOf, loadAgent, machineFor, type SessionHandle } from "../state/app";
import { modelName, refLabel } from "../lib/model-catalog";
import { newSession, stopAgent } from "../state/actions";
import { paneDock, setAgentFocus } from "../state/ui";
import { clock, duration, plural } from "../lib/format";
import { now } from "../lib/clock";
import { groupBlocks, type Item } from "../lib/activity";
import { ActivityGroup, CardFoldsProvider, Thinking, WorkRun } from "./blocks/Activity";
import { shortModelRef } from "../../../src/transcript/tool-words";
import { Markdown } from "./blocks/Markdown";
import { ClosePane, Crumb, CrumbSep, TitleBar } from "./Header";
import { sessionTitle } from "../state/session-row";
import { Monogram } from "./Sidebar";
import { Notice } from "./blocks/Notices";
import { InteractionTab } from "./InteractionDock";
import { ErrorCards } from "./ErrorCards";
import { AgentMark } from "./ui/AgentMark";
import { agentProvider } from "../lib/agent-marks";

const live = (a: AgentRun) => a.status === "running" || a.status === "waiting";

/** How long it ran, or has been running. */
function elapsed(a: AgentRun): string {
    return duration(Math.max(0, (a.endedAt ?? (live(a) ? now() : a.startedAt)) - a.startedAt)).replace(/^(\d+)ms$/, "0s");
}

/** Whether agent `id` is `top`, or one of its own sub-agents (or theirs). */
function within(agents: AgentRun[], id: string, top: string): boolean {
    let cur: string | undefined = id;
    for (let depth = 0; cur !== undefined && depth < 9; depth++) {
        if (cur === top) return true;
        cur = agents.find((x) => x.id === cur)?.parentId;
    }
    return false;
}

function statusLine(a: AgentRun): string {
    switch (a.status) {
        case "running":
            return `Working · ${elapsed(a)}`;
        case "waiting":
            return "Waiting for you";
        case "done":
            return `Done in ${elapsed(a)}`;
        case "failed":
            return `Failed after ${elapsed(a)}`;
        case "stopped":
            return `Stopped after ${elapsed(a)}`;
    }
}

/** Its steps as a turn's are: runs of them, one quiet line each that opens into its rows, and what it said between. */
function Log(p: { agent: AgentRun; agents: AgentRun[]; items: Item[]; lastText?: string }) {
    const running = () => live(p.agent);
    // Its own sub-agents (a delegated Codex task's) get their row, which opens each one's view.
    const own = () => p.agents.filter((x) => x.parentId === p.agent.id);
    const segs = createMemo(() => workSegments(p.items) ?? []);
    const renderItem = (it: () => Item) => (
        <Switch>
            <Match when={it().kind === "activity" && (it() as Extract<Item, { kind: "activity" }>)}>{(g) => <ActivityGroup tools={g().tools} steps={g().steps} card={g().card} turnRunning={running()} agents={own()} flat hideLive={running()} />}</Match>
            <Match when={it().kind === "block" && (it() as { block: Block }).block}>
                {(b) => (
                    <Switch>
                        <Match when={b().t === "text" && (b() as TextBlock)}>{(t) => <Markdown text={t().text} streaming={running() && t().id === p.lastText} find={t().id} />}</Match>
                        <Match when={b().t === "thinking" && (b() as ThinkingBlock)}>{(t) => <Thinking block={t()} live={false} />}</Match>
                        <Match when={b().t === "notice" && (b() as NoticeBlock)}>{(n) => <Notice block={n()} />}</Match>
                    </Switch>
                )}
            </Match>
        </Switch>
    );
    return (
        <Index each={segs()}>
            {(seg) => (
                <Show when={seg().kind === "work"} fallback={renderItem(() => (seg() as { item: Item }).item)}>
                    <div class="wseg">
                        <WorkRun items={(seg() as { items: Item[] }).items ?? []} hideLive={running()}>
                            <Index each={(seg() as { items: Item[] }).items ?? []}>{(it) => renderItem(it)}</Index>
                        </WorkRun>
                    </div>
                </Show>
            )}
        </Index>
    );
}

export function AgentView(p: { handle: SessionHandle; agent: AgentRun }) {
    const a = () => p.agent;
    // One whose turn the window doesn't have: its steps, instructions and report come now.
    createEffect(() => { if (a().partial) void loadAgent(p.handle, a().id); });
    const st = () => p.handle.view.state;
    const [unfolded, setUnfolded] = createSignal(false);
    const [fullTask, setFullTask] = createSignal(false);
    /** A task this long opens and closes: an agent's instructions run long. */
    const longTask = () => Boolean(a().prompt && (a().prompt!.split("\n").length > 6 || a().prompt!.length > 520));
    /** The sub-agent whose own this one is (a delegated task's): what it came from, and goes back to. */
    const parent = () => (a().parentId ? p.handle.view.agents.find((x) => x.id === a().parentId) : undefined);
    const parentName = () => parent()?.description || "Sub-agent";
    const back = () => setAgentFocus(parent()?.id);

    const lastText = () => {
        for (let i = a().blocks.length - 1; i >= 0; i--) {
            const b = a().blocks[i]!;
            // Its earlier turns' words aren't what its latest turn ended on.
            if (b.id === a().turnAfter) return undefined;
            if (b.t === "text") return b;
            if (b.t === "tool") return undefined;
        }
        return undefined;
    };
    /** What it handed back: its report, or the words it ended on. */
    const result = () => (live(a()) ? undefined : a().report?.trim() || lastText()?.text.trim() || undefined);
    // Finished, the work folds away under its result; the result isn't in the fold too.
    const items = createMemo(() => groupBlocks(!live(a()) && lastText() && result() === lastText()!.text.trim() ? a().blocks.filter((b) => b.id !== lastText()!.id) : a().blocks));
    const showWork = () => live(a()) || unfolded();
    const model = () => (a().model ? shortModelRef(a().model) : st().model ? modelName(st().model!) : "Session model");
    /** The model and whose it is, by name ("Sonnet · Claude Code · OpenRouter"), never its ref. */
    const modelTitle = () => {
        const l = a().model ? refLabel(a().model!, app.models) : st().model ? { name: modelName(st().model!), provider: st().model!.providerName } : undefined;
        return l && (l.provider ? `${l.name} · ${l.provider}` : l.name);
    };
    const provider = () => agentProvider(a(), st().model?.provider, p.handle.view.agents);
    /** What's under way, on the live line at the end of its steps: what it waits on you for, else its call running. */
    const activeLine = createLiveLine(() => a().status === "running" ? a().blocks : undefined, () => ({
        interactions: [], showThinking: prefs.showThinking, cwd: st().cwd, home: app.hello?.homeDir,
    }));
    const line = createMemo(() => a().status === "waiting" ? { key: "wait", kind: "wait" as const, label: "Waiting for you" } : activeLine());
    /** What it's waiting on you for (its own sub-agents' requests too): answered here as in the session. */
    const asks = () => st().interactions.filter((i) => i.kind === "permission" && i.agentId !== undefined && within(p.handle.view.agents, i.agentId, a().id));
    // The transcript keeps room at its end for the dock, which grows while it asks. (--dock-h goes on
    // the box that reads it: not inherited, and not passed down with `inherit`; stage.css.) A floating
    // inspector or diff reader ends above it, as in the session (Panes.tsx SessionView).
    let dock: HTMLDivElement | undefined;
    const key = {};
    const [dockH, setDockH] = createSignal(72);
    onMount(() => {
        const ro = new ResizeObserver(() => {
            const h = dock?.offsetHeight ?? 0;
            setDockH(h);
            paneDock(key, h);
        });
        if (dock) ro.observe(dock);
        onCleanup(() => {
            ro.disconnect();
            paneDock(key, undefined);
        });
    });

    return (
        <>
            <TitleBar end={<ClosePane />}>
                <Crumb title={`New session in ${st().projectName}`} onClick={() => newSession(homeFolderOf(p.handle.id, st().cwd), machineFor(p.handle.id))}>
                    <Monogram name={st().projectName} size={14} />
                    <span class="truncate">{st().projectName}</span>
                </Crumb>
                <CrumbSep />
                <Crumb title={parent() ? "Back to the session" : "Back to the session (Esc)"} onClick={() => setAgentFocus(undefined)}>
                    <span class="truncate">{sessionTitle(p.handle)}</span>
                </Crumb>
                <CrumbSep />
                <Show when={parent()}>
                    {(up) => (
                        <>
                            <Crumb title={`Back to ${parentName()} (Esc)`} onClick={() => setAgentFocus(up().id)}>
                                <Bot size={14} />
                                <span class="truncate">{parentName()}</span>
                            </Crumb>
                            <CrumbSep />
                        </>
                    )}
                </Show>
                <span class="crumb-here">
                    <Bot size={14} />
                    <span class="truncate">{a().description || "Sub-agent"}</span>
                </span>
            </TitleBar>
            <div class="stage">
                <div class="transcript-wrap convo-wrap">
                    <section class="transcript convo" aria-label="Sub-agent transcript" style={{ "--dock-h": `${dockH()}px` }}>
                        <div class="transcript-col convo-col agentview">
                            {/* What the parent asked: on the right, as a prompt, under where it came from. */}
                            <div class="msg-user agent-task">
                                <span class="msg-tag" data-find-skip>
                                    {parent() ? `From ${parentName()}` : "From the session"}
                                </span>
                                <div class={`bubble user-bubble ${longTask() && !fullTask() ? "clamped" : ""}`}>
                                    <span class="user-text">{a().prompt || a().description || "No instructions were recorded."}</span>
                                    <Show when={longTask()}>
                                        <button class="link-btn bubble-more" aria-expanded={fullTask()} onClick={() => setFullTask(!fullTask())}>
                                            {fullTask() ? "Show less" : "Show more"}
                                        </button>
                                    </Show>
                                </div>
                                <div class="msg-actions" data-find-skip>
                                    <time class="msg-time" dateTime={new Date(a().startedAt).toISOString()}>{clock(a().startedAt)}</time>
                                </div>
                            </div>
                            <div class="turn">
                                <Show when={!live(a()) && items().length}>
                                    <button class="tools-head worklog-head fold worked" aria-expanded={unfolded()} onClick={() => setUnfolded(!unfolded())}>
                                        <span class="num">Worked for {elapsed(a())}</span>
                                        <ChevronRight size={13} class="chev" data-open={unfolded() || undefined} />
                                    </button>
                                </Show>
                                <Show when={a().dropped && showWork()}>
                                    <div class="agent-dropped">{plural(a().dropped!, "earlier step")} not shown</div>
                                </Show>
                                <Show when={showWork()}>
                                    <CardFoldsProvider sessionId={p.handle.id}>
                                        <Log agent={a()} agents={p.handle.view.agents} items={items()} lastText={lastText()?.id} />
                                    </CardFoldsProvider>
                                </Show>
                                <Show when={live(a())}>
                                    <LiveLine state={line()} />
                                </Show>
                                <Show when={a().replayed && !a().blocks.length && !a().partial}>
                                    <div class="agentview-note">Its steps aren't kept once the session is reopened.</div>
                                </Show>
                                <Show when={result()}>
                                    <Markdown text={result()!} sessionId={p.handle.id} />
                                    <button class="agent-returned" onClick={back}>
                                        <CornerDownLeft size={13} /> Report returned to <span class="link">{parent() ? parentName() : sessionTitle(p.handle)}</span>
                                    </button>
                                </Show>
                            </div>
                            <div class="transcript-end" style={{ "--dock-h": `${dockH()}px` }} />
                        </div>
                    </section>
                </div>
                <div class="composer-dock" ref={dock}>
                    <div class="composer-col">
                        <ErrorCards place="composer" />
                        <Show when={asks().length}>
                            <InteractionTab sessionId={p.handle.id} items={asks()} />
                        </Show>
                        <div class="agentbar" role="status">
                            <span class="agent-mark" data-state={a().status === "running" ? "working" : a().status}>
                                <AgentMark provider={provider()} />
                                <span class="agent-dot" />
                            </span>
                            <span class="agentbar-status">{statusLine(a())}</span>
                            <span class="agentbar-model truncate" title={modelTitle()}>
                                {model()}<Show when={a().effort}>{(effort) => ` · ${effort()}`}</Show>
                            </span>
                            <span class="grow" />
                            <button class="btn btn-sm" onClick={back} title={parent() ? `Back to ${parentName()}` : "Back to session"}>
                                <ArrowLeft size={13} /> Back{" "}
                                <span class="kbd-group" aria-hidden="true">
                                    <kbd class="kbd">Esc</kbd>
                                </span>
                            </button>
                            <Show when={live(a()) && a().taskId}>
                                <button class="btn btn-sm btn-danger" onClick={() => void stopAgent(p.handle.id, a().id)}>
                                    <Square size={9} fill="currentColor" stroke-width={0} />
                                    Stop this agent
                                </button>
                            </Show>
                        </div>
                    </div>
                </div>
            </div>
        </>
    );
}
