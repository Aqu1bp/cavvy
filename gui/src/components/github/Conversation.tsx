// A pull request's or an issue's conversation: the description, then what happened, oldest first. Comments (yours
// with Edit and Delete), reviews with their threads, commits in runs, and the other events as one line each. A review
// thread shows the hunk it was written on, folds when it's resolved or outdated, and takes replies.

import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { ChevronRight, GitCommitHorizontal, MessageSquare, MoreHorizontal } from "lucide-solid";
import type { GhComment, GhIssueAction, GhReaction, GhReactionContent, GhReviewComment, GhThread, GhTimelineItem } from "@shared/protocol";
import { DiffView } from "../blocks/DiffView";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Menu } from "../ui/Menu";
import { openExternal } from "../../lib/platform";
import { plural } from "../../lib/format";
import { dirOf, nameOf } from "../../lib/inspector";
import { eventText, hunkTail, parseHunk, quoteThread, REVIEW_VERB, threadLines, threadText } from "../../lib/github-format";
import { toast } from "../../state/app";
import { failureOf } from "../../state/github";
import { Body, React, Reactions, When, Writer } from "./bits";
import { usePr } from "./context";

/** What a conversation's own parts ask for: the same for a pull request's and an issue's. */
export type TalkAction = Extract<GhIssueAction, { kind: "comment" | "editComment" | "deleteComment" | "react" }> | { kind: "edit"; body: string };
export type Talk = (action: TalkAction) => Promise<unknown>;

/** A failure nobody typed anything for (a reaction, Resolve): said in a toast. */
export const orToast = (p: Promise<unknown>) => void p.catch((e) => toast(failureOf(e).message, "error"));

/** ⋯ on a comment of yours: Edit, Delete (which asks first: it can't be undone). */
function OwnMenu(p: { canEdit: boolean; canDelete: boolean; onEdit: () => void; onDelete?: () => Promise<unknown>; url?: string }) {
    const [open, setOpen] = createSignal(false);
    const [asking, setAsking] = createSignal(false);
    let anchor: HTMLButtonElement | undefined;
    return (
        <Show when={p.canEdit || (p.canDelete && p.onDelete) || p.url}>
            <button ref={anchor} class="icon-btn icon-btn-sm gh-more" aria-label="More" title="More" aria-haspopup="menu" aria-expanded={open()} onClick={() => setOpen(!open())}>
                <MoreHorizontal size={14} />
            </button>
            <Menu label="Comment actions" class="menu" open={open()} anchor={() => anchor} onClose={() => setOpen(false)} align="end" offset={4} width={180}>
                <Show when={p.canEdit}>
                    <button role="menuitem" class="menu-item" onClick={() => (setOpen(false), p.onEdit())}>
                        <span class="menu-item-name">Edit</span>
                    </button>
                </Show>
                <Show when={p.url}>
                    <button role="menuitem" class="menu-item" onClick={() => (setOpen(false), void openExternal(p.url!))}>
                        <span class="menu-item-name">Open on GitHub</span>
                    </button>
                </Show>
                <Show when={p.canDelete && p.onDelete}>
                    <button role="menuitem" class="menu-item" data-danger onClick={() => (setOpen(false), setAsking(true))}>
                        <span class="menu-item-name">Delete</span>
                    </button>
                </Show>
            </Menu>
            <ConfirmDialog open={asking()} title="Delete this comment?" confirmLabel="Delete" onClose={() => setAsking(false)} onConfirm={() => p.onDelete!().then(() => undefined, (e) => void toast(failureOf(e).message, "error"))}>
                {undefined}
            </ConfirmDialog>
        </Show>
    );
}

/** A comment, or the description (`lead`): who, when, what, its reactions; yours can be changed. */
export function CommentCard(p: {
    id: string;
    author: string;
    at: number;
    body: string;
    edited?: boolean;
    url?: string;
    reactions: readonly GhReaction[];
    canEdit: boolean;
    canDelete: boolean;
    lead?: boolean;
    /** Said after the name: "opened this". */
    verb?: string;
    tag?: JSX.Element;
    replaced?: readonly string[];
    readOnly?: boolean;
    onEdit: (body: string) => Promise<unknown>;
    onDelete?: () => Promise<unknown>;
    onReact?: (content: GhReactionContent, on: boolean) => void;
    empty?: string;
}) {
    const [editing, setEditing] = createSignal(false);
    return (
        <article class="gh-comment" classList={{ lead: p.lead }} aria-label={`${p.lead ? "Description" : "Comment"} by ${p.author}`}>
            <header class="gh-comment-head">
                <span class="gh-who">{p.author}</span>
                <Show when={p.verb}>
                    <span class="gh-verb">{p.verb}</span>
                </Show>
                <When at={p.at} />
                <Show when={p.edited}>
                    <span class="gh-edited">edited</span>
                </Show>
                {p.tag}
                <span class="grow" />
                <Show when={!p.readOnly}>
                    <Show when={p.onReact && !editing()}>
                        <React reactions={p.reactions} onReact={p.onReact!} />
                    </Show>
                    <OwnMenu canEdit={p.canEdit} canDelete={p.canDelete} url={p.url} onEdit={() => setEditing(true)} onDelete={p.onDelete} />
                </Show>
            </header>
            <Show
                when={!editing()}
                fallback={
                    <Writer
                        id={`edit:${p.id}`}
                        label={`Edit ${p.lead ? "the description" : "your comment"}`}
                        initial={p.body}
                        autofocus
                        rows={4}
                        onCancel={() => setEditing(false)}
                        buttons={[{ label: "Save", primary: true, always: p.lead, run: async (t) => (await p.onEdit(t), setEditing(false)) }]}
                    />
                }
            >
                <Body text={p.body} replaced={p.replaced} empty={p.empty} />
                <Show when={p.reactions.some((r) => r.count > 0)}>
                    <Reactions reactions={p.reactions} onReact={p.readOnly ? undefined : p.onReact} />
                </Show>
            </Show>
        </article>
    );
}

/** Which threads are unfolded by hand, by id: kept while the page is open (a poll redraws nothing, but a tab switch does). */
const unfolded = new Set<string>();

/**
 * A review thread: where it is, the hunk it was written on, its comments, and Reply, Resolve and Send to session.
 * `inline`: under its line in Files, where the diff around it is the hunk.
 */
export function ThreadCard(p: { thread: GhThread; inline?: boolean }) {
    const view = usePr();
    const t = () => p.thread;
    const folds = () => t().resolved || (t().outdated && !p.inline);
    const [open, setOpen] = createSignal(unfolded.has(p.thread.id));
    const shown = () => !folds() || open();
    const [replying, setReplying] = createSignal(false);
    const toggle = () => {
        const next = !open();
        next ? unfolded.add(t().id) : unfolded.delete(t().id);
        setOpen(next);
    };
    const hunk = createMemo(() => {
        const h = parseHunk(t().diffHunk);
        if (!h) return undefined;
        const end = t().line ?? t().originalLine;
        const start = t().startLine ?? t().originalStartLine ?? end;
        return hunkTail(h, end !== undefined && start !== undefined ? end - start + 1 : 1);
    });
    const replaced = createMemo(() => threadText(t()));
    const pending = () => Boolean(view.pr().pendingReview);
    const mine = (c: GhReviewComment) => ({
        onEdit: (body: string) => view.act({ kind: "editComment", id: c.id, body }),
        onDelete: () => view.act({ kind: "deleteComment", id: c.id }),
        onReact: (content: GhReactionContent, on: boolean) => orToast(view.act({ kind: "react", subject: c.id, content, on })),
    });
    const state = () => (t().resolved ? (t().resolvedBy ? `Resolved by ${t().resolvedBy}` : "Resolved") : t().outdated ? "Outdated" : undefined);
    return (
        <section class="gh-thread" classList={{ inline: p.inline, folded: !shown() }} aria-label={`Thread on ${t().path}, ${threadLines(t())}`} onPointerDown={(e) => p.inline && e.stopPropagation()}>
            <header class="gh-thread-head">
                <Show when={folds()}>
                    <button class="gh-thread-fold" aria-expanded={shown()} aria-label={shown() ? "Fold the thread" : "Show the thread"} onClick={toggle}>
                        <ChevronRight size={13} class="chev" data-open={shown() || undefined} />
                    </button>
                </Show>
                <Show when={!p.inline}>
                    <button class="gh-thread-path path" title={`${t().path}: open in Files`} onClick={() => view.openFile(t().path, t().line !== undefined ? { line: t().line, side: t().side } : undefined)}>
                        <Show when={dirOf(t().path)}>
                            <span class="path-dir">{dirOf(t().path)}</span>
                        </Show>
                        <span class="path-base">{nameOf(t().path)}</span>
                    </button>
                    <span class="gh-thread-lines">{threadLines(t())}</span>
                </Show>
                <Show when={state()}>
                    <span class="tag" data-tone={t().resolved ? undefined : "amber"} title={t().outdated && !t().resolved ? "The lines changed since." : undefined}>{state()}</span>
                </Show>
                <Show when={!shown()}>
                    <span class="gh-thread-peek truncate">
                        {t().comments[0]?.author}: {t().comments[0]?.body.split("\n")[0]}
                    </span>
                </Show>
                <span class="grow" />
                <Show when={!shown() && t().comments.length + (t().more ?? 0) > 1}>
                    <span class="gh-thread-count" aria-label={plural(t().comments.length + (t().more ?? 0), "comment")}>
                        <MessageSquare size={12} aria-hidden="true" />
                        {t().comments.length + (t().more ?? 0)}
                    </span>
                </Show>
            </header>
            <Show when={shown()}>
                <Show when={!p.inline && hunk()}>
                    {(h) => <DiffView class="gh-thread-hunk" diff={{ path: t().path, status: "modified", added: 0, removed: 0, hunks: [h()] }} />}
                </Show>
                <div class="gh-thread-comments">
                    <For each={t().comments}>
                        {(c) => (
                            <CommentCard
                                id={c.id}
                                author={c.author}
                                at={c.at}
                                body={c.body}
                                edited={c.edited}
                                url={c.url}
                                reactions={c.reactions}
                                canEdit={c.canEdit}
                                canDelete={c.canDelete}
                                readOnly={view.readOnly()}
                                replaced={replaced()}
                                tag={c.pending ? <span class="tag" data-tone="amber" title="In your review, which only you see until you submit it.">Pending</span> : undefined}
                                {...mine(c)}
                            />
                        )}
                    </For>
                    <Show when={t().more}>
                        <button class="link-btn gh-thread-more" onClick={() => void openExternal(t().comments[0]?.url ?? view.pr().url)}>
                            {plural(t().more!, "more comment")} on GitHub
                        </button>
                    </Show>
                </div>
                <Show when={!view.readOnly()}>
                    <Show
                        when={replying()}
                        fallback={
                            <footer class="gh-thread-foot">
                                <Show when={t().canReply && view.pr().viewer.canComment}>
                                    <button class="btn btn-sm" onClick={() => setReplying(true)}>
                                        Reply
                                    </button>
                                </Show>
                                <Show when={t().resolved ? t().canUnresolve : t().canResolve}>
                                    <button class="btn btn-sm" onClick={() => orToast(view.act({ kind: "resolve", thread: t().id, resolved: !t().resolved }))}>
                                        {t().resolved ? "Unresolve" : "Resolve"}
                                    </button>
                                </Show>
                                <span class="grow" />
                                <button class="btn btn-sm btn-ghost" title="Put this thread in the message box of the session working on this pull request" onClick={() => view.send(quoteThread(t()))}>
                                    Send to session
                                </button>
                            </footer>
                        }
                    >
                        <Writer
                            id={`reply:${t().id}`}
                            label={`Reply to ${t().comments[0]?.author ?? "the thread"}`}
                            placeholder="Reply"
                            autofocus
                            onCancel={() => setReplying(false)}
                            // With a review of yours in progress GitHub takes a reply only into it.
                            buttons={[
                                pending()
                                    ? { label: "Add to review", primary: true, title: "Waits in your review until you submit it", run: async (body: string) => (await view.act({ kind: "reply", thread: t().id, body, review: true }), setReplying(false)) }
                                    : { label: "Reply", primary: true, run: async (body: string) => (await view.act({ kind: "reply", thread: t().id, body }), setReplying(false)) },
                            ]}
                        />
                    </Show>
                </Show>
            </Show>
        </section>
    );
}

/** One line for something that happened. */
function EventRow(p: { item: Extract<GhTimelineItem, { kind: "event" | "force_push" }> }) {
    const text = () => (p.item.kind === "force_push" ? "force-pushed" : eventText(p.item));
    return (
        <div class="gh-event" data-event={p.item.kind === "force_push" ? "force_push" : p.item.event}>
            <span class="gh-event-dot" aria-hidden="true" />
            <span class="gh-event-text selectable">
                <span class="gh-who">{p.item.actor}</span> {text()}
            </span>
            <When at={p.item.at} />
        </div>
    );
}

/** Commits pushed in a row: "4 commits", opening to their subjects. */
function CommitsRow(p: { item: Extract<GhTimelineItem, { kind: "commits" }> }) {
    const [open, setOpen] = createSignal(p.item.commits.length === 1);
    const n = () => p.item.commits.length;
    return (
        <div class="gh-commits">
            <button class="gh-commits-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
                <GitCommitHorizontal size={13} />
                <span>
                    <span class="gh-who">{p.item.commits.at(-1)?.author}</span> pushed {plural(n(), "commit")}
                </span>
                <ChevronRight size={12} class="chev" data-open={open() || undefined} />
                <span class="grow" />
                <Show when={p.item.commits.at(-1)}>{(c) => <When at={c().at} />}</Show>
            </button>
            <Show when={open()}>
                <ul class="gh-commit-list selectable">
                    <For each={p.item.commits}>
                        {(c) => (
                            <li>
                                <code class="gh-sha">{c.sha.slice(0, 7)}</code>
                                <span class="truncate">{c.subject}</span>
                            </li>
                        )}
                    </For>
                </ul>
            </Show>
        </div>
    );
}

/** A submitted review: its verdict and summary, then its threads. Only in a pull request's conversation. */
function ReviewRow(p: { item: Extract<GhTimelineItem, { kind: "review" }>; threads: (id: string) => GhThread | undefined }) {
    const tone = () => (p.item.state === "approved" ? "green" : p.item.state === "changes_requested" ? "red" : undefined);
    const threads = () => p.item.threads.map(p.threads).filter((t): t is GhThread => Boolean(t));
    return (
        <div class="gh-review">
            <div class="gh-event" data-review={p.item.state}>
                <span class="gh-event-dot" data-tone={tone()} aria-hidden="true" />
                <span class="gh-event-text selectable">
                    <span class="gh-who">{p.item.author}</span> {REVIEW_VERB[p.item.state]}
                </span>
                <When at={p.item.at} />
            </div>
            <Show when={p.item.body.trim()}>
                <div class="gh-review-body">
                    <Body text={p.item.body} />
                </div>
            </Show>
            <For each={threads()}>{(t) => <ThreadCard thread={t} />}</For>
        </div>
    );
}

/**
 * The conversation. `threads`: a pull request's review threads (an issue has none): those of a submitted review
 * sit in it; the rest (yours, not submitted yet) come last.
 */
export function Timeline(p: {
    subject: string;
    author: string;
    createdAt: number;
    body: string;
    reactions: readonly GhReaction[];
    canEditBody: boolean;
    readOnly: boolean;
    items: readonly GhTimelineItem[];
    more?: boolean;
    url: string;
    threads?: readonly GhThread[];
    talk: Talk;
}) {
    const byId = createMemo(() => new Map((p.threads ?? []).map((t) => [t.id, t] as const)));
    const loose = createMemo(() => {
        const inReviews = new Set(p.items.flatMap((i) => (i.kind === "review" ? i.threads : [])));
        return (p.threads ?? []).filter((t) => !inReviews.has(t.id));
    });
    const comment = (c: GhComment) => ({
        onEdit: (body: string) => p.talk({ kind: "editComment", id: c.id, body }),
        onDelete: () => p.talk({ kind: "deleteComment", id: c.id }),
        onReact: (content: GhReactionContent, on: boolean) => orToast(p.talk({ kind: "react", subject: c.id, content, on })),
    });
    return (
        <div class="gh-timeline">
            <CommentCard
                id={p.subject}
                lead
                author={p.author}
                verb="opened this"
                at={p.createdAt}
                body={p.body}
                reactions={p.reactions}
                canEdit={p.canEditBody}
                canDelete={false}
                readOnly={p.readOnly}
                onEdit={(body) => p.talk({ kind: "edit", body })}
                onReact={(content, on) => orToast(p.talk({ kind: "react", subject: p.subject, content, on }))}
            />
            <Show when={p.more}>
                <button class="link-btn gh-earlier" onClick={() => void openExternal(p.url)}>
                    Earlier activity on GitHub
                </button>
            </Show>
            <For each={p.items}>
                {(item) => (
                    <Switch>
                        <Match when={item.kind === "comment" && item}>
                            {(c) => <CommentCard id={c().id} author={c().author} at={c().at} body={c().body} edited={c().edited} url={c().url} reactions={c().reactions} canEdit={c().canEdit} canDelete={c().canDelete} readOnly={p.readOnly} {...comment(c())} />}
                        </Match>
                        <Match when={item.kind === "review" && item}>{(r) => <ReviewRow item={r()} threads={(id) => byId().get(id)} />}</Match>
                        <Match when={item.kind === "commits" && item}>{(c) => <CommitsRow item={c()} />}</Match>
                        <Match when={(item.kind === "event" || item.kind === "force_push") && item}>{(e) => <EventRow item={e() as Extract<GhTimelineItem, { kind: "event" | "force_push" }>} />}</Match>
                    </Switch>
                )}
            </For>
            <Show when={loose().length}>
                <div class="gh-review">
                    <Show when={loose().some((t) => t.comments.some((c) => c.pending))}>
                        <div class="gh-event">
                            <span class="gh-event-dot" data-tone="amber" aria-hidden="true" />
                            <span class="gh-event-text">Your review, not submitted yet</span>
                        </div>
                    </Show>
                    <For each={loose()}>{(t) => <ThreadCard thread={t} />}</For>
                </div>
            </Show>
        </div>
    );
}
