import { createEffect, createMemo, createSignal, For, on, Show, untrack } from "solid-js";
import { AlertTriangle } from "lucide-solid";
import { changedLabel, confirmRestore, restoreAction, rewindChoices, rewindPrompt, type RewindChoice } from "../../../src/agent/rewind-options";
import { app } from "../state/app";
import { createRewind } from "../state/rewind";
import { rewindOpen, setRewindOpen } from "../state/ui";
import { plural } from "../lib/format";
import { rewindTimes } from "../lib/rewind-times";
import { Dialog } from "./ui/Dialog";
import "../styles/rewind.css";
import { userMovedFocus } from "../lib/focus-trap";

export function RewindDialog() {
    const close = () => setRewindOpen(false);
    // Pin it to the opening session. Switching sessions closes the dialog.
    const form = createRewind(() => rewindOpen() ? untrack(() => app.activeId) : undefined, close);
    const { list, chosen, plan, planning, running, busy, warnings } = form;
    const times = createMemo(() => rewindTimes(list()?.map((t) => t.at) ?? []));
    const [confirming, setConfirming] = createSignal<{ choice: RewindChoice; planId: string }>();
    createEffect(on(plan, () => setConfirming(undefined)));
    const request = (choice: RewindChoice) => {
        const p = plan();
        if (!p || !form.allowed(choice)) return;
        if (choice.code && form.outside()) {
            setConfirming({ choice, planId: p.planId });
            return;
        }
        setConfirming(undefined);
        void form.go(choice.value, p.planId);
    };
    const confirm = () => {
        const c = confirming();
        if (!c) return;
        setConfirming(undefined);
        void form.go(c.choice.value, c.planId, true);
    };
    // The prompts come after the dialog has put the keyboard on what it had (Cancel, the first row of the last list, or
    // nothing yet): once they're here (or shown, once a reply ends), it goes to the chosen prompt, else the first, so
    // Tab and Enter start from the list.
    let listEl: HTMLDivElement | undefined;
    createEffect(
        on([list, () => running()], ([t, waiting]) => {
            if (!t?.length || waiting || !rewindOpen()) return;
            requestAnimationFrame(() => {
                if (!listEl?.isConnected) return;
                // Not if the user has moved it since the dialog opened.
                const dialog = listEl.closest('[role="dialog"]');
                if (!dialog || userMovedFocus(dialog)) return;
                const chosenRow = listEl.querySelector<HTMLElement>(".rw-item.on");
                const at = document.activeElement;
                if (at === chosenRow || (!chosenRow && listEl.contains(at))) return;
                (chosenRow ?? listEl.querySelector<HTMLElement>(".rw-item"))?.focus();
            });
        }),
    );
    /** Up and Down (round the ends, as the branch dialog's list goes), Home and End move between the prompts; Enter picks one. */
    const onListKey = (e: KeyboardEvent) => {
        const rows = [...(listEl?.querySelectorAll<HTMLElement>(".rw-item") ?? [])];
        const at = rows.indexOf(document.activeElement as HTMLElement);
        if (at < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
        const n = rows.length;
        const to = e.key === "ArrowDown" ? (at + 1) % n : e.key === "ArrowUp" ? (at - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
        if (to < 0) return;
        e.preventDefault();
        rows[to]!.focus();
    };
    /** How many files the plan restores, those past the list's end too. */
    const listedCount = () => (plan()?.restore.length ?? 0) + (plan()?.more ?? 0);
    /** Nothing to rewind to (yet, or while a response runs): the line, and Close alone. */
    const empty = () => running() || Boolean(form.error()) || list()?.length === 0;
    const actions = (
        <>
            <button class={`btn btn-ghost ${empty() ? "" : "dlg-foot-left"}`} onClick={close}>
                {empty() ? "Close" : "Cancel"}
            </button>
            <Show when={!empty()}>
                <For each={[...rewindChoices].reverse()}>
                    {(choice) => (
                        <button class={choice.value === "both" ? "btn btn-primary" : "btn"} disabled={!form.allowed(choice)} onClick={() => request(choice)}>
                            {choice.label}
                        </button>
                    )}
                </For>
            </Show>
        </>
    );
    return (
        <Dialog open={rewindOpen()} onClose={close} title={empty() ? "Rewind" : "Rewind to before which prompt?"} width={560} class="rw" footer={actions}>
            <Show when={!running()} fallback={<div class="panel-empty">Wait for the response to finish, or stop it.</div>}>
                <Show when={list()} fallback={<div class="panel-empty">{form.error() || "Loading…"}</div>}>
                    <Show when={list()!.length} fallback={<div class="panel-empty">Nothing to rewind to yet.</div>}>
                        <div class="rw-list" role="radiogroup" aria-label="Prompts" ref={listEl} onKeyDown={onListKey}>
                            <For each={list()}>
                                {(t, i) => (
                                    <button class={`rw-item ${chosen() === t.index ? "on" : ""}`} role="radio" aria-checked={chosen() === t.index} disabled={busy()} onClick={() => form.pick(t.index)}>
                                        <span class="radio-dot" />
                                        <span class="rw-text">{rewindPrompt(t.text)}</span>
                                        <Show when={changedLabel(t)}>{(label) => <span class="rw-changed">{label()}</span>}</Show>
                                        <Show when={t.at}>{(at) => <time class="rw-changed" dateTime={new Date(at()).toISOString()} title={new Date(at()).toLocaleString()}>{times()[i()]}</time>}</Show>
                                    </button>
                                )}
                            </For>
                        </div>
                        <Show when={planning()}>
                            <p class="rw-checking dim">Checking what it changes…</p>
                        </Show>
                        <Show when={plan()}>
                            <div class="rw-plan">
                                <For each={[warnings()?.forked, warnings()?.refused, warnings()?.backends].filter(Boolean)}>
                                    {(message) => (
                                        <div class="note" data-tone="amber">
                                            <AlertTriangle size={13} />
                                            <div class="note-body">{message}</div>
                                        </div>
                                    )}
                                </For>
                                <Show when={warnings()?.none}>{(message) => <div class="rw-none">{message()}</div>}</Show>
                                <Show when={plan()!.restore.length}>
                                    {/* Said only when it isn't the row's own count: changes since then, from later prompts or by hand. */}
                                    <Show when={listedCount() !== form.selected()?.files}>
                                        <div class="rw-head">{plan()!.whole ? `${plural(listedCount(), "file")} changed since then:` : `Cavvy changed ${plural(listedCount(), "file")} ${plan()!.forked ? "in this session since the fork" : "since then"}:`}</div>
                                    </Show>
                                    <div class="rw-files">
                                        <For each={plan()!.restore}>
                                            {(r) => (
                                                <div class="rw-file">
                                                    <span class={`rw-action ${r.action === "delete" ? "rw-action-del" : ""}`}>{restoreAction(r.action)}</span>
                                                    <span class="path" title={r.path}>
                                                        <Show when={r.path.lastIndexOf("/") >= 0}>
                                                            <span class="path-dir">{r.path.slice(0, r.path.lastIndexOf("/") + 1)}</span>
                                                        </Show>
                                                        <span class="path-base">{r.path.slice(r.path.lastIndexOf("/") + 1)}</span>
                                                    </span>
                                                    <Show when={r.outside}>
                                                        <span class="tag" data-tone="amber">changed outside</span>
                                                    </Show>
                                                </div>
                                            )}
                                        </For>
                                    </div>
                                    <Show when={plan()!.more}>
                                        <div class="rw-foot">and {plan()!.more} more</div>
                                    </Show>
                                </Show>
                                <For each={plan()!.skipped}>
                                    {(s) => (
                                        <div class="note" data-tone="amber">
                                            <AlertTriangle size={13} />
                                            <div class="note-body">
                                                <span class="mono">{s.path}</span> {s.reason}
                                            </div>
                                        </div>
                                    )}
                                </For>
                                <Show when={warnings()?.shell}>{(message) => <div class="rw-foot">{message()}</div>}</Show>
                                <Show when={confirming()}>
                                    <div class="note" data-tone="red">
                                        <AlertTriangle size={13} />
                                        <div class="note-body">{confirmRestore.text}</div>
                                        <button class="btn btn-sm btn-danger" onClick={confirm}>{confirmRestore.yes}</button>
                                    </div>
                                </Show>
                            </div>
                        </Show>
                    </Show>
                </Show>
            </Show>
            {/* Above the buttons: beside them, the row is too wide for the dialog. */}
            <Show when={form.canUndo()}>
                <div class="rw-undo">
                    <button class="link-btn" disabled={busy()} onClick={form.undo}>Undo last restore</button>
                </div>
            </Show>
        </Dialog>
    );
}
