// The small parts the GitHub screens share: a person's picture, what state something is in, labels, a ring of checks.
import { createContext, createEffect, createSignal, For, on, onCleanup, onMount, Show, useContext, type JSX } from "solid-js";
import { Bot, Check, ChevronDown, CircleCheck, CircleDot, CircleSlash, CircleX, Clock, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, MessageSquare, Search, User, Users } from "lucide-solid";
import type { GhActor, GhCheck, GhCheckCounts, GhIssueRow, GhLabel, GhPullState, GhReviewState } from "@shared/protocol";
import { logoFor } from "../../lib/avatars";
import { checksTotal, checkWords, githubWords, labelHue, refOf } from "../../lib/github";
import { github, openGithub } from "../../state/ui";
import { ago, promptTime } from "../../lib/format";
import { now } from "../../lib/clock";
import { composingKey } from "../../lib/composer-menu";
import { isMod, machine, mod } from "../../lib/platform";
import { Menu } from "../ui/Menu";
import { Segmented, Spinner } from "../ui/bits";
import { Markdown } from "../blocks/Markdown";
import { canSignIn, signIn, trustPlace, type Failure, type Place } from "../../state/github";
import { openExternal } from "../../lib/platform";

export function Avatar(p: { who: GhActor & { team?: boolean }; size?: number }) {
    const [src, setSrc] = createSignal<string>();
    createEffect(on(() => p.who.login, (login) => {
        setSrc(undefined);
        if (p.who.team) return;
        let gone = false;
        onCleanup(() => (gone = true));
        void logoFor(login).then((s) => gone || setSrc(s));
    }));
    const size = () => p.size ?? 20;
    const Icon = () => (p.who.team ? <Users size={size() * 0.6} /> : p.who.bot ? <Bot size={size() * 0.62} /> : <User size={size() * 0.6} />);
    return (
        <span class="gh-av" style={{ "--av": size() }} title={p.who.login} aria-hidden="true">
            <Show when={src()} fallback={<Icon />}>{(s) => <img src={s()} alt="" draggable={false} />}</Show>
        </span>
    );
}

/** The repository what's in view is from ("owner/name"). */
export const Repo = createContext<() => string>(() => "");
/** Something written on GitHub. What it names in the same repository opens here. */
export function Words(p: { text: string }) {
    const repo = useContext(Repo);
    let el: HTMLDivElement | undefined;
    onMount(() => el!.addEventListener("click", (e) => {
        const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
        const to = a && !isMod(e) ? refOf(a.getAttribute("href") ?? "", repo()) : undefined;
        if (!to) return;
        e.preventDefault();
        e.stopPropagation();
        const { from: _, ...here } = github();
        openGithub({ page: to.pull ? "pulls" : "issues", number: to.number, from: here, ...(to.pull ? {} : { either: true }) });
    }, true));
    return <div ref={el} class="gh-words"><Markdown text={githubWords(p.text, repo())} class="gh-md" /></div>;
}

/** "3h ago", with the time itself on hover. */
export function When(p: { at: number; bare?: boolean }) {
    const words = () => ago(p.at, now());
    return <time class="gh-when" title={promptTime(p.at, now())}>{p.bare || words() === "now" ? words() : /\d[mhd]$/.test(words()) ? `${words()} ago` : words()}</time>;
}

export const PULL_WORDS: Record<GhPullState, string> = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" };
export function PullIcon(p: { state: GhPullState; size?: number }) {
    const s = () => p.size ?? 16;
    return (
        <span class="gh-state-icon" data-state={p.state} title={PULL_WORDS[p.state]}>
            {p.state === "merged" ? <GitMerge size={s()} /> : p.state === "closed" ? <GitPullRequestClosed size={s()} /> : p.state === "draft" ? <GitPullRequestDraft size={s()} /> : <GitPullRequest size={s()} />}
        </span>
    );
}
export const ISSUE_WORDS: Record<GhIssueRow["state"], string> = { open: "Open", done: "Done", dropped: "Not planned" };
export function IssueIcon(p: { state: GhIssueRow["state"]; size?: number }) {
    const s = () => p.size ?? 16;
    return <span class="gh-state-icon" data-state={p.state} title={ISSUE_WORDS[p.state]}>{p.state === "done" ? <CircleCheck size={s()} /> : p.state === "dropped" ? <CircleSlash size={s()} /> : <CircleDot size={s()} />}</span>;
}

export function Label(p: { label: GhLabel }) {
    const c = () => labelHue(p.label.color);
    return <span class="gh-label" style={{ "--h": c().h, "--s": `${c().s}%` }}><i />{p.label.name}</span>;
}

/** How the checks went, as a ring: what passed, failed and is still going, each its share. All done and well: a tick. */
export function CheckRing(p: { counts?: GhCheckCounts; size?: number }) {
    const size = () => p.size ?? 16;
    const R = 6.4;
    const C = 2 * Math.PI * R;
    return (
        <Show when={p.counts}>
            {(c) => (
                <span class="gh-ring" title={checkWords(c())} role="img" aria-label={checkWords(c())}>
                    <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke-width="2.2">
                        <circle cx="8" cy="8" r={R} class="ring-track" />
                        <For each={["passed", "failed", "pending"] as const}>
                            {(k, i) => {
                                const before = () => (["passed", "failed", "pending"] as const).slice(0, i()).reduce((n, x) => n + c()[x], 0) / checksTotal(c());
                                const share = () => c()[k] / checksTotal(c());
                                // A gap between two shares, so they're told apart without their colours.
                                const gap = () => (share() < 1 ? 1.1 : 0);
                                return <Show when={k !== "pending" && c()[k]}><circle cx="8" cy="8" r={R} data-tone={k} stroke-dasharray={`${Math.max(0.6, share() * C - gap())} ${C}`} stroke-dashoffset={-before() * C} transform="rotate(-90 8 8)" /></Show>;
                            }}
                        </For>
                        <Show when={c().passed === checksTotal(c())}><path d="m5.4 8.2 1.8 1.8 3.5-3.8" data-tone="passed" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></Show>
                        <Show when={c().failed}><path d="m6.2 6.2 3.6 3.6M9.8 6.2 6.2 9.8" data-tone="failed" stroke-width="1.7" stroke-linecap="round" /></Show>
                    </svg>
                </span>
            )}
        </Show>
    );
}
export function CheckIcon(p: { status: GhCheck["status"]; size?: number }) {
    const s = () => p.size ?? 15;
    return <span class="gh-check-icon" data-status={p.status}>{p.status === "passed" ? <CircleCheck size={s()} /> : p.status === "failed" ? <CircleX size={s()} /> : p.status === "pending" ? <Clock size={s()} /> : <CircleSlash size={s()} />}</span>;
}
export const REVIEW_WORDS: Record<GhReviewState, string> = { approved: "Approved", changes: "Changes requested", commented: "Commented", dismissed: "Dismissed", pending: "Not submitted" };
export function ReviewIcon(p: { state?: GhReviewState; size?: number }) {
    const s = () => p.size ?? 15;
    return <span class="gh-check-icon" data-status={p.state === "approved" ? "passed" : p.state === "changes" ? "failed" : "none"} title={p.state ? REVIEW_WORDS[p.state] : "Waiting for a review"}>{p.state === "approved" ? <CircleCheck size={s()} /> : p.state === "changes" ? <CircleX size={s()} /> : p.state === "commented" ? <MessageSquare size={s()} /> : p.state === "dismissed" ? <CircleSlash size={s()} /> : <Clock size={s()} />}</span>;
}

/** What went wrong reading, with the way on. */
export function Trouble(p: { place: Place; error: Failure; retry: () => void; small?: boolean }) {
    const code = () => p.error.code;
    /** The server the project is on; none for this computer. */
    const where = () => (p.place.at.there ? p.place.at.there.on : machine);
    return (
        <div class="gh-trouble selectable" classList={{ small: p.small }} role="alert">
            <p class="gh-trouble-title">{p.error.text}</p>
            <div class="gh-trouble-do">
                <Show when={code() === "sign_in"}>
                    <Show when={canSignIn(p.place)} fallback={<span class="gh-dim">Run <code>gh auth login</code> in a terminal{where() ? ` on ${where()}` : ""}.</span>}>
                        <button class="btn btn-sm btn-primary" onClick={() => void signIn(p.place, p.retry)}>Sign in to GitHub</button>
                    </Show>
                </Show>
                <Show when={code() === "needs_trust"}><button class="btn btn-sm btn-primary" onClick={() => trustPlace(p.place, p.error.folder, p.retry)}>Trust folder…</button></Show>
                <Show when={code() === "gh_missing"}><button class="btn btn-sm btn-primary" onClick={() => void openExternal("https://cli.github.com")}>Get GitHub CLI</button></Show>
                <Show when={code() !== "needs_trust"}><button class="btn btn-sm" onClick={() => p.retry()}>Try again</button></Show>
            </div>
        </div>
    );
}

/** Rows of nothing yet, in the shape of what's coming. */
export const Waiting = (p: { rows?: number }) => <div class="gh-wait" aria-busy="true" aria-label="Loading">{Array.from({ length: p.rows ?? 6 }, (_, i) => <i style={{ "--w": `${[62, 48, 70, 40, 56, 66, 44, 52][i % 8]}%` }} />)}</div>;

/** A button with a menu under it; the menu's items close it. */
export function Drop(p: { label: string; class?: string; title?: string; trigger: JSX.Element; width?: number; align?: "start" | "end"; dialog?: boolean; disabled?: boolean; children: (close: () => void) => JSX.Element }) {
    const [open, setOpen] = createSignal(false);
    let el: HTMLButtonElement | undefined;
    return (
        <>
            <button ref={el} type="button" class={p.class ?? "btn btn-sm"} title={p.title} aria-label={p.label} aria-haspopup={p.dialog ? "dialog" : "menu"} aria-expanded={open()} disabled={p.disabled} onClick={() => setOpen(!open())}>{p.trigger}</button>
            <Menu label={p.label} kind={p.dialog ? "dialog" : "menu"} class={p.dialog ? "gh-pop" : "menu-wide"} open={open()} anchor={() => el} onClose={() => setOpen(false)} align={p.align ?? "end"} width={p.width ?? 240} maxHeight={520}>
                <Show when={open()}>{p.children(() => setOpen(false))}</Show>
            </Menu>
        </>
    );
}
export function Item(p: { icon?: JSX.Element; children: JSX.Element; note?: string; danger?: boolean; disabled?: boolean; onPick: () => void }) {
    return <button type="button" class="menu-item" role="menuitem" data-danger={p.danger ? "" : undefined} disabled={p.disabled} onClick={() => p.onPick()}>{p.icon}<span class="menu-item-name">{p.children}</span><Show when={p.note}><span class="menu-item-note">{p.note}</span></Show></button>;
}
export const Caret = () => <ChevronDown size={13} class="select-caret" />;

/** Pick several from a list, with a search: reviewers, labels, assignees. Each click is one change. */
export function Picker<T>(p: { items: readonly T[] | undefined; name: (t: T) => string; draw: (t: T) => JSX.Element; on: (t: T) => boolean; toggle: (t: T, on: boolean) => void; placeholder: string; none: string; /** Why there's nothing to pick from. */ failed?: string; retry?: () => void }) {
    const [q, setQ] = createSignal("");
    const shown = () => {
        const w = q().trim().toLowerCase();
        return (p.items ?? []).filter((t) => !w || p.name(t).toLowerCase().includes(w)).slice(0, 200);
    };
    let list: HTMLDivElement | undefined;
    const move = (e: KeyboardEvent) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const all = [...(list?.querySelectorAll<HTMLElement>("button") ?? [])];
        const i = all.indexOf(document.activeElement as HTMLElement);
        (all[i + (e.key === "ArrowDown" ? 1 : -1)] ?? (e.key === "ArrowUp" ? list?.parentElement?.querySelector("input") : undefined))?.focus();
    };
    return (
        <div class="gh-picker" onKeyDown={move}>
            <label class="gh-picker-find"><Search size={13} /><input autofocus ref={(el) => requestAnimationFrame(() => el.focus())} value={q()} placeholder={p.placeholder} aria-label={p.placeholder} spellcheck={false} onInput={(e) => setQ(e.currentTarget.value)} onKeyDown={(e) => {
                const first = shown()[0];
                if (e.key !== "Enter" || composingKey(e) || first === undefined) return;
                e.preventDefault();
                p.toggle(first, !p.on(first));
            }} /></label>
            <div class="gh-picker-list" ref={list} role="group" aria-label={p.placeholder}>
                <Show when={p.items} fallback={<div class="gh-picker-none"><Show when={p.failed} fallback={<Spinner size={12} />}>{p.failed}<button type="button" class="link-btn" onClick={() => p.retry?.()}>Try again</button></Show></div>}>
                    <For each={shown()} fallback={<div class="gh-picker-none">{q() ? "No match" : p.none}</div>}>
                        {(t) => (
                            <button type="button" class="menu-item" role="menuitemcheckbox" aria-checked={p.on(t)} onClick={() => p.toggle(t, !p.on(t))}>
                                <span class="gh-picker-item">{p.draw(t)}</span>
                                <Show when={p.on(t)}><Check size={14} class="gh-picker-on" /></Show>
                            </button>
                        )}
                    </For>
                </Show>
            </div>
        </div>
    );
}

/** Writing on GitHub: text, how it'll look, and what to do with it. Mod+Enter does the first. */
export function Writer(p: { value: string; onInput: (text: string) => void; placeholder: string; submit: string; busy?: boolean; onSubmit: () => void; onCancel?: () => void; extra?: JSX.Element; rows?: number; autofocus?: boolean; /** Whether it can be sent, when that isn't whether something's written. */ ready?: boolean; label?: string }) {
    const [mode, setMode] = createSignal<"write" | "preview">("write");
    let ta: HTMLTextAreaElement | undefined;
    const fit = () => {
        if (!ta) return;
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight + 2, 420)}px`;
    };
    createEffect(on(() => [p.value, mode()], () => requestAnimationFrame(fit)));
    const ready = () => !p.busy && (p.ready ?? Boolean(p.value.trim()));
    return (
        <form class="gh-writer" onSubmit={(e) => (e.preventDefault(), ready() && p.onSubmit())} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => {
            if (composingKey(e)) return;
            if (e.key === "Escape" && p.onCancel) (e.preventDefault(), e.stopPropagation(), p.onCancel());
            // Esc leaves the box, not the page: what's typed stays.
            else if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), (document.activeElement as HTMLElement | null)?.blur());
            else if (e.key === "Enter" && isMod(e)) (e.preventDefault(), ready() && p.onSubmit());
        }}>
            <Show when={mode() === "write"} fallback={<div class="gh-writer-preview"><Show when={p.value.trim()} fallback={<span class="gh-dim">Nothing to preview</span>}><Words text={p.value} /></Show></div>}>
                <textarea ref={(el) => { ta = el; if (p.autofocus) requestAnimationFrame(() => (el.focus({ preventScroll: true }), el.setSelectionRange(el.value.length, el.value.length))); }} rows={p.rows ?? 3} readOnly={p.busy} value={p.value} placeholder={p.placeholder} aria-label={p.label ?? p.placeholder} onInput={(e) => p.onInput(e.currentTarget.value)} />
            </Show>
            <div class="gh-writer-foot">
                <Show when={p.value.trim()}><Segmented size="sm" label="Write or preview" value={mode()} options={[{ value: "write", label: "Write" }, { value: "preview", label: "Preview" }]} onChange={setMode} /></Show>
                <span class="grow" />
                {p.extra}
                <Show when={p.onCancel}><button type="button" class="btn btn-sm btn-ghost" onClick={() => p.onCancel!()}>Cancel</button></Show>
                <button type="submit" class="btn btn-sm btn-primary" title={`${mod}+Enter`} disabled={!ready()}><Show when={p.busy}><Spinner size={11} /></Show>{p.submit}</button>
            </div>
        </form>
    );
}
