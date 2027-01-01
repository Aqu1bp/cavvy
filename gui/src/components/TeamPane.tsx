// The side panel's Team tab: orchestrated work at a glance (docs/orchestrate.md). How far it is, the machines it runs
// on, and its tasks: those that need you first, then at work, next, and done. A task opens its agent's chat.

import "../styles/team.css";
import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { Check, ChevronRight, Circle, Ellipsis, Pause, Play, Square, X } from "lucide-solid";
import type { WorkMachine, WorkTask, WorkView } from "@shared/protocol";
import { app, type SessionHandle } from "../state/app";
import { controlTeam, openAgent, teamOf } from "../state/team";
import { counted, doneOf, live, taskLine, teamLine } from "../lib/orchestrate";
import { now } from "../lib/clock";
import { plural, turnDuration } from "../lib/format";
import { machineLabel } from "../lib/team-names";
import { shortModelRef } from "../../../src/transcript/tool-words";
import { AgentMark } from "./ui/AgentMark";
import { Menu } from "./ui/Menu";

const minutes = (ms: number) => (ms < 60_000 ? "<1m" : turnDuration(Math.floor(ms / 60_000) * 60_000).replace(/ 0s$/, ""));

function Row(p: { t: WorkTask; all: readonly WorkTask[]; current?: boolean; where: boolean; lead: string }) {
    const line = () => taskLine(p.t, p.all);
    const state = () => (p.t.asks || p.t.held ? "needs" : p.t.state);
    const time = () => (p.t.since === undefined ? undefined : live(p.t) ? now() - p.t.since : p.t.endedAt !== undefined ? p.t.endedAt - p.t.since : undefined);
    const sub = () => [p.where && p.t.state !== "waiting" ? machineLabel(p.t.machine ?? "") : "", line().text].filter(Boolean).join(" · ");
    const inside = (
        <>
            <span class="team-mark" data-state={state()} title={p.t.model ? shortModelRef(p.t.model) : undefined}>
                <Show when={p.t.state !== "done"} fallback={<Check size={14} stroke-width={2.4} />}>
                    <Show when={p.t.state !== "failed"} fallback={<X size={14} stroke-width={2.4} />}>
                        <Show when={p.t.state !== "waiting"} fallback={<Circle size={12} />}>
                            <AgentMark provider={p.t.model?.split(":")[0]} size={15} />
                        </Show>
                    </Show>
                </Show>
            </span>
            <span class="row-text">
                <span class="row-title">{p.t.title}</span>
                <Show when={p.t.state !== "done" && sub()}>
                    <span class="row-sub" data-tone={line().tone} title={sub()}>{sub()}</span>
                </Show>
            </span>
            <Show when={p.t.state === "done" && (p.t.added || p.t.removed)}>
                <span class="stat team-stat">
                    <span class="stat-add">+{(p.t.added ?? 0).toLocaleString()}</span>
                    <span class="stat-del">−{(p.t.removed ?? 0).toLocaleString()}</span>
                </span>
            </Show>
            <Show when={p.t.state !== "done" && time() !== undefined}>
                <span class="bg-when num">{minutes(time()!)}</span>
            </Show>
        </>
    );
    return (
        <div class="bg-row team-row" data-state={state()} data-current={p.current || undefined}>
            <Show when={p.t.session} fallback={<span class="bg-main">{inside}</span>}>
                {(id) => (
                    <button type="button" class="bg-main" aria-current={p.current ? "true" : undefined} aria-label={`${p.t.title}: ${sub() || "done"}`} onClick={() => openAgent(id(), p.lead)}>
                        {inside}
                    </button>
                )}
            </Show>
        </div>
    );
}

function Section(p: { title: string; tasks: WorkTask[]; all: readonly WorkTask[]; fold?: boolean; tone?: "amber"; current?: string; where: boolean; lead: string }) {
    const [opened, setOpen] = createSignal(false);
    const open = () => opened() || !p.fold;
    const by = createMemo(() => new Map(p.tasks.map((t) => [t.id, t])));
    const Name = (): JSX.Element => <><span class="bg-title">{p.title}</span><span class="bg-count num">{p.tasks.length}</span></>;
    return (
        <Show when={p.tasks.length}>
            <section class="bg-group" data-tone={p.tone}>
                <header class="bg-head">
                    <Show when={p.fold} fallback={<Name />}>
                        <button type="button" class="bg-fold" aria-expanded={open()} onClick={() => setOpen(!open())}>
                            <ChevronRight size={12} class="chev" data-open={open() || undefined} />
                            <Name />
                        </button>
                    </Show>
                </header>
                <div class="bg-rows team-rows" hidden={!open()} inert={!open()}>
                    <For each={p.tasks.map((t) => t.id)}>
                        {(id) => <Show when={by().get(id)}>{(t) => <Row t={t()} all={p.all} where={p.where} lead={p.lead} current={Boolean(p.current && t().session?.split("/").at(-1) === p.current)} />}</Show>}
                    </For>
                </div>
            </section>
        </Show>
    );
}

/** A machine: how many agents it has, and how busy it is. Pressed, the tasks shown are its own. */
function Machine(p: { m: WorkMachine; on: boolean; pick: () => void }) {
    const busy = () => Math.round((p.m.load ?? 0) * 100);
    const said = () => (p.m.problem ? "Not used" : p.m.away ? (p.m.away === "offline" ? "Offline" : "Reconnecting…") : p.m.agents ? plural(p.m.agents, "agent") : "Free");
    return (
        <button type="button" class="team-machine" aria-pressed={p.on} data-away={p.m.away} title={p.m.problem ?? (p.m.away ? undefined : `${p.m.agents} of ${p.m.most} agents · processor ${busy()}%`)} onClick={p.pick}>
            <span class="team-machine-name">{machineLabel(p.m.name)}</span>
            <span class="team-machine-said num">{said()}</span>
            <span class="team-load" aria-hidden="true"><i style={{ transform: `scaleX(${p.m.away ? 0 : (p.m.load ?? 0)})` }} data-full={busy() >= 90 || undefined} /></span>
        </button>
    );
}

function Head(p: { id: string; v: WorkView }) {
    const [menu, setMenu] = createSignal(false);
    let more: HTMLButtonElement | undefined;
    const line = () => teamLine(p.v);
    const tasks = () => counted(p.v);
    const going = () => p.v.state === "working" || p.v.state === "paused";
    const took = () => minutes((p.v.endedAt ?? now()) - p.v.since);
    return (
        <header class="team-head">
            <div class="team-head-line">
                <div class="team-sum">
                    <h2 class="team-count num">
                        <Show when={tasks().length} fallback={line().text}>{doneOf(p.v)} of {tasks().length} done</Show>
                    </h2>
                    <p class="team-said" data-tone={line().tone}>
                        <Show when={tasks().length}>{line().text} · </Show><span class="num">{took()}</span>
                    </p>
                </div>
                <Show when={going()}>
                    <Show
                        when={p.v.state === "paused"}
                        fallback={<button type="button" class="btn btn-sm" onClick={() => void controlTeam(p.id, "pause")}><Pause size={12} /> Pause</button>}
                    >
                        <button type="button" class="btn btn-sm btn-primary" onClick={() => void controlTeam(p.id, "resume")}><Play size={12} /> Resume</button>
                    </Show>
                    <button ref={more} type="button" class="icon-btn icon-btn-sm" title="More" aria-label="More for the team" aria-haspopup="menu" aria-expanded={menu()} onClick={() => setMenu(!menu())}><Ellipsis size={15} /></button>
                    <Menu label="Team actions" open={menu()} anchor={() => more} onClose={() => setMenu(false)} align="end" width={210}>
                        <button role="menuitem" class="menu-item" data-danger onClick={() => (setMenu(false), void controlTeam(p.id, "stop"))}>
                            <Square size={12} /><span class="menu-item-name">Stop for good</span>
                        </button>
                    </Menu>
                </Show>
            </div>
            <Show when={tasks().length}>
                <div class="team-bar" role="img" data-paused={p.v.state === "paused" || undefined} aria-label={`${doneOf(p.v)} of ${tasks().length} tasks done`}>
                    <For each={tasks().map((t) => t.id)}>{(id) => {
                        const t = () => p.v.tasks.find((x) => x.id === id);
                        return <i data-state={t()?.asks ? "needs" : t()?.state} />;
                    }}</For>
                </div>
            </Show>
        </header>
    );
}

export default function TeamPane(p: { handle: SessionHandle }) {
    const team = createMemo(() => teamOf(p.handle.view.state));
    const [only, setOnly] = createSignal<string>();
    return (
        <Show when={team()} fallback={<div class="blank"><p class="blank-title">No team here</p></div>}>
            {(w) => {
                const v = () => w().view;
                const machines = () => v().machines ?? [];
                const several = () => machines().length > 1;
                const mine = (t: WorkTask) => only() === undefined || (t.state !== "waiting" && (t.machine ?? "") === only());
                const shown = (f: (t: WorkTask) => boolean) => v().tasks.filter((t) => f(t) && mine(t));
                const needs = (t: WorkTask) => Boolean(live(t) && (t.asks || t.held));
                const part = { all: () => v().tasks, where: () => several() && only() === undefined };
                return (
                    <div class="team">
                        <Head id={w().id} v={v()} />
                        <Show when={several() && (v().state === "working" || v().state === "paused")}>
                            <div class="team-machines" role="group" aria-label="Show one machine's tasks">
                                <For each={machines().map((m) => m.name)}>{(name) => (
                                    <Show when={machines().find((m) => m.name === name)}>{(m) => <Machine m={m()} on={only() === name} pick={() => setOnly(only() === name ? undefined : name)} />}</Show>
                                )}</For>
                            </div>
                        </Show>
                        <div class="team-list">
                            <Show when={!v().tasks.length}>
                                <p class="team-empty">Tasks show here once they're planned.</p>
                            </Show>
                            <Section title="Needs you" tone="amber" tasks={shown(needs)} all={part.all()} where={part.where()} current={app.activeId} lead={w().id} />
                            <Section title="Failed" tasks={shown((t) => t.state === "failed")} all={part.all()} where={part.where()} current={app.activeId} lead={w().id} />
                            <Section title={v().state === "paused" ? "Paused" : "Working"} tasks={shown((t) => live(t) && !needs(t))} all={part.all()} where={part.where()} current={app.activeId} lead={w().id} />
                            <Section title="Next" tasks={shown((t) => t.state === "waiting")} all={part.all()} where={part.where()} current={app.activeId} lead={w().id} />
                            <Section title="Done" fold={v().state === "working" || v().state === "paused"} tasks={shown((t) => t.state === "done")} all={part.all()} where={part.where()} current={app.activeId} lead={w().id} />
                        </div>
                    </div>
                );
            }}
        </Show>
    );
}
