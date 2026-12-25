// In the header of a session that's part of a run: the run's other sessions,
// each its model and how it's doing, one click away.

import { For, Match, Show, Switch, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { ChevronLeft, ChevronRight, X } from "lucide-solid";
import type { SessionSummary } from "@shared/protocol";
import { activate } from "../state/navigation";
import { app } from "../state/app";
import { handleFor } from "../state/handles";
import { runStatus } from "../lib/run-status";
import { byRunOrder } from "../lib/session-order";
import { runModelName } from "../lib/model-name";
import { ProviderIcon } from "./ui/ProviderIcon";

function state(s: SessionSummary) {
    return runStatus(handleFor(s.id)?.view.state.status ?? s.status, s.run?.outcome);
}

export function RunSwitcher(p: { id: string }) {
    const run = () => app.sessions.find((s) => s.id === p.id)?.run;
    // Archived ones are out of the way here too. In the sidebar group's order.
    const members = () => (run() ? app.sessions.filter((s) => s.run?.id === run()!.id).sort(byRunOrder) : []);
    let list: HTMLDivElement | undefined;
    /** The strip's fades: "more-l", "more-r", where more models are scrolled out of sight. */
    const [edges, setEdges] = createSignal("");
    /** The sides with a model scrolled out of sight that's waiting on you: its arrow says so. */
    const [asks, setAsks] = createSignal("");
    const measure = () => {
        if (!list) return;
        setEdges(`${list.scrollLeft > 2 ? "more-l" : ""} ${list.scrollLeft + list.clientWidth < list.scrollWidth - 2 ? "more-r" : ""}`);
        const box = list.getBoundingClientRect();
        const waiting = [...list.querySelectorAll('.status-icon[data-status="needs"]')].map((el) => el.getBoundingClientRect());
        setAsks(`${waiting.some((r) => r.left < box.left) ? "l" : ""}${waiting.some((r) => r.right > box.right) ? "r" : ""}`);
    };
    /** The one you're on is never the one scrolled away. */
    const reveal = () => (list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" }), measure());
    onMount(() => {
        // The window, the side panel or the title changes the strip's room; a model starting or finishing, its tabs' widths.
        const seen = new ResizeObserver(reveal);
        createEffect(() => {
            seen.disconnect();
            if (list) seen.observe(list);
            for (const el of list?.children ?? []) seen.observe(el);
            members();
        });
        onCleanup(() => seen.disconnect());
    });
    createEffect(on(() => p.id, () => queueMicrotask(reveal), { defer: true }));
    return (
        <Show when={members().length > 1}>
            <div class="runs">
                <div
                    class={`runs-list ${edges()}`}
                    ref={list}
                    role="tablist"
                    aria-label={`Models given “${run()!.label}”`}
                    onScroll={measure}
                    onWheel={(e) => {
                        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
                        e.currentTarget.scrollLeft += e.deltaY;
                        e.preventDefault();
                    }}
                >
                <For each={members()}>
                    {(s) => (
                        <button class="runs-item" role="tab" aria-selected={s.id === p.id} title={`${s.run!.modelName}: ${state(s).word}\n${s.cwd}`} onClick={() => s.id !== p.id && void activate(s.id)}>
                            {/* Working: the rail's breathing dot in place of its mark. Waiting on you or stopped: a glyph after its name. */}
                            <Show when={state(s).tone === "running"} fallback={<ProviderIcon id={s.run!.model.split(":")[0]!} size={13} />}>
                                <span class="status-working" aria-hidden="true" />
                            </Show>
                            {/* "Opus 5.5", not "Opus 5.5 (claude-opus-5-5)": the tooltip has the whole of it. */}
                            <span class="runs-name">{runModelName(s.run!)}</span>
                            <Switch>
                                <Match when={state(s).tone === "waiting"}>
                                    <span class="status-icon" data-status="needs" role="img" aria-label="Needs you"><span class="status-dot" /></span>
                                </Match>
                                <Match when={state(s).tone === "stopped"}>
                                    <span class="status-icon" data-status="failed" role="img" aria-label="Stopped"><X size={14} stroke-width={2.6} /></span>
                                </Match>
                            </Switch>
                        </button>
                    )}
                </For>
                </div>
                <For each={[-1, 1] as const}>
                    {(dir) => (
                        <Show when={edges().includes(dir < 0 ? "more-l" : "more-r")}>
                            <button class={`icon-btn icon-btn-sm runs-more ${dir < 0 ? "l" : "r"}`} data-needs={asks().includes(dir < 0 ? "l" : "r") || undefined} tabIndex={-1} aria-label={`${dir < 0 ? "Earlier models" : "More models"}${asks().includes(dir < 0 ? "l" : "r") ? ": one needs you" : ""}`} onClick={() => list?.scrollBy({ left: dir * Math.max(80, list.clientWidth - 60), behavior: "smooth" })}>
                                {dir < 0 ? <ChevronLeft size={13} /> : <ChevronRight size={13} />}
                            </button>
                        </Show>
                    )}
                </For>
            </div>
        </Show>
    );
}
