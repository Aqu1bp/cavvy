// The page's left column: a repository's pull requests or issues. The views (each a GitHub search), the search box,
// and the rows, 50 at a time. Read when it opens, when a view or a search is picked, when you come back to the
// window after half a minute, after something is done on the page, and on R; never on a timer.

import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js";
import { Check, CircleDashed, CircleX, GitPullRequest, MessageSquare, MoreHorizontal, Search, X } from "lucide-solid";
import type { GhIssueSummary, GhPrSummary, GhSavedView } from "@shared/protocol";
import { Menu } from "../ui/Menu";
import { Spinner } from "../ui/bits";
import { ago } from "../../lib/format";
import { countLine, failureLine, moveRow, repoQuery, REVIEW } from "../../lib/github-format";
import { toast } from "../../state/app";
import { deleteView, failureOf, gh, hiddenViews, listOf, listsStale, loadCount, loadList, newViewId, rateLow, repoRef, saveView, viewsFor, type Kind, type ListState } from "../../state/github";
import { Label } from "./bits";
import { IssueIcon } from "./Issue";
import { pageKeys } from "./keys";
import { go } from "./nav";
import { StateIcon } from "./PullRequest";

/** What each list is on, kept while the window is open: the view picked, and what's typed in the box. */
type Picked = Record<Kind, { view?: string; query: string } | undefined>;
const PICKED = "cavvy.github.lists";
function pickedBefore(): Picked {
    try {
        const was = JSON.parse(sessionStorage.getItem(PICKED) ?? "null") as Partial<Picked> | null;
        return { pr: was?.pr, issue: was?.issue };
    } catch {
        return { pr: undefined, issue: undefined };
    }
}
const [picked, setPickedNow] = createSignal<Picked>(pickedBefore());
/** Kept for the tab, over a reload, as the place is (nav.ts): Esc from a pull request comes back to the list it was on. */
const setPicked = (to: (s: Picked) => Picked) => {
    const next = setPickedNow(to);
    try {
        sessionStorage.setItem(PICKED, JSON.stringify(next));
    } catch { /* private mode: not kept over a reload */ }
};
/** How old a list may be when you come back to the window before it's read again. */
const STALE_MS = 30_000;

function PrRow(p: { pr: GhPrSummary; on: boolean; defaultBranch?: string }) {
    const pr = () => p.pr;
    const showBase = () => (p.defaultBranch ? pr().base !== p.defaultBranch : pr().base !== "main" && pr().base !== "master");
    return (
        <button class="gh-row" classList={{ on: p.on }} aria-current={p.on ? "true" : undefined} onClick={() => go({ kind: "pr", number: pr().number })}>
            <span class="gh-row-icon" data-state={pr().state}>
                <StateIcon state={pr().state} size={14} />
            </span>
            <span class="gh-row-main">
                <span class="gh-row-title">
                    <span class="truncate">{pr().title}</span>
                    <Show when={pr().checks !== "none"}>
                        <span class="gh-check-icon" data-group={pr().checks} title={pr().checks === "passing" ? "Checks pass" : pr().checks === "failing" ? "Checks fail" : "Checks pending"}>
                            <Show when={pr().checks === "passing"}>
                                <Check size={12} stroke-width={3} />
                            </Show>
                            <Show when={pr().checks === "failing"}>
                                <CircleX size={12} />
                            </Show>
                            <Show when={pr().checks === "pending"}>
                                <CircleDashed size={12} />
                            </Show>
                        </span>
                    </Show>
                </span>
                <span class="gh-row-sub">
                    <span class="gh-num">#{pr().number}</span>
                    <span>{pr().author}</span>
                    <Show when={showBase()}>
                        <span class="gh-row-branch mono truncate" title={`${pr().head} into ${pr().base}`}>
                            {pr().head} → {pr().base}
                        </span>
                    </Show>
                    <Show when={pr().state === "draft"}>
                        <span class="tag">Draft</span>
                    </Show>
                    <Show when={pr().review}>{(r) => <span class="tag" data-tone={r() === "approved" ? "green" : r() === "changes_requested" ? "red" : undefined}>{REVIEW[r()]}</span>}</Show>
                    <Show when={pr().stack}>
                        {(s) => (
                            <span class="tag" title="Its place in a stack of pull requests">
                                {s().position} of {s().size}
                            </span>
                        )}
                    </Show>
                    <For each={pr().labels.slice(0, 3)}>{(l) => <Label label={l} />}</For>
                    <span class="grow" />
                    <Show when={pr().comments}>
                        <span class="gh-row-count" aria-label={`${pr().comments} comments`}>
                            <MessageSquare size={11} aria-hidden="true" />
                            {pr().comments}
                        </span>
                    </Show>
                    <span class="gh-when" title={new Date(pr().updatedAt).toLocaleString()}>{ago(pr().updatedAt)}</span>
                </span>
            </span>
        </button>
    );
}

function IssueRow(p: { issue: GhIssueSummary; on: boolean }) {
    const i = () => p.issue;
    return (
        <button class="gh-row" classList={{ on: p.on }} aria-current={p.on ? "true" : undefined} onClick={() => go({ kind: "issue", number: i().number })}>
            <span class="gh-row-icon" data-state={i().state === "open" ? "open" : i().reason === "completed" || !i().reason ? "merged" : "closed-muted"}>
                <IssueIcon state={i().state} reason={i().reason} size={14} />
            </span>
            <span class="gh-row-main">
                <span class="gh-row-title">
                    <span class="truncate">{i().title}</span>
                </span>
                <span class="gh-row-sub">
                    <span class="gh-num">#{i().number}</span>
                    <span>{i().author}</span>
                    <For each={i().labels.slice(0, 3)}>{(l) => <Label label={l} />}</For>
                    <Show when={i().assignees.length}>
                        <span class="gh-row-assignees truncate" title={`Assigned to ${i().assignees.join(", ")}`}>
                            {i().assignees.join(", ")}
                        </span>
                    </Show>
                    <span class="grow" />
                    <Show when={i().linkedPrs}>
                        <span class="gh-row-count" aria-label={`${i().linkedPrs} linked pull requests`} title="Linked pull requests">
                            <GitPullRequest size={11} aria-hidden="true" />
                            {i().linkedPrs}
                        </span>
                    </Show>
                    <Show when={i().comments}>
                        <span class="gh-row-count" aria-label={`${i().comments} comments`}>
                            <MessageSquare size={11} aria-hidden="true" />
                            {i().comments}
                        </span>
                    </Show>
                    <span class="gh-when" title={new Date(i().updatedAt).toLocaleString()}>{ago(i().updatedAt)}</span>
                </span>
            </span>
        </button>
    );
}

export function Lists(p: { kind: Kind; open?: number }) {
    const views = () => viewsFor(p.kind);
    const at = () => picked()[p.kind];
    /** The view the list is on: the one picked, else the first. Unset while a search of your own is shown. */
    const view = (): GhSavedView | undefined => {
        const a = at();
        if (a && a.view === undefined) return undefined;
        return views().find((v) => v.id === a?.view) ?? (a ? undefined : views()[0]);
    };
    const query = () => at()?.query ?? view()?.query ?? "is:open";
    const [typed, setTyped] = createSignal(untrack(query));
    createEffect(on(query, (q) => setTyped(q), { defer: true }));
    const list = () => listOf(p.kind, query());
    /** The rows on screen: this search's once it's been read; until then, and if GitHub refuses it, the last one's. */
    const shown = createMemo<{ of: string; rows: ListState["items"] } | undefined>((was) => {
        const of = `${gh.repo} ${p.kind}`;
        const l = list();
        if (l?.fetchedAt !== undefined) return { of, rows: l.items };
        return was?.of === of ? was : undefined;
    });
    const rows = () => shown()?.rows ?? [];
    const noun = () => (p.kind === "pr" ? "pull requests" : "issues");
    let input: HTMLInputElement | undefined;
    let rowsEl: HTMLDivElement | undefined;
    let more: HTMLDivElement | undefined;

    const read = () => void loadList(p.kind, query(), { viewId: view()?.id });
    /** Why this list's last read failed, unless the page's banner is saying so (GitHub can't be reached: its Try again reads the list too). */
    const unsaid = () => {
        const f = list()?.failed;
        return f && gh.offline !== undefined && (f.code === "network" || f.code === "disconnected") ? undefined : f;
    };
    // Read as it opens, and for each view or search picked; again when something was done on the page.
    createEffect(on([() => gh.repo, () => p.kind, query, listsStale], () => gh.repo && read()));
    // "Needs my review" says how many as the page opens; the others once they're opened.
    createEffect(
        on(() => gh.repo, (repo) => {
            const v = repo && gh.views.find((x) => x.id === "pr:review" && !x.hidden);
            if (v && !(untrack(view)?.id === v.id && p.kind === "pr")) void loadCount(v);
        }),
    );
    onMount(() => {
        // Back at the window after half a minute or more: read again (unless GitHub's limit is nearly spent).
        const back = () => {
            const l = list();
            if (document.visibilityState === "visible" && l?.fetchedAt && Date.now() - l.fetchedAt >= STALE_MS && !rateLow()) read();
        };
        window.addEventListener("focus", back);
        document.addEventListener("visibilitychange", back);
        pageKeys.search = () => (input?.focus(), input?.select());
        const was = pageKeys.r;
        pageKeys.r = read;
        pageKeys.list = read;
        // The next 50 as the end of the list nears the view.
        const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && void loadList(p.kind, query(), { more: true }), { root: rowsEl, rootMargin: "200px" });
        if (more) io.observe(more);
        onCleanup(() => {
            window.removeEventListener("focus", back);
            document.removeEventListener("visibilitychange", back);
            delete pageKeys.search;
            if (pageKeys.r === read) pageKeys.r = was;
            if (pageKeys.list === read) delete pageKeys.list;
            io.disconnect();
        });
    });

    const pick = (v: GhSavedView) => setPicked((s) => ({ ...s, [p.kind]: { view: v.id, query: v.query } }));
    const search = () => {
        const q = repoQuery(typed());
        const same = views().find((v) => repoQuery(v.query) === q);
        batch(() => {
            setTyped(q);
            setPicked((s) => ({ ...s, [p.kind]: { view: editing() ?? same?.id, query: q } }));
        });
        const id = editing();
        if (id) {
            // Edit search: what's typed is the view's search from now on.
            const v = gh.views.find((x) => x.id === id);
            setEditing(undefined);
            if (v) void saveView({ ...v, query: q }).catch((e) => toast(failureOf(e).message, "error"));
        }
    };
    /** A search of your own on screen (no view has it): it can be saved as one. */
    const unsaved = () => !view() && Boolean(query().trim());

    // ---- Saving, renaming, editing, hiding and deleting views
    const [naming, setNaming] = createSignal<{ id?: string; name: string }>();
    const [editing, setEditing] = createSignal<string>();
    const [menuFor, setMenuFor] = createSignal<string>();
    const anchors = new Map<string, HTMLElement>();
    const saveNamed = () => {
        const n = naming();
        const name = n?.name.trim();
        if (!n || !name) return setNaming(undefined);
        const was = n.id ? gh.views.find((v) => v.id === n.id) : undefined;
        const next: GhSavedView = was ? { ...was, name } : { id: newViewId(), kind: p.kind, name, query: query() };
        setNaming(undefined);
        void saveView(next).then(() => !was && setPicked((s) => ({ ...s, [p.kind]: { view: next.id, query: next.query } })), (e) => toast(failureOf(e).message, "error"));
    };
    const act = (run: () => Promise<unknown>) => {
        setMenuFor(undefined);
        void run().catch((e) => toast(failureOf(e).message, "error"));
    };
    const remove = (v: GhSavedView) =>
        act(async () => {
            await deleteView(v.id);
            if (at()?.view === v.id) setPicked((s) => ({ ...s, [p.kind]: undefined }));
            toast(`Deleted “${v.name}”`, "info", { label: "Undo", run: () => saveView(v).then(() => undefined) });
        });

    const onListKey = (e: KeyboardEvent) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
        const all = [...(rowsEl?.querySelectorAll<HTMLElement>(".gh-row") ?? [])];
        const to = moveRow(all.indexOf(document.activeElement as HTMLElement), all.length, e.key);
        if (to < 0) return;
        e.preventDefault();
        all[to]!.focus();
        all[to]!.scrollIntoView({ block: "nearest" });
    };
    const done = () => Boolean(list() && !list()!.after);

    return (
        <section class="gh-list" aria-label={p.kind === "pr" ? "Pull requests" : "Issues"}>
            <div class="gh-views" role="tablist" aria-label="Views">
                <For each={views()}>
                    {(v) => (
                        <span class="gh-view" classList={{ on: view()?.id === v.id }}>
                            <Show
                                when={naming()?.id !== v.id}
                                fallback={
                                    <input
                                        class="input input-sm gh-view-name"
                                        ref={(el) => requestAnimationFrame(() => (el.focus(), el.select()))}
                                        value={naming()!.name}
                                        aria-label="View name"
                                        onInput={(e) => setNaming({ id: v.id, name: e.currentTarget.value })}
                                        onKeyDown={(e) => (e.key === "Enter" ? saveNamed() : e.key === "Escape" ? (e.stopPropagation(), setNaming(undefined)) : undefined)}
                                        onBlur={saveNamed}
                                    />
                                }
                            >
                                <button class="gh-view-btn" role="tab" aria-selected={view()?.id === v.id} title={v.query} onClick={() => pick(v)}>
                                    <span class="truncate">{v.name}</span>
                                    <Show when={gh.counts[v.id] !== undefined}>
                                        <span class="gh-view-count num">{gh.counts[v.id]!.toLocaleString()}</span>
                                    </Show>
                                </button>
                                <button ref={(el) => anchors.set(v.id, el)} class="gh-view-more" aria-label={`More for ${v.name}`} aria-haspopup="menu" aria-expanded={menuFor() === v.id} onClick={() => setMenuFor(menuFor() === v.id ? undefined : v.id)}>
                                    <MoreHorizontal size={12} />
                                </button>
                            </Show>
                            <Menu label={`More for ${v.name}`} class="menu" open={menuFor() === v.id} anchor={() => anchors.get(v.id)} onClose={() => setMenuFor(undefined)} align="start" offset={4} width={220}>
                                <Show
                                    when={!v.builtin}
                                    fallback={
                                        <button role="menuitem" class="menu-item" onClick={() => act(() => saveView({ ...v, hidden: true }).then(() => toast(`Hid “${v.name}”`, "info", { label: "Undo", run: () => saveView({ ...v, hidden: false }).then(() => undefined) })))}>
                                            <span class="menu-item-name">Hide</span>
                                        </button>
                                    }
                                >
                                    <button role="menuitem" class="menu-item" onClick={() => (setMenuFor(undefined), setNaming({ id: v.id, name: v.name }))}>
                                        <span class="menu-item-name">Rename</span>
                                    </button>
                                    <button
                                        role="menuitem"
                                        class="menu-item"
                                        onClick={() => {
                                            setMenuFor(undefined);
                                            pick(v);
                                            setEditing(v.id);
                                            requestAnimationFrame(() => (input?.focus(), input?.select()));
                                        }}
                                    >
                                        <span class="menu-item-name">Edit search</span>
                                    </button>
                                    <button role="menuitemcheckbox" aria-checked={Boolean(v.repo)} class="menu-item" onClick={() => act(() => saveView({ ...v, repo: v.repo ? undefined : gh.repo }))}>
                                        <span class="menu-check">
                                            <Show when={v.repo}>
                                                <Check size={14} />
                                            </Show>
                                        </span>
                                        <span class="menu-item-name">Only in this repository</span>
                                    </button>
                                    <div class="menu-sep" />
                                    <button role="menuitem" class="menu-item" data-danger onClick={() => remove(v)}>
                                        <span class="menu-item-name">Delete</span>
                                    </button>
                                </Show>
                                <Show when={hiddenViews(p.kind).length}>
                                    <div class="menu-sep" />
                                    <For each={hiddenViews(p.kind)}>
                                        {(h) => (
                                            <button role="menuitem" class="menu-item" onClick={() => act(() => saveView({ ...h, hidden: false }))}>
                                                <span class="menu-item-name">Show “{h.name}”</span>
                                            </button>
                                        )}
                                    </For>
                                </Show>
                            </Menu>
                        </span>
                    )}
                </For>
            </div>
            <form class="gh-search" onSubmit={(e) => (e.preventDefault(), search())}>
                <label class="rv-search">
                    <Show when={list()?.loading} fallback={<Search size={13} />}>
                        <Spinner size={12} />
                    </Show>
                    <input
                        ref={input}
                        value={typed()}
                        placeholder={`Search ${noun()}`}
                        aria-label={`Search ${noun()}`}
                        spellcheck={false}
                        autocapitalize="off"
                        onInput={(e) => setTyped(e.currentTarget.value)}
                        onKeyDown={(e) => {
                            if (e.key === "ArrowDown") (e.preventDefault(), rowsEl?.querySelector<HTMLElement>(".gh-row")?.focus());
                            else if (e.key === "Escape" && (typed() !== query() || editing())) (e.preventDefault(), e.stopPropagation(), setTyped(query()), setEditing(undefined));
                        }}
                    />
                    <Show when={typed() && typed() !== (view()?.query ?? "")}>
                        <button type="button" class="gh-search-x" aria-label="Clear the search" onClick={() => (setTyped(""), input?.focus())}>
                            <X size={12} />
                        </button>
                    </Show>
                </label>
                <Show when={editing()}>
                    <button type="submit" class="btn btn-sm btn-primary">
                        Save
                    </button>
                </Show>
                <Show when={unsaved() && !editing() && !naming()}>
                    <button type="button" class="btn btn-sm" onClick={() => setNaming({ name: "" })}>
                        Save view
                    </button>
                </Show>
            </form>
            <Show when={naming() && !naming()!.id}>
                <form class="gh-search gh-save-view" onSubmit={(e) => (e.preventDefault(), saveNamed())}>
                    <input class="input input-sm" ref={(el) => requestAnimationFrame(() => el.focus())} value={naming()!.name} placeholder="Name this view" aria-label="Name this view" onInput={(e) => setNaming({ name: e.currentTarget.value })} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setNaming(undefined))} />
                    <button type="submit" class="btn btn-sm btn-primary" disabled={!naming()!.name.trim()}>
                        Save
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => setNaming(undefined)}>
                        Cancel
                    </button>
                </form>
            </Show>
            <Show when={list()?.error}>
                <p class="gh-search-error selectable" role="alert">
                    {list()!.error!.message}
                    {/* A search GitHub can't read is written again; anything else is tried again. */}
                    <Show when={list()!.error!.code !== "invalid"}>
                        {" "}
                        <button class="link-btn" onClick={read}>
                            Try again
                        </button>
                    </Show>
                </p>
            </Show>
            {/* Not read: the rows, if any, are the last ones read. */}
            <Show when={!list()?.loading && unsaid()}>
                {(f) => (
                    <p class="gh-search-error selectable" role="alert">
                        {failureLine(f())}{" "}
                        <button class="link-btn" onClick={read}>
                            Try again
                        </button>
                    </p>
                )}
            </Show>
            <div ref={rowsEl} class="gh-rows gh-scroll" onKeyDown={onListKey} aria-busy={list()?.loading}>
                <Show when={p.kind === "pr"} fallback={<For each={rows() as GhIssueSummary[]}>{(i) => <IssueRow issue={i} on={p.open === i.number} />}</For>}>
                    <For each={rows() as GhPrSummary[]}>{(pr) => <PrRow pr={pr} on={p.open === pr.number} defaultBranch={repoRef()?.defaultBranch} />}</For>
                </Show>
                {/* "None" is said only of a list that was read: not of one whose last read failed. */}
                <Show when={list()?.fetchedAt !== undefined && !list()!.loading && !rows().length && !list()!.error && !list()!.failed}>
                    <div class="blank selectable">
                        <p class="blank-title">{p.kind === "pr" ? "No pull requests" : "No issues"}</p>
                        <Show when={query()}>
                            <code class="gh-blank-query">{query()}</code>
                        </Show>
                    </div>
                </Show>
                <Show when={!rows().length && (!list() || list()!.loading)}>
                    <div class="gh-rows-wait" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                    </div>
                </Show>
                <div ref={more} class="gh-rows-more">
                    <Show when={list()?.paging}>
                        <Spinner size={12} />
                    </Show>
                    <Show when={rows().length && list()?.total !== undefined && (done() ? list()!.total! > rows().length : false)}>
                        <span class="num">{countLine(rows().length, list()!.total, done())}</span>
                    </Show>
                </div>
            </div>
        </section>
    );
}
