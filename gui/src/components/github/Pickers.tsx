// The pickers of a pull request's or an issue's side: people (and teams) to review or assign, labels, the milestone.
// Each searches as you type and acts as you pick; the list stays open for another.

import { createEffect, createResource, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import { Check, Search } from "lucide-solid";
import { Popover } from "../ui/Popover";
import { Spinner } from "../ui/bits";
import { failureOf } from "../../state/github";

export interface PickerProps<T> {
    label: string;
    placeholder: string;
    open: boolean;
    anchor: () => HTMLElement | undefined;
    onClose: () => void;
    /** What matches a search (empty at first). */
    load: (query: string) => Promise<T[]>;
    id: (t: T) => string;
    name: (t: T) => string;
    sub?: (t: T) => string | undefined;
    lead?: (t: T) => JSX.Element;
    picked: (t: T) => boolean;
    /** Does it at once. A refusal shows in the list, which stays open. */
    onPick: (t: T) => void | Promise<unknown>;
    none: string;
    /** One at a time (the milestone): picking closes the list. */
    single?: boolean;
}

/** How long typing rests before the search is run. */
const REST_MS = 180;

export function Picker<T>(p: PickerProps<T>) {
    let input: HTMLInputElement | undefined;
    let list: HTMLDivElement | undefined;
    const [q, setQ] = createSignal("");
    const [asked, setAsked] = createSignal("");
    const [sel, setSel] = createSignal(0);
    const [busy, setBusy] = createSignal<string>();
    const [refused, setRefused] = createSignal<string>();
    const [found] = createResource(
        () => p.open && ([asked()] as const),
        async ([query]): Promise<{ items: T[]; error?: string; of: string }> => {
            try {
                return { items: await p.load(query), of: query };
            } catch (e) {
                return { items: [], error: failureOf(e).message, of: query };
            }
        },
    );
    /** Enter pressed before what's typed was searched for: the first of its results is picked when they come. */
    let entered: string | undefined;
    createEffect(() => {
        const f = found();
        if (entered === undefined || !p.open || found.loading || f?.of !== entered) return;
        entered = undefined;
        const t = f.items[0];
        if (t) void choose(t);
    });
    createEffect(
        on(() => p.open, (o) => {
            entered = undefined;
            if (!o) return;
            setQ("");
            setAsked("");
            setSel(0);
            setRefused(undefined);
            requestAnimationFrame(() => input?.focus());
        }),
    );
    createEffect(
        on(q, (text) => {
            const t = setTimeout(() => setAsked(text.trim()), REST_MS);
            onCleanup(() => clearTimeout(t));
        }, { defer: true }),
    );
    createEffect(on(asked, () => setSel(0), { defer: true }));
    const rows = () => found()?.items ?? [];
    const choose = async (t: T) => {
        if (busy()) return;
        setBusy(p.id(t));
        setRefused(undefined);
        try {
            await p.onPick(t);
            if (p.single) p.onClose();
        } catch (e) {
            setRefused(failureOf(e).message);
        } finally {
            setBusy(undefined);
            input?.focus();
        }
    };
    const onKey = (e: KeyboardEvent) => {
        const n = rows().length;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!n) return;
            setSel((s) => (s + (e.key === "ArrowDown" ? 1 : -1) + n) % n);
            requestAnimationFrame(() => list?.querySelector(".menu-item.sel")?.scrollIntoView({ block: "nearest" }));
        } else if (e.key === "Enter") {
            e.preventDefault();
            // The list shown is for an earlier search (typing rests a moment before it's run): this one is run now,
            // and Enter is for its first result, not for a row of the old list.
            const typed = q().trim();
            if (found.loading || found()?.of !== typed) {
                entered = typed;
                setAsked(typed);
                return;
            }
            const t = rows()[sel()];
            if (t) void choose(t);
        }
    };
    return (
        <Popover class="rv-picker gh-picker" open={p.open} anchor={p.anchor} onClose={p.onClose} placement="bottom" align="end" width={280} maxHeight={380}>
            <div role="dialog" aria-label={p.label} onKeyDown={onKey}>
                <label class="rv-search">
                    <Search size={13} />
                    <input ref={input} value={q()} onInput={(e) => ((entered = undefined), setQ(e.currentTarget.value))} placeholder={p.placeholder} aria-label={p.placeholder} spellcheck={false} />
                    <Show when={found.loading}>
                        <Spinner size={12} />
                    </Show>
                </label>
                <Show when={refused()}>
                    <p class="gh-picker-refused selectable" role="alert">{refused()}</p>
                </Show>
                <div class="rv-picker-list" ref={list} role="listbox" aria-label={p.label} aria-multiselectable={!p.single}>
                    <For each={rows()} fallback={<p class="rv-picker-none">{found()?.error ?? (found.loading && !found() ? "Loading…" : p.none)}</p>}>
                        {(t, i) => (
                            <button class={`menu-item ${p.sub?.(t) ? "menu-item-two" : ""} ${i() === sel() ? "sel" : ""}`} role="option" aria-selected={p.picked(t)} disabled={busy() !== undefined && busy() !== p.id(t)} onMouseMove={() => setSel(i())} onClick={() => void choose(t)}>
                                <span class="menu-check">
                                    <Show when={busy() === p.id(t)} fallback={<Show when={p.picked(t)}><Check size={14} /></Show>}>
                                        <Spinner size={12} />
                                    </Show>
                                </span>
                                {p.lead?.(t)}
                                <Show when={p.sub?.(t)} fallback={<span class="menu-item-name">{p.name(t)}</span>}>
                                    <span class="menu-item-text">
                                        <span class="menu-item-name">{p.name(t)}</span>
                                        <span class="menu-item-sub">{p.sub!(t)}</span>
                                    </span>
                                </Show>
                            </button>
                        )}
                    </For>
                </div>
            </div>
        </Popover>
    );
}
