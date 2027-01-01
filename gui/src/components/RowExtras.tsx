// What a session's row menu offers beyond the usual (Sidebar.tsx RowMenu), loaded the first time the rail is pointed
// at or focused: Wake now, Snooze ▸ (until a time), and More ▸ (Regenerate title, Never auto-settle, New session in its
// folder). And the whole menu of several rows picked together (BulkItems), which a click on one row never needs.

import "../styles/snooze.css";
import { createSignal, For, Show } from "solid-js";
import { render } from "solid-js/web";
import { AlarmClock, AlarmClockOff, Anchor, Archive, ArchiveRestore, Check, CheckCheck, Ellipsis, Plus, Sparkles, Trash2, Undo2, X } from "lucide-solid";
import { newSessionIn } from "../lib/home-project";
import { isSnoozed } from "../lib/session-order";
import type { SessionSummary } from "@shared/protocol";
import { activeSummary, neverSettle, regenerateTitle, snoozeProblem, snoozeSessions, wakeSessions } from "../state/row-actions";
import { sessionCount, type BulkPlan } from "../lib/rail-select";
import { archiveSessions, deleteSessions, newSession, settleSessions } from "../state/actions";
import { customProblem, fromLocalInput, localInput, nextMorning, snoozeChoices } from "../lib/snooze";
import { Dialog } from "./ui/Dialog";
import { Submenu } from "./ui/Submenu";

/** Custom…: a dialog of its own (a field to type in can't be in a menu, whose keys move between its items). */
function askCustom(ids: readonly string[]) {
    const host = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => {
        const [value, setValue] = createSignal(localInput(nextMorning(Date.now())));
        const [problem, setProblem] = createSignal<string>();
        const close = () => {
            dispose();
            host.remove();
        };
        const submit = (e: Event) => {
            e.preventDefault();
            const at = fromLocalInput(value());
            const wrong = customProblem(at, Date.now());
            if (wrong) return void setProblem(wrong);
            close();
            void snoozeSessions(ids, at!);
        };
        return (
            <Dialog open onClose={close} title={ids.length === 1 ? "Snooze until when?" : `Snooze ${sessionCount(ids.length)} until when?`} width={360}>
                {/* noValidate: a past time gets the app's own line below, not the browser's bubble for `min`. */}
                <form class="snz-custom" noValidate onSubmit={submit}>
                    <input class="input" type="datetime-local" aria-label="Wake at" autofocus value={value()} min={localInput(Date.now())} aria-invalid={Boolean(problem())} aria-describedby={problem() ? "snz-problem" : undefined} onInput={(e) => (setValue(e.currentTarget.value), setProblem(undefined))} />
                    <Show when={problem()}>{(p) => <p id="snz-problem" class="snz-problem" role="alert">{p()}</p>}</Show>
                    <div class="dialog-actions">
                        <span class="grow" />
                        <button type="button" class="btn btn-ghost" onClick={close}>Cancel</button>
                        <button type="submit" class="btn btn-primary">Snooze</button>
                    </div>
                </form>
            </Dialog>
        );
    }, host);
}

/** `plan`: several picked (a selected row's menu): every action for all of them. Otherwise Wake now, Snooze and More for `ids`. */
export default function RowExtras(p: { ids: readonly string[]; close: () => void; plan?: BulkPlan; clear?: () => void }) {
    return <Show when={p.plan} fallback={<><SnoozeItems ids={p.ids} close={p.close} /><MoreItems id={p.ids[0]!} close={p.close} /></>}>{(plan) => <BulkItems plan={plan()} close={p.close} clear={p.clear!} />}</Show>;
}

/** What's used less, a step away: More ▸. New session in its folder: the row's project (or worktree), on its machine. */
function MoreItems(p: { id: string; close: () => void }) {
    const s = () => activeSummary(p.id);
    return (
        <Submenu icon={<Ellipsis size={14} />} label="More" width={264}>
            <TitleItem id={p.id} close={p.close} />
            <KeepItem id={p.id} close={p.close} />
            <Show when={s()}>
                {(s) => (
                    <button role="menuitem" class="menu-item" title={s().from ?? s().cwd} onClick={() => (p.close(), newSession(s().from ?? s().cwd, s()))}>
                        <Plus size={14} /><span class="menu-item-name">{newSessionIn(s().projectName)}</span>
                    </button>
                )}
            </Show>
        </Submenu>
    );
}

/** The actions on several selected sessions, as menu items (a selected row's context menu). */
function BulkItems(p: { plan: BulkPlan; close: () => void; clear: () => void }) {
    // Read once: closing the menu ends the selection it was opened on before an item's action runs.
    const plan = p.plan;
    const n = (ids: readonly string[]) => sessionCount(ids.length);
    return (
        <>
            <div class="menu-label">{plan.delete.length} selected</div>
            <Show when={plan.settle.length}>
                <button role="menuitem" class="menu-item" onClick={() => (p.close(), void settleSessions(plan.settle, true))}>
                    <CheckCheck size={14} /><span class="menu-item-name">Settle {n(plan.settle)}</span>
                </button>
            </Show>
            <Show when={plan.unsettle.length}>
                <button role="menuitem" class="menu-item" onClick={() => (p.close(), void settleSessions(plan.unsettle, false))}>
                    <Undo2 size={14} /><span class="menu-item-name">Back in play</span>
                </button>
            </Show>
            <SnoozeItems ids={plan.delete} close={p.close} />
            <Show when={plan.archive.length}>
                <button role="menuitem" class="menu-item" onClick={() => (p.close(), void archiveSessions(plan.archive, true))}>
                    <Archive size={14} /><span class="menu-item-name">Archive {n(plan.archive)}</span>
                </button>
            </Show>
            <Show when={plan.restore.length}>
                <button role="menuitem" class="menu-item" onClick={() => (p.close(), void archiveSessions(plan.restore, false))}>
                    <ArchiveRestore size={14} /><span class="menu-item-name">Restore {n(plan.restore)}</span>
                </button>
            </Show>
            <button role="menuitem" class="menu-item" onClick={() => (p.close(), p.clear())}>
                <X size={14} /><span class="menu-item-name">Clear selection</span>
            </button>
            <div class="menu-sep" />
            <button role="menuitem" class="menu-item" data-danger onClick={() => (p.close(), void deleteSessions(plan.delete))}>
                <Trash2 size={14} /><span class="menu-item-name">Delete {n(plan.delete)}</span>
            </button>
        </>
    );
}

function TitleItem(p: { id: string; close: () => void }) {
    return (
        <button role="menuitem" class="menu-item" onClick={() => (p.close(), void regenerateTitle(p.id))}>
            <Sparkles size={14} /><span class="menu-item-name">Regenerate title</span>
        </button>
    );
}

/** Never auto-settle, checked when it's set. Not for an archived one: it's out of the list. */
function KeepItem(p: { id: string; close: () => void }) {
    const s = () => activeSummary(p.id);
    return (
        <Show when={s() && !s()!.archived}>
            <button role="menuitemcheckbox" aria-checked={Boolean(s()!.neverSettle)} class="menu-item" onClick={() => (p.close(), void neverSettle(p.id, !s()!.neverSettle))}>
                <Anchor size={14} /><span class="menu-item-name">Never auto-settle</span>
                <span class="menu-check"><Show when={s()!.neverSettle}><Check size={14} /></Show></span>
            </button>
        </Show>
    );
}

function SnoozeItems(p: { ids: readonly string[]; close: () => void }) {
    const every = (accept: (row: SessionSummary) => boolean) => p.ids.length > 0 && p.ids.every((id) => {
        const row = activeSummary(id);
        return !!row && accept(row);
    });
    const snoozable = () => every((s) => !snoozeProblem(s.id, s));
    const snoozed = () => every(isSnoozed);
    const choose = (at: number) => {
        p.close();
        void snoozeSessions(p.ids, at);
    };
    return (
        <>
            <Show when={snoozed()}>
                <button role="menuitem" class="menu-item" onClick={() => (p.close(), void wakeSessions(p.ids))}>
                    <AlarmClockOff size={14} /><span class="menu-item-name">Wake now</span>
                </button>
            </Show>
            <Show when={snoozable()}>
                <Submenu icon={<AlarmClock size={14} />} label={p.ids.length > 1 ? `Snooze ${sessionCount(p.ids.length)}` : "Snooze"} width={240}>
                    {/* The times as of its opening. */}
                    <For each={snoozeChoices(Date.now())}>
                        {(c) => (
                            <button role="menuitem" class="menu-item snz-opt" onClick={() => choose(c.at)}>
                                <span class="menu-item-name">{c.label}</span>
                                <span class="menu-item-note">{c.hint}</span>
                            </button>
                        )}
                    </For>
                    <div class="menu-sep" />
                    <button role="menuitem" class="menu-item snz-opt" onClick={() => (p.close(), askCustom(p.ids))}>
                        <span class="menu-item-name">Custom…</span>
                    </button>
                </Submenu>
            </Show>
        </>
    );
}
