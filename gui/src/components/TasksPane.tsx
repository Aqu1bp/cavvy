import "../styles/tasks.css";
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { Bot, GalleryVerticalEnd, GitPullRequest, KeyRound, Plug, SquareTerminal } from "lucide-solid";
import type { SessionHandle } from "../state/app";
import { backgroundAsked } from "../state/notifications";
import { reportError } from "../state/toasts";
import { rpc } from "../state/app";
import { setMcpOpen } from "../state/ui";
import { needsAttention, shownName, statusLabel } from "../lib/mcp";
import { openExternal } from "../lib/platform";
import { rowLive, type WorkRow } from "../lib/background";
import { Group, WorkList } from "./BackgroundTasks";

/** Pull requests the agent watches: it's woken when checks fail or someone comments. A click opens the pull request. */
function Watches(p: { handle: SessionHandle }) {
    // Monitors are commands of their own (time left, from the shell list).
    const watches = () => (p.handle.view.state.watches ?? []).filter((w) => w.kind !== "monitor" && w.kind !== "sign-in");
    const tone = (detail?: string) => (/failing|conflicts|can't reach/.test(detail ?? "") ? "red" : /passed/.test(detail ?? "") ? "green" : "neutral");
    return (
        <Show when={watches().length}>
            <Group title="Watching">
                <For each={watches()}>
                    {(w) => {
                        const text = (
                            <>
                                <span class="bg-icon">
                                    <GitPullRequest size={14} />
                                </span>
                                <span class="row-text">
                                    <span class="row-title">{w.label.replace(/ in \S+$/, "")}</span>
                                    <span class="row-sub">Wakes the agent on news</span>
                                </span>
                                <Show when={w.detail}>
                                    <span class="tag" data-tone={tone(w.detail)}>
                                        {w.detail}
                                    </span>
                                </Show>
                            </>
                        );
                        return (
                            <div class="bg-row">
                                <Show when={w.url} fallback={<span class="bg-main bg-static">{text}</span>}>
                                    {(url) => (
                                        <button type="button" class="bg-main" aria-label={`Open ${w.label}`} onClick={() => void openExternal(url())}>
                                            {text}
                                        </button>
                                    )}
                                </Show>
                                <button type="button" class="btn btn-sm btn-ghost" aria-label={`Stop watching ${w.label}`} onClick={() => void rpc.call("session.stopWatch", { id: p.handle.id, watchId: w.id }).catch(reportError)}>
                                    Stop watching
                                </button>
                            </div>
                        );
                    }}
                </For>
            </Group>
        </Show>
    );
}

/** An MCP server's state, in the kit's tones. */
const TONE: Record<string, string> = { err: "red", warn: "amber", ok: "green" };

/**
 * The session's own: the secrets the user gave it, by name (its shell commands see them until forgotten or the
 * session closes), and MCP servers that failed or ask for approval (healthy ones stay out of the way). A server
 * opens the MCP list on it.
 */
function SessionGroup(p: { handle: SessionHandle }) {
    const names = () => p.handle.view.state.secrets ?? [];
    const flagged = () => p.handle.view.state.mcp.filter(needsAttention);
    return (
        <Show when={names().length || flagged().length}>
            <Group title="Session">
                <For each={names()}>
                    {(name) => (
                        <div class="bg-row">
                            <span class="bg-main bg-static">
                                <span class="bg-icon">
                                    <KeyRound size={14} />
                                </span>
                                <span class="row-text">
                                    <span class="row-title mono">${name}</span>
                                    <span class="row-sub">New shell commands see it</span>
                                </span>
                            </span>
                            <button type="button" class="btn btn-sm btn-ghost" aria-label={`Forget ${name}`} onClick={() => void rpc.call("session.forgetSecret", { id: p.handle.id, name }).catch(reportError)}>
                                Forget
                            </button>
                        </div>
                    )}
                </For>
                <For each={flagged()}>
                    {(m) => (
                        <div class="bg-row">
                            <button type="button" class="bg-main" aria-label={`MCP server ${shownName(m.name)}: ${statusLabel(m).text}`} onClick={() => setMcpOpen({ focus: m.name })}>
                                <span class="bg-icon">
                                    <Plug size={14} />
                                </span>
                                <span class="row-text">
                                    <span class="row-title">{shownName(m.name)}</span>
                                    <Show when={m.error} fallback={<span class="row-sub">Review what it runs</span>}>
                                        <span class="row-sub bg-err selectable">{m.error}</span>
                                    </Show>
                                </span>
                                <span class="tag" data-tone={TONE[statusLabel(m).tone ?? ""] ?? "neutral"}>
                                    {statusLabel(m).text}
                                </span>
                            </button>
                        </div>
                    )}
                </For>
            </Group>
        </Show>
    );
}

const filters = ["all", "agents", "commands"] as const;
const names = { all: "All", agents: "Agents", commands: "Commands" };

export default function TasksPane(p: { handle: SessionHandle; agents: WorkRow[]; commands: WorkRow[] }) {
    const [filter, setFilter] = createSignal<typeof filters[number]>("all");
    // Asked for from a notification, /tasks or the composer: what it's about may be filtered out.
    createEffect(on(backgroundAsked, () => setFilter("all"), { defer: true }));
    const st = () => p.handle.view.state;
    const rows = createMemo(() => filter() === "all" ? [...p.agents, ...p.commands] : filter() === "agents" ? p.agents : p.commands);
    const counts = createMemo(() => {
        const agents = p.agents.filter(rowLive).length;
        const commands = p.commands.filter(rowLive).length;
        return { agents, commands, all: agents + commands };
    });
    const extras = () => filter() !== "agents" && ((st().watches ?? []).some((w) => w.kind !== "monitor" && w.kind !== "sign-in") || st().secrets?.length || st().mcp.some(needsAttention));
    const any = () => rows().length || (filter() !== "commands" && p.handle.view.agentsMore) || extras();
    return (
        <div class="tasks-pane">
            <div class="task-filters" role="group" aria-label="Filter background tasks">
                <For each={filters}>{(id) => (
                    <button type="button" aria-pressed={filter() === id} onClick={() => setFilter(id)}>
                        {id === "agents" ? <Bot size={14} /> : id === "commands" ? <SquareTerminal size={14} /> : null}
                        {names[id]}
                        <Show when={counts()[id]}><span class="task-count num">{counts()[id]}</span></Show>
                    </button>
                )}</For>
            </div>
            <Show when={any()} fallback={
                <div class="blank task-empty">
                    <GalleryVerticalEnd size={24} />
                    <p class="blank-title">{filter() === "all" ? "No background tasks yet" : filter() === "agents" ? "No agents yet" : "No commands yet"}</p>
                    <Show when={filter() === "all"}><p>Agents and background commands appear here.</p></Show>
                </div>
            }>
                <div class="bg">
                    {/* A new filter starts with its own fold and pointer state. */}
                    <Show when={filter()} keyed>{(tab) => <WorkList handle={p.handle} tab={tab} rows={rows()} />}</Show>
                    <Show when={extras()}>
                        <Watches handle={p.handle} />
                        <SessionGroup handle={p.handle} />
                    </Show>
                </div>
            </Show>
        </div>
    );
}
