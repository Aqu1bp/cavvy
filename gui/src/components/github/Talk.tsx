// What people said: comments, reviews with the threads they opened, and what happened between them.
import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { Bell, CircleCheck, CircleDot, CircleSlash, GitCommitHorizontal, GitMerge, GitPullRequestDraft, MoreHorizontal, Pencil, RefreshCw, Rocket, Tag, Undo2 } from "lucide-solid";
import type { GhActor, GhComment, GhEvent, GhIssue, GhPull, GhThread } from "@shared/protocol";
import { plain } from "../../lib/find-text";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { act, doing, sentText, setTyped, typed, type Place } from "../../state/github";
import { openExternal, copyText } from "../../lib/platform";
import { plural } from "../../lib/format";
import { Avatar, Drop, Item, ReviewIcon, REVIEW_WORDS, When, Words, Writer } from "./bits";

/** Something written, with its author; its writer (and who may) can change or delete it. */
export function Said(p: { place: Place; number: number; issue?: boolean; comment: GhComment; review?: boolean; compact?: boolean; badge?: JSX.Element; description?: { canEdit: boolean } }) {
    const [editing, setEditing] = createSignal<string>();
    const [deleting, setDeleting] = createSignal(false);
    const [busy, setBusy] = createSignal(false);
    const c = () => p.comment;
    const o = () => ({ issue: p.issue });
    const save = async () => {
        const body = editing()!.trim();
        setBusy(true);
        try {
            await act(p.place, p.number, p.description ? { do: "edit", body } : { do: "edit-comment", comment: c().id, review: p.review, body }, o());
            setEditing(undefined);
        } catch {
            // Said already; what was written stays to try again.
        } finally {
            setBusy(false);
        }
    };
    const canEdit = () => (p.description ? p.description.canEdit : Boolean(c().mine));
    return (
        <article class="gh-said" classList={{ compact: p.compact }}>
            <Avatar who={c().author} size={p.compact ? 20 : 26} />
            <div class="gh-said-main">
                <header class="gh-said-head">
                    <b>{c().author.login}</b>
                    {p.badge}
                    <span class="gh-dim"><When at={c().at} /><Show when={c().edited}> · edited</Show></span>
                    <span class="grow" />
                    <Drop label="More" class="icon-btn icon-btn-sm gh-said-more" trigger={<MoreHorizontal size={14} />} width={190}>
                        {(close) => (
                            <>
                                <Show when={canEdit()}><Item icon={<Pencil size={14} />} onPick={() => (close(), setEditing(c().body))}>Edit</Item></Show>
                                <Show when={c().url}><Item onPick={() => (close(), void openExternal(c().url!))}>Open on GitHub</Item></Show>
                                <Item onPick={() => (close(), void copyText(c().body))}>Copy text</Item>
                                <Show when={c().mine && !p.description}><Item danger onPick={() => (close(), setDeleting(true))}>Delete…</Item></Show>
                            </>
                        )}
                    </Drop>
                </header>
                <Show when={editing() === undefined} fallback={<Writer value={editing()!} onInput={setEditing} placeholder="Write something" submit="Save" busy={busy()} autofocus ready={Boolean(p.description) || Boolean(editing()!.trim())} onSubmit={() => void save()} onCancel={() => setEditing(undefined)} />}>
                    <Show when={c().body.trim()} fallback={<p class="gh-dim gh-said-none">No description</p>}><Words text={c().body} /></Show>
                </Show>
            </div>
            <ConfirmDialog open={deleting()} title="Delete this comment?" confirmLabel="Delete" tone="danger" onClose={() => setDeleting(false)} onConfirm={async () => {
                await act(p.place, p.number, { do: "delete-comment", comment: c().id, review: p.review }, o()).catch(() => undefined);
                setDeleting(false);
            }}>It goes from GitHub for everyone.</ConfirmDialog>
        </article>
    );
}

/** The end of the lines a thread was written about, as they were. */
function Quote(p: { hunk: string }) {
    const lines = () => p.hunk.split("\n").slice(1).slice(-4);
    return <pre class="gh-quote mono"><For each={lines()}>{(l) => <span data-t={l[0] === "+" ? "add" : l[0] === "-" ? "del" : undefined}>{l || " "}</span>}</For></pre>;
}

/** A conversation about some lines: its comments, an answer, and whether it's settled. */
export function Thread(p: { place: Place; number: number; thread: GhThread; /** Under its lines in the diff: they say where it is. */ inDiff?: boolean; onShow?: () => void }) {
    const t = () => p.thread;
    const [opened, setOpened] = createSignal(false);
    const [busy, setBusy] = createSignal(false);
    const key = () => `reply:${t().id}`;
    const [replying, setReplying] = createSignal(Boolean(typed(p.place, key())));
    const folded = () => t().resolved && !opened();
    const settle = (resolved: boolean) => {
        setOpened(false);
        doing(act(p.place, p.number, { do: "resolve", thread: t().id, resolved }, { show: (d: GhPull) => { const x = d.threads.find((y) => y.id === t().id); if (x) x.resolved = resolved; } }));
    };
    const reply = async () => {
        const first = t().comments[0]?.databaseId;
        if (!first) return;
        setBusy(true);
        const text = typed(p.place, key());
        try {
            await act(p.place, p.number, { do: "reply", comment: first, body: text.trim() });
            sentText(p.place, key(), text);
            setReplying(false);
        } catch {
            // Said already; the answer stays in its box.
        } finally {
            setBusy(false);
        }
    };
    return (
        <section class="gh-thread" data-resolved={t().resolved || undefined} aria-label={`Thread on ${t().path}`} onPointerDown={(e) => e.stopPropagation()}>
            <Show when={!p.inDiff}>
                <button class="gh-thread-where" onClick={() => p.onShow?.()} disabled={!p.onShow}>
                    <span class="path mono"><span class="path-base">{t().path}</span></span>
                    <Show when={t().line}><span class="gh-dim">{t().startLine ? `${t().startLine}–` : ""}{t().line}</span></Show>
                    <Show when={t().outdated}><span class="tag" data-tone="amber">Outdated</span></Show>
                </button>
                <Show when={t().hunk && !folded()}><Quote hunk={t().hunk!} /></Show>
            </Show>
            <Show when={!folded()} fallback={
                <button class="gh-thread-folded" onClick={() => setOpened(true)}><CircleCheck size={14} /><span class="truncate">Resolved · {t().comments[0]?.author.login}: {plain(t().comments[0]?.body ?? "").trim().split("\n")[0]}</span></button>
            }>
                <div class="gh-thread-body"><For each={t().comments}>{(c) => <Said place={p.place} number={p.number} comment={c} review compact />}</For><Show when={t().more}><button class="link-btn gh-thread-more" onClick={() => void openExternal(t().comments[0]!.url!)}>{plural(t().more!, "more comment")} on GitHub</button></Show></div>
                <Show when={replying()} fallback={
                    <div class="gh-thread-foot">
                        <button class="gh-reply" onClick={() => setReplying(true)}>Reply…</button>
                        <Show when={t().canResolve}><button class="btn btn-sm" onClick={() => settle(!t().resolved)}>{t().resolved ? "Reopen" : "Resolve"}</button></Show>
                    </div>
                }>
                    <div class="gh-thread-write"><Writer value={typed(p.place, key())} onInput={(v) => setTyped(p.place, key(), v)} placeholder="Reply" submit="Reply" rows={2} autofocus busy={busy()} onSubmit={() => void reply()} onCancel={() => (setTyped(p.place, key(), ""), setReplying(false))} /></div>
                </Show>
            </Show>
        </section>
    );
}

const WHAT: Record<Extract<GhEvent, { t: "event" }>["what"], string> = {
    merged: "merged this into", closed: "closed this", reopened: "reopened this", ready: "marked this ready for review", draft: "turned this into a draft", pushed: "force-pushed", renamed: "renamed this to",
    "auto-merge": "turned on auto-merge", "auto-merge-off": "turned off auto-merge", asked: "asked for a review from",
};
function EventIcon(p: { what: keyof typeof WHAT }) {
    const s = 13;
    return <Switch fallback={<CircleDot size={s} />}>
        <Match when={p.what === "merged"}><GitMerge size={s} /></Match>
        <Match when={p.what === "closed"}><CircleSlash size={s} /></Match>
        <Match when={p.what === "ready"}><Rocket size={s} /></Match>
        <Match when={p.what === "draft"}><GitPullRequestDraft size={s} /></Match>
        <Match when={p.what === "pushed"}><RefreshCw size={s} /></Match>
        <Match when={p.what === "renamed"}><Tag size={s} /></Match>
        <Match when={p.what === "asked"}><Bell size={s} /></Match>
        <Match when={p.what === "reopened"}><Undo2 size={s} /></Match>
    </Switch>;
}
type Row = { key: string; kind: "commits"; commits: Extract<GhEvent, { t: "commit" }>[] } | { key: string; kind: "one"; event: Exclude<GhEvent, { t: "commit" }> };

/** From first to last. Commits in a row are one line until opened. */
export function Timeline(p: { place: Place; of: GhPull | GhIssue; issue?: boolean; onThread?: (t: GhThread) => void }) {
    const threads = () => ("threads" in p.of ? p.of.threads : []);
    const rows = createMemo<Row[]>(() => {
        const out: Row[] = [];
        for (const e of p.of.events) {
            const last = out.at(-1);
            if (e.t !== "commit") out.push({ key: e.id, kind: "one", event: e });
            else if (last?.kind === "commits") last.commits.push(e);
            else out.push({ key: e.id, kind: "commits", commits: [e] });
        }
        return out;
    });
    const keys = createMemo(() => rows().map((r) => r.key), [], { equals: (a, b) => a.length === b.length && a.every((k, i) => k === b[i]) });
    const by = createMemo(() => new Map(rows().map((r) => [r.key, r])));
    /** Threads whose review isn't among these events (older, or a lone comment's). */
    const loose = createMemo(() => {
        const shown = new Set(p.of.events.filter((e) => e.t === "review").map((e) => e.id));
        return threads().filter((t) => !t.review || !shown.has(t.review));
    });
    return (
        <div class="gh-timeline">
            <Show when={p.of.earlier}><div class="gh-line"><span class="gh-line-icon"><MoreHorizontal size={13} /></span><span>{plural(p.of.earlier!, "earlier entry", "earlier entries")}. <button class="link-btn" onClick={() => void openExternal(p.of.url)}>See on GitHub</button></span></div></Show>
            <For each={keys()}>
                {(key) => {
                    const r = () => by().get(key)!;
                    return (
                        <Show when={r()?.kind === "one" && (r() as Extract<Row, { kind: "one" }>).event} fallback={<Show when={r()}><Commits commits={(r() as Extract<Row, { kind: "commits" }>).commits} url={p.of.url} /></Show>}>
                            {(e) => (
                                <Switch>
                                    <Match when={e().t === "comment"}><div class="gh-card"><Said place={p.place} number={p.of.number} issue={p.issue} comment={e() as GhComment & { t: "comment" }} /></div></Match>
                                    <Match when={e().t === "review"}><Review place={p.place} number={p.of.number} event={e() as Extract<GhEvent, { t: "review" }>} threads={threads().filter((t) => t.review === e().id)} onThread={p.onThread} /></Match>
                                    <Match when={e().t === "event"}>{(() => {
                                        const x = () => e() as Extract<GhEvent, { t: "event" }>;
                                        return <div class="gh-line" data-what={x().what}><span class="gh-line-icon"><EventIcon what={x().what} /></span><span><b>{x().author.login}</b> {WHAT[x().what]} <Show when={x().detail}><b>{x().detail}</b> </Show><span class="gh-dim"><When at={x().at} /></span></span></div>;
                                    })()}</Match>
                                </Switch>
                            )}
                        </Show>
                    );
                }}
            </For>
            <For each={loose()}>{(t) => <div class="gh-card gh-loose"><Thread place={p.place} number={p.of.number} thread={t} onShow={!t.outdated && p.onThread ? () => p.onThread!(t) : undefined} /></div>}</For>
        </div>
    );
}

function Review(p: { place: Place; number: number; event: Extract<GhEvent, { t: "review" }>; threads: GhThread[]; onThread?: (t: GhThread) => void }) {
    const e = () => p.event;
    return (
        <div class="gh-review" data-state={e().state}>
            <div class="gh-line"><span class="gh-line-icon"><ReviewIcon state={e().state} size={14} /></span><span><b>{e().author.login}</b> {e().state === "approved" ? "approved" : e().state === "changes" ? "asked for changes" : e().state === "dismissed" ? "reviewed (dismissed)" : "reviewed"} <span class="gh-dim"><When at={e().at} /></span></span></div>
            <Show when={e().body.trim()}><div class="gh-card"><Said place={p.place} number={p.number} comment={{ id: e().id, author: e().author, body: e().body, at: e().at, url: e().url }} review badge={<Show when={e().state === "approved" || e().state === "changes"}><span class="tag" data-tone={e().state === "approved" ? "green" : "red"}>{REVIEW_WORDS[e().state]}</span></Show>} /></div></Show>
            <For each={p.threads}>{(t) => <div class="gh-card gh-under"><Thread place={p.place} number={p.number} thread={t} onShow={!t.outdated && p.onThread ? () => p.onThread!(t) : undefined} /></div>}</For>
        </div>
    );
}

function Commits(p: { commits: Extract<GhEvent, { t: "commit" }>[]; url: string }) {
    const [open, setOpen] = createSignal(false);
    const many = () => p.commits.length > 3 && !open();
    const names = () => [...new Set(p.commits.map((c) => c.author.login))];
    return (
        <Show when={!many()} fallback={<button class="gh-line gh-line-btn" onClick={() => setOpen(true)}><span class="gh-line-icon"><GitCommitHorizontal size={14} /></span><span><b>{names().slice(0, 2).join(", ")}</b> pushed {p.commits.length} commits <span class="gh-dim"><When at={p.commits.at(-1)!.at} /></span></span></button>}>
            <For each={p.commits}>{(c) => <div class="gh-line"><span class="gh-line-icon"><GitCommitHorizontal size={14} /></span><span class="gh-commit truncate">{c.subject}</span><button class="gh-oid mono" title="Open on GitHub" onClick={() => void openExternal(`${p.url.replace(/\/(pull|issues)\/\d+$/, "")}/commit/${c.oid}`)}>{c.oid.slice(0, 7)}</button><span class="gh-dim"><When at={c.at} /></span></div>}</For>
        </Show>
    );
}

/** A new comment at the end; `close`: what ending it from here is called, when the person can. */
export function Composer(p: { place: Place; number: number; issue?: boolean; me: GhActor; extra?: JSX.Element }) {
    const key = () => `comment:${p.issue ? "i" : "p"}${p.number}`;
    const [busy, setBusy] = createSignal(false);
    const send = async () => {
        setBusy(true);
        const text = typed(p.place, key());
        try {
            await act(p.place, p.number, { do: "comment", body: text.trim() }, { issue: p.issue });
            sentText(p.place, key(), text);
        } catch {
            // Said already; the comment stays in its box.
        } finally {
            setBusy(false);
        }
    };
    return <div class="gh-compose"><Avatar who={p.me} size={26} /><Writer value={typed(p.place, key())} onInput={(v) => setTyped(p.place, key(), v)} placeholder="Add a comment" submit="Comment" busy={busy()} extra={p.extra} onSubmit={() => void send()} /></div>;
}
