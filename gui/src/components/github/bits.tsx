// The small parts every screen of the GitHub page uses: Markdown from GitHub, states and labels, reactions, and the
// box a comment is written in.

import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { SmilePlus } from "lucide-solid";
import type { GhLabel, GhReaction, GhReactionContent } from "@shared/protocol";
import { Markdown } from "../blocks/Markdown";
import { Menu } from "../ui/Menu";
import { Spinner } from "../ui/bits";
import { ago } from "../../lib/format";
import { isMod, mod } from "../../lib/platform";
import { composingKey } from "../../lib/composer-menu";
import { linkNumbers, numberLink, showSuggestions } from "../../lib/github-format";
import { draftText, failureOf, gh } from "../../state/github";
import { openNumber } from "./nav";

/** Markdown someone wrote on GitHub. `#123` opens here; other links open in the browser; images are links. */
export function Body(p: { text: string; class?: string; /** The lines a suggestion in it would replace (a review thread's). */ replaced?: readonly string[]; empty?: string }) {
    let el: HTMLDivElement | undefined;
    onMount(() => {
        // Before the Markdown's own handler, which would open the link in the browser.
        const onClick = (e: MouseEvent) => {
            const a = (e.target as HTMLElement).closest("a");
            const n = a && gh.repo ? numberLink(a.textContent ?? "", a.getAttribute("href") ?? "", gh.repo) : undefined;
            if (n === undefined) return;
            e.preventDefault();
            e.stopPropagation();
            openNumber(n);
        };
        el?.addEventListener("click", onClick, true);
        onCleanup(() => el?.removeEventListener("click", onClick, true));
    });
    const text = () => linkNumbers(showSuggestions(p.text, p.replaced), gh.repo ?? "");
    return (
        <div ref={el} class={`gh-body selectable ${p.class ?? ""}`}>
            <Show when={p.text.trim()} fallback={<p class="gh-body-none">{p.empty ?? "No description."}</p>}>
                <Markdown text={text()} />
            </Show>
        </div>
    );
}

/** "2h", with the full date on hover. Not ticking: it's as old as the read it came with. */
export function When(p: { at: number; class?: string }) {
    return (
        <time class={`gh-when ${p.class ?? ""}`} dateTime={new Date(p.at).toISOString()} title={new Date(p.at).toLocaleString()}>
            {ago(p.at)}
        </time>
    );
}

/** Black or white, whichever reads on a label's colour. */
function inkOn(hex: string): string {
    const n = parseInt(hex, 16);
    if (Number.isNaN(n) || hex.length !== 6) return "var(--text)";
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? "#1f2328" : "#ffffff";
}

/** A label in its own colour, as GitHub draws it. */
export function Label(p: { label: GhLabel; onRemove?: () => void }) {
    const ok = () => /^[0-9a-f]{6}$/i.test(p.label.color);
    return (
        <span class="gh-label" title={p.label.description} style={ok() ? { background: `#${p.label.color}`, color: inkOn(p.label.color) } : undefined}>
            <span class="truncate">{p.label.name}</span>
            <Show when={p.onRemove}>
                <button class="gh-label-x" aria-label={`Remove the label ${p.label.name}`} onClick={() => p.onRemove!()}>
                    ×
                </button>
            </Show>
        </span>
    );
}

const EMOJI: Record<GhReactionContent, string> = { thumbs_up: "👍", thumbs_down: "👎", laugh: "😄", hooray: "🎉", confused: "😕", heart: "❤️", rocket: "🚀", eyes: "👀" };
const EMOJI_NAME: Record<GhReactionContent, string> = { thumbs_up: "Thumbs up", thumbs_down: "Thumbs down", laugh: "Laugh", hooray: "Hooray", confused: "Confused", heart: "Heart", rocket: "Rocket", eyes: "Eyes" };

/** The button that adds a reaction, or takes back yours: in a comment's header. */
export function React(p: { reactions: readonly GhReaction[]; onReact: (content: GhReactionContent, on: boolean) => void }) {
    const [open, setOpen] = createSignal(false);
    let anchor: HTMLButtonElement | undefined;
    const mine = (c: GhReactionContent) => Boolean(p.reactions.find((r) => r.content === c)?.viewer);
    return (
        <>
            <button ref={anchor} class="icon-btn icon-btn-sm gh-react-add" aria-label="React" title="React" aria-haspopup="menu" aria-expanded={open()} onClick={() => setOpen(!open())}>
                <SmilePlus size={14} />
            </button>
            <Menu label="React" class="menu gh-react-menu" open={open()} anchor={() => anchor} onClose={() => setOpen(false)} align="end" offset={4} width={228}>
                <div class="gh-react-row">
                    <For each={Object.keys(EMOJI) as GhReactionContent[]}>
                        {(c) => (
                            <button class="gh-react-pick" classList={{ on: mine(c) }} role="menuitemcheckbox" aria-checked={mine(c)} aria-label={EMOJI_NAME[c]} title={EMOJI_NAME[c]} onClick={() => (setOpen(false), p.onReact(c, !mine(c)))}>
                                {EMOJI[c]}
                            </button>
                        )}
                    </For>
                </div>
            </Menu>
        </>
    );
}

/** A comment's or a description's reactions: each takes yours, or takes it back. */
export function Reactions(p: { reactions: readonly GhReaction[]; onReact?: (content: GhReactionContent, on: boolean) => void }) {
    return (
        <div class="gh-reactions">
            <For each={p.reactions.filter((r) => r.count > 0)}>
                {(r) => (
                    <button class="gh-reaction" classList={{ on: r.viewer }} disabled={!p.onReact} aria-pressed={r.viewer} aria-label={`${EMOJI_NAME[r.content]}: ${r.count}`} title={r.viewer ? "Take it back" : EMOJI_NAME[r.content]} onClick={() => p.onReact?.(r.content, !r.viewer)}>
                        <span aria-hidden="true">{EMOJI[r.content]}</span>
                        <span class="num">{r.count}</span>
                    </button>
                )}
            </For>
        </div>
    );
}

export interface WriterButton {
    label: string;
    primary?: boolean;
    title?: string;
    /** Runs without anything written (Submit review…, Close). */
    always?: boolean;
    /** Doesn't send what's written: it stays in the box (a dialog opens). */
    keeps?: boolean;
    run: (text: string) => void | Promise<unknown>;
}

/**
 * Where a comment is written. What's typed is kept by `id` while the page is open (another tab and back), and
 * stays in the box with GitHub's reason when sending fails. ⌘Enter does the primary button.
 */
/** For a field that opens to be typed in (`ref={focusSoon}`): the attribute only works as a page loads. */
export const focusSoon = (el: HTMLElement) => void requestAnimationFrame(() => el.isConnected && el.focus({ preventScroll: true }));

export function Writer(p: { id: string; label: string; placeholder?: string; initial?: string; autofocus?: boolean; rows?: number; buttons: WriterButton[]; onCancel?: () => void; note?: JSX.Element; class?: string }) {
    const [text, setText] = createSignal(draftText.get(p.id) || p.initial || "");
    const [busy, setBusy] = createSignal<string>();
    const [error, setError] = createSignal<string>();
    let ta: HTMLTextAreaElement | undefined;
    const fit = () => {
        if (!ta) return;
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight + 2, 320)}px`;
    };
    onMount(() => {
        if (p.autofocus) {
            ta?.focus({ preventScroll: true });
            ta?.setSelectionRange(ta.value.length, ta.value.length);
            requestAnimationFrame(() => ta?.scrollIntoView({ block: "nearest" }));
        }
        requestAnimationFrame(fit);
    });
    const change = (v: string) => {
        setText(v);
        draftText.set(p.id, v);
        if (error()) setError(undefined);
        fit();
    };
    const run = async (b: WriterButton) => {
        const t = text().trim();
        if (busy() || (!t && !b.always)) return;
        if (b.keeps) return void b.run(t);
        setBusy(b.label);
        setError(undefined);
        try {
            await b.run(t);
            change("");
        } catch (e) {
            setError(failureOf(e).message);
        } finally {
            setBusy(undefined);
        }
    };
    const primary = () => p.buttons.find((b) => b.primary) ?? p.buttons[0];
    return (
        <form
            class={`gh-writer dc-box ${p.class ?? ""}`}
            onSubmit={(e) => {
                e.preventDefault();
                const b = primary();
                if (b) void run(b);
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
                if (e.key !== "Escape" || composingKey(e) || !p.onCancel) return;
                e.preventDefault();
                e.stopPropagation();
                p.onCancel();
            }}
        >
            <textarea
                ref={ta}
                class="gh-writer-text"
                rows={p.rows ?? 2}
                value={text()}
                placeholder={p.placeholder ?? "Leave a comment"}
                aria-label={p.label}
                disabled={Boolean(busy())}
                onInput={(e) => change(e.currentTarget.value)}
                onKeyDown={(e) => {
                    if (composingKey(e) || e.key !== "Enter" || !isMod(e)) return;
                    e.preventDefault();
                    const b = primary();
                    if (b) void run(b);
                }}
            />
            <Show when={error()}>
                <p class="gh-writer-error selectable" role="alert">{error()}</p>
            </Show>
            <div class="gh-writer-foot">
                <Show when={p.note}>
                    <span class="gh-writer-note">{p.note}</span>
                </Show>
                <span class="grow" />
                <Show when={busy()}>
                    <Spinner size={12} />
                </Show>
                <Show when={p.onCancel}>
                    <button type="button" class="btn btn-sm btn-ghost" title="Esc" disabled={Boolean(busy())} onClick={() => p.onCancel!()}>
                        Cancel
                    </button>
                </Show>
                <For each={p.buttons}>
                    {(b) => (
                        <button type={b === primary() ? "submit" : "button"} class={b.primary ? "btn btn-sm btn-primary" : "btn btn-sm"} title={b.title ?? (b === primary() ? `${mod}+Enter` : undefined)} disabled={Boolean(busy()) || (!b.always && !text().trim())} onClick={b === primary() ? undefined : () => void run(b)}>
                            {busy() === b.label ? `${b.label}…` : b.label}
                        </button>
                    )}
                </For>
            </div>
        </form>
    );
}

/** A line that says why something failed, where it failed. */
export function Refused(p: { message?: string; children?: JSX.Element }) {
    return (
        <Show when={p.message}>
            <p class="gh-refused selectable" role="alert">
                {p.message} {p.children}
            </p>
        </Show>
    );
}
