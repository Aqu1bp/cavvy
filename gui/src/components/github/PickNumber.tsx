// Picking a pull request or an issue from a list (Open pull request…, Close as duplicate…): the repository's open
// ones, newest updated first, narrowed as you type a title or a number. A number or a link typed is offered by itself
// too, so a closed one can still be picked. The list is the page's own "is:open" one (state/github.ts), read once as
// the picker opens; GitHub is searched, after typing rests, only when there are more open ones than were read.

import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { Hash, Search } from "lucide-solid";
import type { GhIssueSummary, GhPrSummary } from "@shared/protocol";
import { Spinner } from "../ui/bits";
import { ago } from "../../lib/format";
import { failureLine, issueState, issueTone, moveRow, pickList, pickMatches, pickQuery, PR_STATE, PR_TONE } from "../../lib/github-format";
import { failureOf, findRows, gh, listOf, loadList, PICK_STEP, type Failure, type Kind } from "../../state/github";
import { pageKeys } from "./keys";

export type PickItem = GhPrSummary | GhIssueSummary;

/** The list every picker starts from: the open ones. */
const OPEN = "is:open";
/** How long typing rests before GitHub is searched. */
const REST_MS = 250;

export interface PickNumberProps {
    kind: Kind;
    /** What the box is for, for a screen reader: "Open pull request". */
    label: string;
    text: () => string;
    setText: (text: string) => void;
    /**
     * Enter pressed with nothing to pick yet (the list still on its way) is kept, and picks the first once there is
     * something. Without these, Enter only picks a row that's on screen.
     */
    waiting?: () => boolean;
    setWaiting?: (on: boolean) => void;
    /** Never offered: the issue being closed. */
    not?: number;
    /** What the row of a number that isn't in the list says: "Open #123". */
    byNumber: (n: number) => string;
    icon: (item: PickItem) => JSX.Element;
    /** `item` when it was picked from the list: one of `kind` for sure. */
    onPick: (n: number, item?: PickItem) => void;
    /** What was picked is being done: nothing else can be. */
    busy?: boolean;
    /** Esc in the box, when the picker isn't in a dialog (which closes by itself). */
    onEscape?: () => void;
    /** On the page, under its banners: "Couldn't reach GitHub" is the banner's to say, and its Try again reads this list too. */
    onPage?: boolean;
}

/** A row's state, in words and in the colours the lists use. */
function stateOf(kind: Kind, item: PickItem): { text: string; tone?: string; icon: string } {
    if (kind === "pr") {
        const s = (item as GhPrSummary).state;
        return { text: PR_STATE[s], tone: PR_TONE[s] === "muted" ? undefined : PR_TONE[s], icon: s };
    }
    const i = item as GhIssueSummary;
    const tone = issueTone(i.state, i.reason);
    return { text: issueState(i.state, i.reason), tone: tone === "muted" ? undefined : tone, icon: i.state === "open" ? "open" : i.reason === "completed" || !i.reason ? "merged" : "closed-muted" };
}

export function PickNumber(p: PickNumberProps) {
    const id = createUniqueId();
    const nouns = () => (p.kind === "pr" ? "pull requests" : "issues");
    let input: HTMLInputElement | undefined;
    let rowsEl: HTMLDivElement | undefined;
    let moreEl: HTMLDivElement | undefined;

    // ---- What's read: the open ones (the page's list), and GitHub's search for what's typed
    const base = () => (gh.repo ? listOf(p.kind, OPEN) : undefined);
    const read = () => void loadList(p.kind, OPEN);
    // One read as it opens. What was read before shows meanwhile.
    createEffect(on(() => gh.repo, (repo) => repo && read()));
    /** The first read is in: there are rows to narrow, or it's known there are none. */
    const baseRead = () => base()?.fetchedAt !== undefined;
    const baseFailure = (): Failure | undefined => (base()?.loading ? undefined : base()?.failed ?? base()?.error);

    /** The search GitHub is asked: only once the open ones are read, and only when there are more of them than that. */
    const query = createMemo(() => (baseRead() && base()!.after ? pickQuery(p.text()) : undefined));
    const [found, setFound] = createSignal<{ of: string; items: PickItem[]; after?: string }>();
    /**
     * Everything GitHub has found while the picker is open. GitHub matches whole words, the rows read are narrowed by
     * any part of one: what was found for "environment" stays for "envir", as a row read would.
     */
    const [known, setKnown] = createSignal<ReadonlyMap<number, PickItem>>(new Map());
    const [seeking, setSeeking] = createSignal<"first" | "more">();
    const [refused, setRefused] = createSignal<{ of: string; failure: Failure }>();
    let asked = 0;
    const seek = async (q: string, after?: string) => {
        const mine = ++asked;
        setSeeking(after ? "more" : "first");
        setRefused(undefined);
        try {
            const page = await findRows(p.kind, q, after);
            if (mine !== asked || !page) return;
            const was = after ? found() : undefined;
            const items = was?.of === q ? [...was.items, ...page.items.filter((x) => !was.items.some((y) => y.number === x.number))] : page.items;
            setFound({ of: q, items, ...(page.after ? { after: page.after } : {}) });
            setKnown((m) => new Map([...m, ...page.items.map((x) => [x.number, x] as const)]));
        } catch (e) {
            if (mine === asked) setRefused({ of: q, failure: failureOf(e) });
        } finally {
            if (mine === asked) setSeeking(undefined);
        }
    };
    createEffect(
        on(query, (q) => {
            // An answer on its way is for what was typed before.
            asked++;
            setSeeking(undefined);
            setRefused(undefined);
            if (q === undefined) return;
            const t = setTimeout(() => void seek(q), REST_MS);
            onCleanup(() => clearTimeout(t));
        }),
    );
    onCleanup(() => asked++);
    /** Why GitHub's search for what's typed now wasn't answered, when it wasn't. */
    const refusedNow = () => {
        const r = refused();
        return r && r.of === query() ? r.failure : undefined;
    };
    /** GitHub has answered for what's typed now (or refused): what's on screen is all there is. */
    const sought = () => query() === undefined || found()?.of === query() || Boolean(refusedNow());
    /** Nothing more is on its way for what's typed. */
    const settled = () => Boolean(gh.repo) && !base()?.loading && (baseRead() || Boolean(baseFailure())) && sought();

    // ---- What's offered
    const list = createMemo(() => {
        const repo = gh.repo;
        if (!repo) return { rows: [] as PickItem[] };
        const f = found();
        const q = query();
        // GitHub's answer for what's typed now, and what it found before that still matches, newest updated first.
        const answer = f && f.of === q ? f.items : [];
        const more = p.text().trim() ? [...answer, ...pickMatches([...known().values()], p.text()).filter((x) => !answer.some((y) => y.number === x.number))].sort((a, b) => b.updatedAt - a.updatedAt) : undefined;
        return pickList<PickItem>({ text: p.text(), repo, read: base()?.items ?? [], found: more, not: p.not });
    });
    /** How many rows are drawn: 20, and 20 more each time the end nears. */
    const [shown, setShown] = createSignal(PICK_STEP);
    createEffect(on(() => p.text(), () => setShown(PICK_STEP), { defer: true }));
    const rows = createMemo(() => list().rows.slice(0, shown()));
    /** The numbers that can be picked, in order: the one typed, then the rows. */
    const numbers = createMemo(() => [...(list().direct !== undefined ? [list().direct!] : []), ...rows().map((r) => r.number)]);

    /** The next page there is to read for what's on screen: of GitHub's search, or (with nothing typed) of the open ones. */
    const next = (): "found" | "read" | undefined => {
        const q = query();
        if (q !== undefined) return found()?.of === q && found()!.after ? "found" : undefined;
        return !p.text().trim() && base()?.after ? "read" : undefined;
    };
    const more = () => {
        const have = list().rows.length;
        if (shown() < have) return void setShown((n) => n + PICK_STEP);
        // At the end of what's read. A read that failed isn't tried again by itself: Try again does that.
        const from = next();
        if (!from || baseFailure() || refusedNow() || seeking() || base()?.loading || base()?.paging) return;
        // The page's rows show as they come.
        setShown(have + PICK_STEP);
        if (from === "found") void seek(query()!, found()!.after);
        else void loadList(p.kind, OPEN, { more: true });
    };

    // ---- The row the keys are on
    const [sel, setSel] = createSignal<number>();
    createEffect(on(() => p.text(), () => (setSel(undefined), rowsEl?.scrollTo(0, 0)), { defer: true }));
    /** Whether a row is in sight, all of it: the list may have been scrolled away from the one the keys are on. */
    const inSight = (n: number) => {
        const row = document.getElementById(optionId(n))?.getBoundingClientRect();
        const box = rowsEl?.getBoundingClientRect();
        return !row || !box || (row.top >= box.top - 1 && row.bottom <= box.bottom + 1);
    };
    const at = () => Math.max(0, numbers().indexOf(sel() ?? NaN));
    const current = () => numbers()[at()];
    const optionId = (n: number) => `${id}-${n}`;

    const choose = (n: number) => {
        if (p.busy) return;
        p.setWaiting?.(false);
        p.onPick(n, n === list().direct ? undefined : list().rows.find((r) => r.number === n));
    };
    // Enter that came early: the first there is to pick, once there is; forgotten when it's known there's nothing.
    createEffect(() => {
        if (!p.waiting?.() || p.busy) return;
        const first = numbers()[0];
        if (first !== undefined) choose(first);
        else if (settled()) p.setWaiting!(false);
    });

    const onKey = (e: KeyboardEvent) => {
        if (e.isComposing) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const to = moveRow(at(), numbers().length, e.key);
            if (to < 0) return;
            setSel(numbers()[to]);
            requestAnimationFrame(() => rowsEl?.querySelector(".gh-pick-row.sel")?.scrollIntoView({ block: "nearest" }));
        } else if (e.key === "Enter") {
            e.preventDefault();
            const n = current();
            // Enter picks a row that's in sight: one scrolled away from is shown first.
            if (n === undefined) {
                if (p.setWaiting && p.text().trim() && !settled()) p.setWaiting(true);
            } else if (inSight(n)) choose(n);
            else document.getElementById(optionId(n))?.scrollIntoView({ block: "nearest" });
        } else if (e.key === "Escape" && p.onEscape) {
            e.preventDefault();
            e.stopPropagation();
            p.onEscape();
        }
    };

    onMount(() => {
        // The keys are the box's from the moment it's drawn: at once (drawn again as the page's lists come in, it
        // takes over from the one before it with no key between them), and again a frame later, after whatever
        // opened it (the palette, a menu) has given the focus back to where it was.
        const take = () => {
            if (!input?.isConnected || document.activeElement === input) return;
            input.focus({ preventScroll: true });
            input.setSelectionRange(input.value.length, input.value.length);
        };
        take();
        requestAnimationFrame(take);
        // The next rows as the end of the list nears the view.
        const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && more(), { root: rowsEl, rootMargin: "120px" });
        // Looked at again whenever the rows change: more may be wanted still, with the end already in view.
        createEffect(() => {
            numbers();
            next();
            if (!moreEl) return;
            io.unobserve(moreEl);
            io.observe(moreEl);
        });
        onCleanup(() => io.disconnect());
    });

    const note = (): string | undefined => {
        const l = list();
        if (l.note === "elsewhere") return `That isn't in ${gh.repo}.`;
        if (l.note === "link") return "That link isn't a pull request or an issue.";
        if (l.note === "itself") return "That's this issue.";
        if (numbers().length || !settled() || baseFailure() || refusedNow()) return undefined;
        if (p.text().trim()) return `No open ${nouns()} match`;
        return p.not !== undefined ? `No other open ${nouns()}` : `No open ${nouns()}`;
    };
    /** Why GitHub's answer isn't there, when it isn't: the list's, else the search's. */
    const failure = () => {
        const f = baseFailure() ?? refusedNow();
        return f && p.onPage && gh.offline !== undefined && (f.code === "network" || f.code === "disconnected") ? undefined : f;
    };
    const again = () => {
        const q = query();
        if (baseFailure()) read();
        else if (q !== undefined && refusedNow()) void seek(q);
    };
    onMount(() => {
        if (!p.onPage) return;
        // The page's Read again, and its banner's Try again, read this list too.
        const all = () => {
            const q = query();
            read();
            if (q !== undefined && refusedNow()) void seek(q);
        };
        pageKeys.pick = all;
        onCleanup(() => {
            if (pageKeys.pick === all) delete pageKeys.pick;
        });
    });
    const busy = () => Boolean(base()?.loading || seeking() === "first" || p.waiting?.() || p.busy || (gh.repo === undefined && gh.ctxLoading));

    return (
        <div class="gh-pick">
            <label class="rv-search gh-pick-box">
                <Show when={busy()} fallback={<Search size={13} />}>
                    <Spinner size={12} />
                </Show>
                <input
                    ref={input}
                    value={p.text()}
                    placeholder="Title, number or link"
                    aria-label={p.label}
                    role="combobox"
                    aria-expanded="true"
                    aria-autocomplete="list"
                    aria-controls={`${id}-rows`}
                    aria-activedescendant={current() !== undefined ? optionId(current()!) : undefined}
                    aria-busy={busy()}
                    readOnly={p.busy}
                    spellcheck={false}
                    autocapitalize="off"
                    autocomplete="off"
                    onInput={(e) => p.setText(e.currentTarget.value)}
                    onKeyDown={onKey}
                />
            </label>
            <div ref={rowsEl} id={`${id}-rows`} class="gh-pick-rows gh-scroll" role="listbox" aria-label={p.kind === "pr" ? "Open pull requests" : "Open issues"}>
                <Show when={list().direct} keyed>
                    {(n) => (
                        <button type="button" id={optionId(n)} class="gh-row gh-pick-row" classList={{ sel: current() === n }} role="option" aria-selected={current() === n} tabIndex={-1} disabled={p.busy} onMouseMove={() => setSel(n)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(n)}>
                            <span class="gh-row-icon">
                                <Hash size={14} />
                            </span>
                            <span class="gh-row-main">
                                <span class="gh-row-title">
                                    <span class="truncate">{p.byNumber(n)}</span>
                                </span>
                            </span>
                        </button>
                    )}
                </Show>
                <For each={rows()}>
                    {(item) => {
                        const s = () => stateOf(p.kind, item);
                        const on = () => current() === item.number;
                        return (
                            <button type="button" id={optionId(item.number)} class="gh-row gh-pick-row" classList={{ sel: on() }} role="option" aria-selected={on()} tabIndex={-1} disabled={p.busy} onMouseMove={() => setSel(item.number)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(item.number)}>
                                <span class="gh-row-icon" data-state={s().icon}>
                                    {p.icon(item)}
                                </span>
                                <span class="gh-row-main">
                                    <span class="gh-row-title">
                                        <span class="truncate">{item.title}</span>
                                    </span>
                                    <span class="gh-row-sub">
                                        <span class="gh-num">#{item.number}</span>
                                        <span class="truncate">{item.author}</span>
                                        <span class="tag" data-tone={s().tone}>
                                            {s().text}
                                        </span>
                                        <span class="grow" />
                                        <span class="gh-when" title={new Date(item.updatedAt).toLocaleString()}>
                                            {ago(item.updatedAt)}
                                        </span>
                                    </span>
                                </span>
                            </button>
                        );
                    }}
                </For>
                <Show when={note()}>
                    <p class="gh-pick-note selectable" role="status">
                        {note()}
                    </p>
                </Show>
                {/* Not read: the rows, if any, are the last ones read. */}
                <Show when={failure()}>
                    {(f) => (
                        <p class="gh-pick-note gh-pick-failed selectable" role="alert">
                            {failureLine(f())}{" "}
                            <button type="button" class="link-btn" onClick={again}>
                                Try again
                            </button>
                        </p>
                    )}
                </Show>
                <Show when={!numbers().length && !list().note && !failure() && !settled()}>
                    <div class="gh-rows-wait" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                    </div>
                </Show>
                <div ref={moreEl} class="gh-rows-more">
                    <Show when={seeking() === "more" || base()?.paging}>
                        <Spinner size={12} />
                    </Show>
                </div>
            </div>
        </div>
    );
}
