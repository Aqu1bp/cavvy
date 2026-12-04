// A pull request's review guide: an ordered tour written by a model, only when asked for. An overview, then stops
// (a title, why to read it there, the files and lines it points at), then Everything else, so no changed file is
// left out. The stops appear as they're written; a stop's file opens in Files at its lines.

import { createEffect, createMemo, For, Match, on, onCleanup, onMount, Show, Switch } from "solid-js";
import type { GhGuideSpot, GhGuideStop } from "@shared/protocol";
import { Spinner } from "../ui/bits";
import { duration, plural, usd } from "../../lib/format";
import { now } from "../../lib/clock";
import { modelName } from "../../lib/model-name";
import { dirOf, nameOf } from "../../lib/inspector";
import { app } from "../../state/app";
import { setSettingsTab, settingsTab } from "../../state/ui";
import { cancelGuide, loadGuide, prOf, writeGuide } from "../../state/github";
import { Body, When } from "./bits";
import { usePr } from "./context";
import { pageKeys } from "./keys";

const spotLines = (s: GhGuideSpot) => (s.start === undefined ? "" : s.end !== undefined && s.end !== s.start ? `${s.start}–${s.end}` : String(s.start));

function Stop(p: { stop: GhGuideStop; n: number; on: boolean; onOpen: (spot: GhGuideSpot) => void; onPick: () => void }) {
    let el: HTMLLIElement | undefined;
    createEffect(on(() => p.on, (is) => is && el?.scrollIntoView({ block: "nearest" }), { defer: true }));
    return (
        <li ref={el} class="gh-stop" classList={{ on: p.on }} onClick={p.onPick}>
            <span class="gh-stop-n num" aria-hidden="true">{p.n}</span>
            <div class="gh-stop-main">
                <h4 class="gh-stop-title selectable">
                    {p.stop.title}
                    <Show when={p.stop.changedSince}>
                        <span class="tag" data-tone="amber">Changed since</span>
                    </Show>
                </h4>
                <Body text={p.stop.why} class="gh-stop-why" empty="" />
                <div class="gh-stop-spots">
                    <For each={p.stop.spots}>
                        {(s) => (
                            <button class="gh-spot-btn" title={`${s.path}${spotLines(s) ? `, lines ${spotLines(s)}` : ""}: open in Files`} onClick={(e) => (e.stopPropagation(), p.onOpen(s))}>
                                <span class="path">
                                    <Show when={dirOf(s.path)}>
                                        <span class="path-dir">{dirOf(s.path)}</span>
                                    </Show>
                                    <span class="path-base">{nameOf(s.path)}</span>
                                </span>
                                <Show when={spotLines(s)}>
                                    <span class="gh-spot-lines num">{spotLines(s)}</span>
                                </Show>
                                <Show when={s.partly}>
                                    <span class="tag">Partly read</span>
                                </Show>
                            </button>
                        )}
                    </For>
                </div>
            </div>
        </li>
    );
}

export function Guide(p: {
    /** The stop picked (J and K move it; Files shows it as "Stop 3 of 8"). */
    at?: number;
    onPick: (i: number | undefined) => void;
    onOpen: (i: number, spot: GhGuideSpot) => void;
    onFile: (path: string) => void;
}) {
    const view = usePr();
    const state = () => prOf(view.number)?.guide;
    // Read when the tab opens, and again for another head (Show changes) or another base (a retarget).
    createEffect(on(() => `${view.pr().head.sha} ${view.pr().base.ref}`, () => void loadGuide(view.number)));
    // No model to write one with: asked again when the models change (one connected in Settings), and on the way
    // back from Settings.
    createEffect(on([() => app.models.map((g) => g.models.length).join(), settingsTab], () => state()?.error?.code === "no_model" && !settingsTab() && void loadGuide(view.number), { defer: true }));
    const guide = () => state()?.guide;
    /** The files of Everything else that were read in part: counted there, beside the ones that say so (a stop's say so on the stop). */
    const partlyRest = createMemo(() => {
        const partly = new Set(guide()?.partly);
        return new Set(guide()?.rest.filter((path) => partly.has(path)));
    });
    const writing = () => state()?.status === "writing";
    /** The stops on screen: the guide's, or those written so far. */
    const stops = createMemo<readonly GhGuideStop[]>(() => (writing() || (state()?.status === "failed" && !guide()) ? (state()?.partial ?? []) : (guide()?.stops ?? state()?.partial ?? [])));
    const model = () => state()?.modelName ?? (state()?.model ? modelName(state()!.model!) : undefined);
    const err = () => state()?.error;
    const unfinished = () => state()?.status === "failed" && Boolean(state()?.partial?.length) && !guide();
    onMount(() => {
        const move = (by: 1 | -1) => {
            const n = stops().length;
            if (!n) return;
            p.onPick(Math.max(0, Math.min(n - 1, (p.at ?? (by > 0 ? -1 : n)) + by)));
        };
        pageKeys.j = () => move(1);
        pageKeys.k = () => move(-1);
        onCleanup(() => {
            delete pageKeys.j;
            delete pageKeys.k;
        });
    });
    const write = () => void writeGuide(view.number);
    const WriteButton = (b: { label: string; primary?: boolean }) => (
        <button class={b.primary ? "btn btn-primary" : "btn btn-sm"} title={model() ? `Written by ${model()}` : undefined} onClick={write}>
            {b.label}
        </button>
    );
    return (
        <div class="gh-guide gh-scroll">
            <Show when={view.newCommits() !== 0}>
                <div class="note selectable" role="status">
                    <span class="note-body">{view.newCommits() > 0 ? plural(view.newCommits(), "new commit") : "New commits"}</span>
                    <button class="link-btn" onClick={() => view.showChanges()}>
                        Show changes
                    </button>
                </div>
            </Show>
            <Switch>
                <Match when={!state()}>
                    <div class="blank">
                        <Spinner size={14} class="blank-spinner" />
                    </div>
                </Match>
                <Match when={writing()}>
                    <div class="gh-guide-status" role="status">
                        <Spinner size={13} />
                        <span>Writing the guide…</span>
                        <Show when={state()!.startedAt && now() - state()!.startedAt! >= 1000}>
                            <span class="gh-guide-time num">{duration(now() - state()!.startedAt!)}</span>
                        </Show>
                        <span class="grow" />
                        <button class="btn btn-sm" onClick={() => void cancelGuide(view.number)}>
                            Stop
                        </button>
                    </div>
                </Match>
                <Match when={err()?.code === "no_model"}>
                    <div class="blank selectable" role="alert">
                        <p class="blank-title">Choose a model in Settings to write guides.</p>
                        <button class="btn btn-sm" onClick={() => setSettingsTab("general")}>
                            Settings
                        </button>
                    </div>
                </Match>
                <Match when={state()!.status === "failed" && err()?.code === "cancelled"}>
                    <div class="gh-guide-status">
                        <span class="tag" data-tone="amber">Unfinished</span>
                        <span class="grow" />
                        <WriteButton label="Write again" />
                    </div>
                </Match>
                <Match when={state()!.status === "failed"}>
                    <div class="gh-guide-status selectable" role="alert">
                        <span title={err()?.message}>Couldn't write the guide.</span>
                        <Show when={unfinished()}>
                            <span class="tag" data-tone="amber">Unfinished</span>
                        </Show>
                        <span class="grow" />
                        <WriteButton label="Try again" />
                    </div>
                </Match>
                <Match when={state()!.status === "none" && !guide()}>
                    <div class="blank">
                        <p class="blank-title">No guide yet</p>
                        <WriteButton label="Write a guide" primary />
                    </div>
                </Match>
            </Switch>
            <Show when={guide() && !writing()}>
                {(g) => (
                    <>
                        <Show when={state()?.stale}>
                            <div class="note selectable" data-tone="amber" role="status">
                                <span class="note-body">Written for an earlier version</span>
                                <button class="link-btn" title={model() ? `Written by ${model()}` : undefined} onClick={write}>
                                    Update guide
                                </button>
                            </div>
                        </Show>
                        <div class="gh-guide-overview">
                            <Body text={guide()!.overview} empty="" />
                            <p class="gh-guide-meta">
                                {guide()!.modelName ?? modelName(guide()!.model)} · <When at={guide()!.createdAt} />
                                <Show when={guide()!.cost !== undefined}> · {usd(guide()!.cost!)}</Show>
                            </p>
                        </div>
                    </>
                )}
            </Show>
            <Show when={stops().length}>
                <ol class="gh-stops">
                    <For each={stops()}>{(s, i) => <Stop stop={s} n={i() + 1} on={p.at === i()} onPick={() => p.onPick(i())} onOpen={(spot) => p.onOpen(i(), spot)} />}</For>
                </ol>
            </Show>
            <Show when={guide() && !writing() && (guide()!.rest.length || guide()!.unread)}>
                <section class="gh-guide-rest" aria-label="Everything else">
                    <h4>Everything else</h4>
                    <Show when={guide()!.unread}>
                        <p class="gh-guide-unread">Not read: {plural(guide()!.unread!, "file")}</p>
                    </Show>
                    <Show when={partlyRest().size}>
                        <p class="gh-guide-unread">Partly read: {plural(partlyRest().size, "file")}</p>
                    </Show>
                    <div class="gh-stop-spots">
                        <For each={guide()!.rest}>
                            {(path) => (
                                <button class="gh-spot-btn" title={`${path}: open in Files`} onClick={() => p.onFile(path)}>
                                    <span class="path">
                                        <Show when={dirOf(path)}>
                                            <span class="path-dir">{dirOf(path)}</span>
                                        </Show>
                                        <span class="path-base">{nameOf(path)}</span>
                                    </span>
                                    <Show when={partlyRest().has(path)}>
                                        <span class="tag">Partly read</span>
                                    </Show>
                                    <Show when={state()?.stale?.files.includes(path)}>
                                        <span class="tag" data-tone="amber">Changed since</span>
                                    </Show>
                                </button>
                            )}
                        </For>
                    </div>
                </section>
            </Show>
        </div>
    );
}

/** A guide's stops as Files tours them: the ones on screen, for the pull request `n`. */
export function guideStops(n: number): readonly GhGuideStop[] {
    const s = prOf(n)?.guide;
    return s?.status === "writing" ? (s.partial ?? []) : (s?.guide?.stops ?? s?.partial ?? []);
}
