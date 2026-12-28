// The lists: what's open, first what waits on you, with stacks drawn as one; the views to look through them by; and a
// search in GitHub's own words.
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { Bookmark, CircleDot, GitPullRequest, Layers, MessageSquare, RefreshCw, Search, TriangleAlert, X } from "lucide-solid";
import type { GhIssueRow, GhPullRow, GhView } from "@shared/protocol";
import { ISSUE_WORDS, PULL_WORDS, checkWords, ISSUE_VIEWS, OPEN, PULL_VIEWS, pullGroups, type PullItem } from "../../lib/github";
import { plural } from "../../lib/format";
import { composingKey } from "../../lib/composer-menu";
import { toast } from "../../state/app";
import { openGithub } from "../../state/ui";
import { ahead, failureOf, listEntry, moreOf, saveView, viewsEntry, type Place } from "../../state/github";
import { Counts } from "../blocks/DiffView";
import { Spinner } from "../ui/bits";
import { Avatar, CheckRing, Drop, IssueIcon, Label, PullIcon, Trouble, Waiting, When } from "./bits";

/** The query each list was left on, so coming back from an item finds it as it was. */
const left: Record<string, string> = {};
export const issueQuery = (p: Place) => left[`${p.key}\nissue`] ?? OPEN;

const REVIEW = { approved: "Approved", changes: "Changes requested", required: "Review needed" } as const;

function PullLine(p: { item: PullItem; base?: string; onOpen: (n: number) => void }) {
    const v = () => p.item.pull;
    return (
        <button class="gh-row" aria-label={[`#${v().number} ${v().title}`, PULL_WORDS[v().state], v().conflicts ? "conflicts" : "", v().decision ? REVIEW[v().decision!] : "", v().checks ? checkWords(v().checks!) : ""].filter(Boolean).join(", ")} data-number={v().number} data-above={p.item.link?.above || undefined} data-below={p.item.link?.below || undefined} data-draft={v().state === "draft" || undefined} onClick={() => p.onOpen(v().number)}>
            <PullIcon state={v().state} />
            <span class="gh-row-main">
                <span class="gh-row-title"><span class="gh-row-name">{v().title}</span><Show when={p.item.link && !p.item.link.above && p.item.link}>{(l) => <span class="gh-stack-tag" title={`Stack of ${l().size}`}><Layers size={11} />{l().size}</span>}</Show><For each={v().labels}>{(l) => <Label label={l} />}</For></span>
                <span class="gh-row-sub"><span class="gh-num">#{v().number}</span><span class="gh-row-branch mono">{v().head}</span><Show when={v().base !== p.base}><span class="gh-row-into">into <span class="mono">{v().base}</span></span></Show><When at={v().updatedAt} /></span>
            </span>
            <span class="gh-row-end">
                <Show when={v().conflicts}><span class="gh-row-flag" data-tone="amber"><TriangleAlert size={12} />Conflicts</span></Show>
                <Show when={v().autoMerge}><span class="gh-row-flag" data-tone="accent">Auto-merge</span></Show>
                <Show when={!v().conflicts && v().state !== "merged" && v().state !== "closed" && v().state !== "draft" && v().decision}>{(d) => <span class="gh-row-flag" data-tone={d() === "approved" ? "green" : d() === "changes" ? "red" : undefined}>{REVIEW[d()]}</span>}</Show>
            </span>
            <span class="gh-row-talk"><Show when={v().comments}><MessageSquare size={12} />{v().comments}</Show></span>
            <span class="gh-row-diff"><Counts added={v().added} removed={v().removed} /></span>
            <span class="gh-row-checks"><CheckRing counts={v().checks} /></span>
            <Avatar who={v().author} size={22} />
        </button>
    );
}
function IssueLine(p: { issue: GhIssueRow; onOpen: (n: number) => void }) {
    const v = () => p.issue;
    return (
        <button class="gh-row gh-row-issue" aria-label={`#${v().number} ${v().title}, ${ISSUE_WORDS[v().state]}`} data-number={v().number} onClick={() => p.onOpen(v().number)}>
            <IssueIcon state={v().state} />
            <span class="gh-row-main">
                <span class="gh-row-title"><span class="gh-row-name">{v().title}</span><For each={v().labels}>{(l) => <Label label={l} />}</For></span>
                <span class="gh-row-sub"><span class="gh-num">#{v().number}</span><span>{v().author.login}</span><When at={v().updatedAt} /></span>
            </span>
            <span class="gh-row-end"><For each={v().pulls.filter((x) => !x.repo).slice(0, 2)}>{(x) => <span class="gh-row-flag"><PullIcon state={x.state} size={13} />#{x.number}</span>}</For></span>
            <span class="gh-row-talk"><Show when={v().comments}><MessageSquare size={12} />{v().comments}</Show></span>
            <span class="gh-row-people"><For each={v().assignees.slice(0, 3)}>{(a) => <Avatar who={a} size={22} />}</For></span>
        </button>
    );
}

export function List(p: { place: Place; kind: "pr" | "issue"; base?: string }) {
    const where = () => `${p.place.key}\n${p.kind}`;
    const [query, setQuery] = createSignal(left[where()] ?? OPEN);
    const [text, setText] = createSignal(query());
    const run = (q: string) => {
        clearTimeout(soon);
        left[where()] = q;
        setQuery(q);
        setText(q);
    };
    let soon: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => clearTimeout(soon));
    createEffect(on(where, (w) => run(left[w] ?? OPEN), { defer: true }));

    const list = createMemo(() => listEntry(p.place, p.kind, query()));
    const views = createMemo(() => viewsEntry(p.place));
    createEffect(on(list, (l) => void l.load()));
    // Again when the folder's repository is another one: they're the repository's.
    createEffect(on(() => [views(), list().data?.repo] as const, ([v]) => void v.load()));
    const builtIn = () => (p.kind === "pr" ? PULL_VIEWS : ISSUE_VIEWS);
    const own = () => (views().data?.all ?? []).filter((v) => v.kind === p.kind);
    const known = () => [...builtIn(), ...own()].some((v) => v.query === query().trim());
    const grouped = () => p.kind === "pr" && query().trim() === OPEN;
    const groups = createMemo(() => pullGroups(list().data?.pulls ?? [], list().data?.me ?? "", grouped()));
    const issues = () => list().data?.issues ?? [];
    const count = () => (p.kind === "pr" ? (list().data?.pulls?.length ?? 0) : issues().length);
    /** Nothing to show, or something only the person can put right: said in the list's place, with what to do. */
    const stuck = () => Boolean(list().error && (!list().data || /^(sign_in|gh_missing|needs_trust|not_github|not_found|invalid)$/.test(list().error!.code ?? "")));
    const [paging, setPaging] = createSignal(false);
    const more = async () => {
        setPaging(true);
        await moreOf(p.place, p.kind, query()).catch((e) => toast(failureOf(e).text, "error"));
        setPaging(false);
    };
    const save = (view: Partial<GhView> & { id: string }) => saveView(p.place, view).then(() => true, (e) => (toast(failureOf(e).text, "error"), false));
    const openItem = (number: number) => openGithub({ page: p.kind === "pr" ? "pulls" : "issues", number });
    // The pointer or the keyboard resting on a row: that one is likely next.
    let resting: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => clearTimeout(resting));
    const rest = (e: Event, wait: number) => {
        clearTimeout(resting);
        const n = Number((e.target as HTMLElement).closest<HTMLElement>(".gh-row")?.dataset.number);
        if (n) resting = setTimeout(() => ahead(p.place, p.kind, n), wait);
    };
    let box: HTMLDivElement | undefined;
    let find: HTMLInputElement | undefined;
    /** Arrows walk the rows; / goes to the search. */
    const keys = (e: KeyboardEvent) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const typing = e.target === find;
        if (e.key === "/" && !typing && !(e.target as HTMLElement).closest("input, textarea")) return e.preventDefault(), find?.focus(), find?.select();
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        const rows = [...(box?.querySelectorAll<HTMLElement>(".gh-row") ?? [])];
        const i = rows.indexOf(document.activeElement as HTMLElement);
        if (i < 0 && !typing) return;
        e.preventDefault();
        (rows[i + (e.key === "ArrowDown" ? 1 : -1)] ?? (e.key === "ArrowUp" ? find : undefined))?.focus();
    };
    // Back from an item: the row it was opened from has the keyboard again.
    createEffect(on(() => count() > 0, (has) => {
        if (!has || document.activeElement !== document.body) return;
        const n = lastOpened[where()];
        if (n) box?.querySelector<HTMLElement>(`.gh-row[data-number="${n}"]`)?.focus();
    }));
    return (
        <div class="gh-list" ref={box} onKeyDown={keys} onPointerOver={(e) => rest(e, 120)} onPointerLeave={() => clearTimeout(resting)} onFocusIn={(e) => rest(e, 250)} onPointerDown={(e) => rest(e, 0)}>
            <div class="gh-list-bar">
                <div class="gh-views" role="group" aria-label="Views">
                    <For each={builtIn()}>{(v) => <button class="gh-view" aria-pressed={query().trim() === v.query} onClick={() => run(v.query)}>{v.name}</button>}</For>
                    <For each={own()}>{(v) => (
                        <span class="gh-view-own" data-on={query().trim() === v.query || undefined}>
                            <button class="gh-view" aria-pressed={query().trim() === v.query} title={v.query} onClick={() => run(v.query)}>{v.name}</button>
                            <button class="gh-view-x" title="Remove view" aria-label={`Remove ${v.name}`} onClick={() => void save({ id: v.id }).then((gone) => gone && toast("View removed", "info", { label: "Undo", run: () => void save(v) }))}><X size={11} /></button>
                        </span>
                    )}</For>
                </div>
                <label class="gh-find">
                    <Search size={14} />
                    <input ref={find} value={text()} aria-label={`Search ${p.kind === "pr" ? "pull requests" : "issues"}`} placeholder="Search" spellcheck={false} autocomplete="off" onInput={(e) => {
                        const v = e.currentTarget.value;
                        setText(v);
                        clearTimeout(soon);
                        soon = setTimeout(() => { left[where()] = v; setQuery(v); }, 450);
                    }} onKeyDown={(e) => {
                        if (composingKey(e)) return;
                        if (e.key === "Enter") run(text());
                        if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), text() !== OPEN ? run(OPEN) : find?.blur());
                    }} />
                    <Show when={list().loading}><Spinner size={12} /></Show>
                    <Show when={!known() && query().trim()}>
                        <Drop label="Save view" class="link-btn gh-save" dialog width={260} trigger={<><Bookmark size={12} />Save view</>}>
                            {(close) => {
                                const [name, setName] = createSignal("");
                                return <form class="gh-pop-form" onSubmit={(e) => { e.preventDefault(); if (!name().trim()) return; close(); void save({ id: crypto.randomUUID(), name: name().trim(), kind: p.kind, query: query().trim() }); }}>
                                    <input class="input" ref={(el) => requestAnimationFrame(() => el.focus())} maxLength={60} placeholder="Name" aria-label="View name" value={name()} onInput={(e) => setName(e.currentTarget.value)} />
                                    <button class="btn btn-primary" disabled={!name().trim()}>Save</button>
                                </form>;
                            }}
                        </Drop>
                    </Show>
                </label>
                <button class="icon-btn" title="Refresh" aria-label="Refresh" disabled={list().loading} onClick={() => void list().load()}><RefreshCw size={15} /></button>
            </div>
            <Show when={stuck()}><Trouble place={p.place} error={list().error!} retry={() => void list().load()} /></Show>
            <Show when={list().error && !stuck()}><div class="note" data-tone="amber" role="status"><span class="note-body">{list().error!.text}</span><button class="link-btn" onClick={() => void list().load()}>Try again</button></div></Show>
            <Show when={!list().data && !list().error}><div class="gh-rows"><Waiting rows={8} /></div></Show>
            <Show when={list().data && !count() && !stuck()}>
                <div class="gh-empty">{p.kind === "pr" ? <GitPullRequest size={22} /> : <CircleDot size={22} />}<p>{query().trim() === OPEN ? (p.kind === "pr" ? "No open pull requests" : "No open issues") : "Nothing matches"}</p></div>
            </Show>
            <Show when={count() && !stuck()}>
                <Show when={p.kind === "pr"} fallback={<div class="gh-rows"><For each={issues()}>{(i) => <IssueLine issue={i} onOpen={(n) => (lastOpened[where()] = n, openItem(n))} />}</For></div>}>
                    <For each={groups()}>{(g) => (
                        <section class="gh-group" aria-label={g.title}>
                            <Show when={grouped() && (groups().length > 1 || g.id !== "rest")}><h3 class="gh-group-head">{g.title}<span>{g.items.length}</span></h3></Show>
                            <div class="gh-rows"><For each={g.items}>{(i) => <PullLine item={i} base={list().data?.base} onOpen={(n) => (lastOpened[where()] = n, openItem(n))} />}</For></div>
                        </section>
                    )}</For>
                </Show>
                <Show when={list().data?.next}><button class="btn gh-more" disabled={paging()} onClick={() => void more()}><Show when={paging()}><Spinner size={12} /></Show>Show more<span class="gh-dim">{plural(list().data!.total, "result")}</span></button></Show>
            </Show>
        </div>
    );
}
const lastOpened: Record<string, number> = {};
