// The changes: the files as a tree with what's been viewed, their diffs with the threads on their lines, and a review
// written across them and sent at once.
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { Check, ChevronRight, Columns2, MessageSquare, Pencil, Rows2, Search, Trash2 } from "lucide-solid";
import type { FileDiff, GhFile, GhFiles, GhPull } from "@shared/protocol";
import { unwrap } from "solid-js/store";
import { DiffView, Counts, type DiffComments } from "../blocks/DiffView";
import { buildComment } from "../../lib/review-comments";
import { draftOf, fileTree, reviewParts, threadComment } from "../../lib/github";
import { plural } from "../../lib/format";
import { openExternal } from "../../lib/platform";
import { toast } from "../../state/app";
import { reviewSplit, setReviewSplit } from "../../state/ui";
import { act, asOf, clearReview, failureOf, filesEntry, freshMarks, isGoing, pullEntry, reviewBody, reviewDrafts, setReviewBody, sendAlone, setReviewDrafts, type Of, type Place } from "../../state/github";
import { Thread } from "./Talk";
import { Drop, Trouble, Waiting, Words, Writer } from "./bits";
import "../../styles/review.css";

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);

/** A comment waiting for the review, as it'll read. */
function DraftCard(p: Parameters<NonNullable<DiffComments["card"]>>[0]) {
    return (
        <Show when={p.edits.text(p.id) === undefined} fallback={
            <div class="gh-thread gh-thread-write" onPointerDown={(e) => e.stopPropagation()}><Writer value={p.edits.text(p.id) ?? ""} onInput={(v) => p.edits.set(p.id, v)} placeholder="Comment" submit="Save" rows={2} autofocus={p.edits.takeFocus(p.id)} onSubmit={() => (p.onEdit(p.edits.text(p.id)!.trim()), p.edits.set(p.id, undefined))} onCancel={() => p.edits.set(p.id, undefined)} /></div>
        }>
            <div class="rv-comment gh-draft" onPointerDown={(e) => e.stopPropagation()} onMouseEnter={() => p.onHover?.(true)} onMouseLeave={() => p.onHover?.(false)}>
                <div class="rv-comment-main"><Words text={p.text} /><p class="rv-comment-meta"><Show when={!isGoing(p.id)} fallback={<span class="tag">Sending…</span>}><span class="tag" data-tone="accent">In your review</span></Show><Show when={p.outdated}><span class="tag" data-tone="amber" title="Sent in the review's text">Outdated</span></Show></p></div>
                <Show when={!isGoing(p.id)}><div class="rv-comment-actions">
                    <button class="icon-btn icon-btn-sm" title="Edit" aria-label={`Edit comment on ${p.label}`} onClick={() => p.edits.set(p.id, p.text)}><Pencil size={13} /></button>
                    <button class="icon-btn icon-btn-sm" title="Delete" aria-label={`Delete comment on ${p.label}`} onClick={() => p.onRemove()}><Trash2 size={13} /></button>
                </div></Show>
            </div>
        </Show>
    );
}

/** Refused because of newer commits: they're read, to be looked at. */
const again = (e: unknown, place: Place, number: number) => { if (failureOf(e).code === "stale") void filesEntry(place, number).load(); };
/** What waits for the review: not one on its way by itself. */
const waitingFor = (place: Place, of: Of) => reviewDrafts(place, of).filter((c) => !isGoing(c.id));

/** What a file's diff needs to show threads and take comments. */
function commentsFor(o: { place: Place; pull: () => GhPull; diff: () => FileDiff; head: () => string }): DiffComments {
    const n = () => o.pull().number;
    const list = createMemo(() => {
        const d = o.diff();
        const threads = o.pull().threads.filter((t) => t.path === d.path).flatMap((t) => threadComment(t, d) ?? []);
        return [...threads, ...reviewDrafts(o.place, o.pull()).filter((c) => c.path === d.path)];
    });
    /** Set by "Comment now" for the comment being added. */
    let direct = false;
    const change = (id: string, text?: string, of: Of = o.pull()) => setReviewDrafts(o.place, of, (all) => (text === undefined ? all.filter((c) => c.id !== id) : all.map((c) => (c.id === id ? { ...c, text } : c))));
    return {
        get list() { return list(); },
        add(lines, text, around) {
            const now = direct;
            direct = false;
            const c = buildComment({ id: crypto.randomUUID(), path: o.diff().path, lines, before: around?.before, after: around?.after, text });
            if (!c) return;
            setReviewDrafts(o.place, o.pull(), (all) => [...all, c]);
            const d = now ? draftOf(c, o.diff()) : undefined;
            if (!d) return;
            // It waits with the review until GitHub has it: a failure leaves it there rather than lose it.
            const of = asOf(o.pull());
            void sendAlone(c.id, () => act(o.place, n(), { do: "review", verdict: "comment", body: "", head: o.head(), comments: [d] })).then(() => change(c.id, undefined, of), (e) => again(e, o.place, n()));
        },
        edit: (id, text) => change(id, text),
        remove: (id) => change(id),
        card: (c) => {
            const t = () => o.pull().threads.find((x) => `t:${x.id}` === c.id);
            return <Show when={c.id.startsWith("t:")} fallback={<DraftCard {...c} />}><Show when={t()}>{(x) => <Thread place={o.place} number={n()} thread={x()} inDiff />}</Show></Show>;
        },
        box: (b) => {
            const [text, setText] = createSignal(untrack(() => b.initial) ?? "");
            const waiting = () => waitingFor(o.place, o.pull()).length;
            return <div class="gh-thread gh-thread-write dc-box" onPointerDown={(e) => e.stopPropagation()}>
                <Writer value={text()} onInput={(v) => (setText(v), b.onText?.(v))} placeholder="Comment" label={`Comment on ${b.label}`} submit={waiting() ? "Add to review" : "Start a review"} rows={2} autofocus={b.autofocus !== false} onSubmit={() => b.onSubmit(text().trim())} onCancel={() => b.onCancel()}
                    extra={<button type="button" class="btn btn-sm btn-ghost" disabled={!text().trim()} onClick={() => ((direct = true), b.onSubmit(text().trim()))}>Comment now</button>} />
            </div>;
        },
    };
}

/** One file's changes. `hunks`: only those (a guide's step); `onViewed`: its tick. */
export function FileCard(p: { place: Place; pull: GhPull; file: GhFile; head: string; hunks?: readonly number[]; closed: boolean; onToggle: () => void; onViewed?: (on: boolean) => void; scroller?: () => HTMLElement | undefined; ref?: (el: HTMLElement) => void }) {
    const diff = createMemo<FileDiff>(() => {
        // Its lines as they are, not watched one by one: a changed file comes as a new one.
        const f = unwrap(p.file);
        return p.hunks ? { ...f, hunks: p.hunks.map((i) => f.hunks[i]).filter((h) => h !== undefined) } : f;
    });
    const rows = () => diff().hunks.reduce((n, h) => n + h.lines.length + 1, 0);
    const [near, setNear] = createSignal(false);
    let el: HTMLElement | undefined;
    onMount(() => {
        const io = new IntersectionObserver((seen) => seen.some((e) => e.isIntersecting) && (setNear(true), io.disconnect()), { root: p.scroller?.() ?? null, rootMargin: "900px 0px" });
        io.observe(el!);
        onCleanup(() => io.disconnect());
    });
    const threads = () => p.pull.threads.filter((t) => t.path === p.file.path && !t.resolved).length + reviewDrafts(p.place, p.pull).filter((c) => c.path === p.file.path).length;
    const comments = commentsFor({ place: p.place, pull: () => p.pull, diff, head: () => p.head });
    return (
        <section ref={(e) => ((el = e), p.ref?.(e))} class="cfile rv-file" classList={{ closed: p.closed, instant: true }} data-path={p.file.path} style={{ "--rows": rows() }} aria-label={p.file.path}>
            <div class="cfile-head">
                <button class="cfile-toggle" aria-expanded={!p.closed} onClick={() => p.onToggle()}>
                    <ChevronRight size={13} class="chev" data-open={!p.closed || undefined} />
                    <span class="path" title={p.file.path}><Show when={dirOf(p.file.path)}><span class="path-dir">{dirOf(p.file.path)}</span></Show><span class="path-base">{nameOf(p.file.path)}</span></span>
                    <Show when={p.file.from}><span class="rv-file-note">from {p.file.from}</span></Show>
                    <Show when={!p.file.from && (p.file.status === "added" || p.file.status === "deleted")}><span class="rv-file-note">{p.file.status === "added" ? "New" : "Deleted"}</span></Show>
                </button>
                <Show when={threads()}><span class="rv-file-comments" title={plural(threads(), "comment")}><MessageSquare size={12} />{threads()}</span></Show>
                <span class="stat"><Counts added={p.file.added} removed={p.file.removed} /></span>
                <Show when={p.onViewed}>
                    <label class="check gh-viewed" title="Viewed (V)"><input type="checkbox" checked={Boolean(p.file.viewed)} onChange={(e) => p.onViewed!(e.currentTarget.checked)} /><span class="check-box"><Check size={11} /></span><span class="check-label">{p.file.changed ? "Changed since" : "Viewed"}</span></label>
                </Show>
            </div>
            <Show when={!p.closed}>
                <div class="rf-in"><Show when={near()} fallback={<div class="rf-ph" />}><DiffView diff={diff()} split={reviewSplit() && p.file.status !== "added" && p.file.status !== "deleted"} windowed comments={comments} /></Show><Show when={diff().note && diff().hunks.length}><div class="diff-note">{diff().note}</div></Show></div>
            </Show>
        </section>
    );
}

export function LayoutPick() {
    return (
        <div class="segmented segmented-sm rv-layout" role="radiogroup" aria-label="Diff layout">
            <button class="segmented-item" role="radio" aria-checked={!reviewSplit()} aria-label="Unified" title="Unified" onClick={() => setReviewSplit(false)}><Rows2 size={14} /></button>
            <button class="segmented-item" role="radio" aria-checked={reviewSplit()} aria-label="Side by side" title="Side by side" onClick={() => setReviewSplit(true)}><Columns2 size={14} /></button>
        </div>
    );
}

/** The files as this pull request has them now, read when first needed and again when it has new commits or another base; their marks, whenever they're come back to. */
const moved = (f: GhFiles, pull: GhPull) => f.headOid !== pull.headOid || f.base !== pull.base;
export function useFiles(place: () => Place, pull: () => GhPull) {
    const files = createMemo(() => filesEntry(place(), pull().number));
    const marks = () => void freshMarks(place(), pull().number);
    createEffect(on(files, (f) => { if (!f.data || moved(f.data, untrack(pull))) void f.load(); else untrack(marks); }));
    const back = () => { if (!document.hidden) marks(); };
    onMount(() => window.addEventListener("focus", back));
    onCleanup(() => window.removeEventListener("focus", back));
    return files;
}

export function Files(p: { place: Place; pull: GhPull; /** A file (and thread) to open on. */ at?: string }) {
    const files = useFiles(() => p.place, () => p.pull);
    const all = () => files().data?.files ?? [];
    const by = createMemo(() => new Map(all().map((f) => [f.path, f])));
    const tree = createMemo(() => fileTree(all()));
    const order = createMemo(() => tree().flatMap((r) => (r.kind === "file" ? [r.key] : [])));
    const [q, setQ] = createSignal("");
    const rows = createMemo(() => {
        const w = q().trim().toLowerCase();
        return w ? tree().filter((r) => r.kind === "file" && r.key.toLowerCase().includes(w)).map((r) => ({ ...r, depth: 0 })) : tree();
    });
    /** Opened or folded by hand; the rest: folded once viewed. */
    const [folds, setFolds] = createSignal<ReadonlyMap<string, boolean>>(new Map());
    const closed = (path: string) => folds().get(path) ?? Boolean(by().get(path)?.viewed);
    const fold = (path: string, on: boolean) => setFolds((m) => new Map(m).set(path, on));
    const viewed = () => all().filter((f) => f.viewed).length;
    const [here, setHere] = createSignal<string>();
    let scroller: HTMLDivElement | undefined;
    const cards = new Map<string, HTMLElement>();
    const go = (path: string) => {
        fold(path, false);
        setHere(path);
        cards.get(path)?.scrollIntoView({ block: "start" });
    };
    const view = (path: string, on: boolean) => {
        const back = !on;
        const show = (v: boolean) => files().set((d) => { const f = d.files.find((x) => x.path === path); if (f) (v ? (f.viewed = true) : delete f.viewed), delete f.changed; });
        const top = cards.get(path);
        show(on);
        fold(path, on);
        // Folded above the view, the next file comes up under the pointer.
        if (on && top && scroller && top.offsetTop < scroller.scrollTop) scroller.scrollTop = top.offsetTop - 14;
        act(p.place, p.pull.number, { do: "viewed", path, viewed: on, head: files().data!.headOid }, { still: true }).catch((e) => (show(back), fold(path, back), again(e, p.place, p.pull.number)));
    };
    let frame = 0;
    onCleanup(() => cancelAnimationFrame(frame));
    const track = () => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            const top = (scroller?.scrollTop ?? 0) + 24;
            let at: string | undefined;
            for (const path of order()) if ((cards.get(path)?.offsetTop ?? Infinity) <= top) at = path;
            setHere(at ?? order()[0]);
        });
    };
    const keys = (e: KeyboardEvent) => {
        if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest("input, textarea")) return;
        const i = order().indexOf(here() ?? "");
        if (e.key === "j" || e.key === "k") {
            const next = order()[Math.max(0, i + (e.key === "j" ? 1 : -1))];
            if (next) (e.preventDefault(), go(next));
        } else if (e.key === "v" && here()) (e.preventDefault(), view(here()!, !by().get(here()!)?.viewed));
    };
    onMount(() => {
        document.addEventListener("keydown", keys);
        onCleanup(() => document.removeEventListener("keydown", keys));
    });
    createEffect(on(() => [p.at, all().length] as const, ([at, n]) => { if (at && n) requestAnimationFrame(() => go(at)); else if (n && !here()) setHere(order()[0]); }));
    const stale = () => files().data && !files().loading && moved(files().data!, p.pull);
    return (
        <div class="gh-files rv">
            <Show when={files().data} fallback={<Show when={files().error} fallback={<div class="gh-files-wait"><Waiting rows={8} /></div>}>{(e) => <Trouble place={p.place} error={e()} retry={() => void files().load()} />}</Show>}>
                <aside class="gh-tree">
                    <div class="gh-tree-head">
                        <div class="gh-progress" role="progressbar" aria-label="Files viewed" aria-valuemin={0} aria-valuemax={all().length} aria-valuenow={viewed()}><i style={{ width: `${all().length ? (viewed() / all().length) * 100 : 0}%` }} /></div>
                        <span class="gh-tree-count">{viewed()} of {all().length} viewed</span><span class="grow" /><LayoutPick />
                    </div>
                    <Show when={all().length > 12}><label class="gh-tree-find"><Search size={12} /><input value={q()} placeholder="Find a file" aria-label="Find a file" spellcheck={false} onInput={(e) => setQ(e.currentTarget.value)} /></label></Show>
                    <nav class="gh-tree-rows" aria-label="Files">
                        <For each={rows()}>{(r) => (
                            <Show when={r.file} fallback={<div class="gh-tree-dir" style={{ "--d": r.depth }}><span class="truncate">{r.name}</span></div>}>
                                <div class="gh-tree-file" style={{ "--d": r.depth }} data-here={here() === r.key || undefined} data-viewed={by().get(r.key)?.viewed || undefined}>
                                    <button class="gh-tick" role="checkbox" aria-checked={Boolean(by().get(r.key)?.viewed)} aria-label={`${r.name} viewed`} title={by().get(r.key)?.changed ? "Changed since you viewed it" : "Viewed"} data-changed={by().get(r.key)?.changed || undefined} onClick={() => view(r.key, !by().get(r.key)?.viewed)}><Check size={10} /></button>
                                    <button class="gh-tree-name" title={r.key} onClick={() => go(r.key)}><span class="truncate" data-status={r.file!.status}>{q() ? r.key : r.name}</span><span class="stat"><Counts added={r.file!.added} removed={r.file!.removed} /></span></button>
                                </div>
                            </Show>
                        )}</For>
                    </nav>
                </aside>
                <div class="gh-diffs" ref={scroller} onScroll={track}>
                    <Show when={stale()}><div class="note" data-tone="accent" role="status"><span class="note-body">{files().data!.headOid !== p.pull.headOid ? "New commits were pushed" : `It merges into ${p.pull.base} now`}</span><button class="link-btn" onClick={() => void files().load()}>Show them</button></div></Show>
                    <Show when={files().error}>{(e) => <div class="note" data-tone="amber" role="status"><span class="note-body">{e().text}</span><button class="link-btn" onClick={() => void files().load()}>Try again</button></div>}</Show>
                    <For each={order()}>{(path) => <Show when={by().get(path)}>{(f) => <FileCard place={p.place} pull={p.pull} file={f()} head={files().data!.headOid} closed={closed(path)} onToggle={() => fold(path, !closed(path))} onViewed={(on) => view(path, on)} scroller={() => scroller} ref={(el) => (cards.set(path, el), onCleanup(() => cards.delete(path)))} />}</Show>}</For>
                    <MoreFiles of={files().data} url={p.pull.url} />
                </div>
            </Show>
        </div>
    );
}

/** Files past what's read here. */
export const MoreFiles = (p: { of?: GhFiles; url: string }) => <Show when={p.of?.more}><p class="rv-more">{plural(p.of!.more, "more file")} <button class="link-btn" onClick={() => void openExternal(`${p.url}/files`)}>on GitHub</button></p></Show>;

type Verdict = "comment" | "approve" | "changes";
/** Ends a review: its verdict, a word, and the comments waiting. */
export function FinishReview(p: { place: Place; pull: GhPull }) {
    const [verdict, setVerdict] = createSignal<Verdict>("comment");
    const [busy, setBusy] = createSignal(false);
    const drafts = () => waitingFor(p.place, p.pull);
    const body = () => reviewBody(p.place, p.pull);
    const files = () => filesEntry(p.place, p.pull.number);
    const parts = () => reviewParts(drafts(), files().data?.files ?? [], body());
    const ready = () => verdict() === "approve" || Boolean(parts().body || parts().comments.length);
    const send = async (close: () => void) => {
        // Which lines the comments are on is known from the files: without them they'd all go in the text. Not waited for
        // here: what's sent is what was on screen as this was pressed.
        if (drafts().length && !files().data) {
            toast(files().error?.text ?? "Still reading the files", files().error ? "error" : "info");
            return void files().load();
        }
        setBusy(true);
        const said = verdict();
        const [of, head] = [asOf(p.pull), p.pull.headOid];
        try {
            // The files and the page can be of two commits (either is read by itself): one of them hasn't been looked at.
            if (files().data && files().data!.headOid !== head) {
                void files().load();
                void pullEntry(p.place, p.pull.number).load();
                return void toast("New commits were pushed since you looked. Check them, then try again.", "error");
            }
            const { comments, body: all } = parts();
            const [sent, words] = [drafts(), body()];
            const repo = p.pull.about.repo;
            // Answered: no longer waited for. GitHub says they still are for up to a second.
            const show = (d: GhPull) => {
                // The folder moved to another repository meanwhile: this number is another's there.
                if (d.about.repo !== repo) return;
                const me = d.about.me;
                const r = d.reviewers.find((x) => x.login.toLowerCase() === me.toLowerCase());
                const state = said === "approve" ? "approved" : said === "changes" ? "changes" : (r?.state ?? "commented");
                if (r) (delete r.asked, (r.state = state));
                else if (!d.mine) d.reviewers.push({ login: me, state });
            };
            await act(p.place, p.pull.number, { do: "review", verdict: said, body: all, head, comments }, { quiet: true, show, settles: 1500 });
            clearReview(p.place, of, sent, words);
            setVerdict("comment");
            close();
            toast(said === "approve" ? "Approved" : "Review sent", "success");
        } catch (e) {
            again(e, p.place, p.pull.number);
            toast(failureOf(e).text, "error");
        } finally {
            setBusy(false);
        }
    };
    const OPTIONS: { value: Verdict; label: string }[] = [{ value: "comment", label: "Comment" }, { value: "approve", label: "Approve" }, { value: "changes", label: "Ask for changes" }];
    const trigger = (): JSX.Element => <>{drafts().length ? "Finish review" : "Review"}<Show when={drafts().length}><span class="gh-count">{drafts().length}</span></Show></>;
    return (
        <Drop label="Review" class={`btn btn-sm ${drafts().length ? "btn-primary" : ""}`} dialog width={400} trigger={trigger()}>
            {(close) => (
                <div class="gh-finish">
                    <Show when={!p.pull.mine}>
                        <div class="gh-verdicts" role="radiogroup" aria-label="Verdict"><For each={OPTIONS}>{(o) => <button type="button" role="radio" aria-checked={verdict() === o.value} data-verdict={o.value} onClick={() => setVerdict(o.value)}>{o.label}</button>}</For></div>
                    </Show>
                    <Writer value={body()} onInput={(v) => setReviewBody(p.place, p.pull, v)} placeholder={drafts().length ? "Say something about it all (optional)" : "What do you think?"} submit={verdict() === "approve" ? "Approve" : verdict() === "changes" ? "Ask for changes" : "Send review"} rows={4} autofocus ready={ready()} busy={busy()} onSubmit={() => ready() && void send(close)} />
                    <Show when={drafts().length && files().data}><p class="gh-dim gh-finish-note">With {plural(parts().comments.length, "comment")} on lines<Show when={parts().moved}>. {plural(parts().moved, "comment")} on changed lines {parts().moved === 1 ? "goes" : "go"} in the text</Show></p></Show>
                </div>
            )}
        </Drop>
    );
}
