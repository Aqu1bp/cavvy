// A pull request's Files: its changes as Changes draws them (the same stacked files, diff viewer, hidden lines and
// windowing: components/ReviewPane.tsx's FileCard), with what a review adds. A list of the files to jump through,
// each with its counts, its comments and whether you've viewed it (GitHub's own record); which changes to show
// (all, since your review, one commit); and comments on lines, added to your pending review or posted at once.
// The diff stays on the version it was read at: new commits are said, and shown when asked for.

import { batch, createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import { ArrowLeft, ArrowRight, Check, ChevronDown, MessageSquare, MessageSquarePlus, PanelLeft, RefreshCw } from "lucide-solid";
import type { DiffLine, GhDiffRange, GhDiffSide, GhPrCommit, GhPrFile, GhThread, GhViewedState } from "@shared/protocol";
import { FileCard, SplitToggle, WhitespaceToggle, createStack } from "../ReviewPane";
import { Counts, type DiffComments } from "../blocks/DiffView";
import { Menu } from "../ui/Menu";
import { Spinner } from "../ui/bits";
import { copyText, openExternal } from "../../lib/platform";
import { plural } from "../../lib/format";
import { dirOf, nameOf } from "../../lib/inspector";
import { spotTop } from "../../lib/github-format";
import { findLines, pickedOf, inDiff, placeByLine, placedComments, placedId, placeOlder, samePlaces, spotOf, threadCounts, type LocalDraft, type Picked } from "../../lib/github-drafts";
import type { ReviewComment } from "../../lib/review-comments";
import { prefs } from "../../state/prefs";
import { reviewSplit } from "../../state/ui";
import { toast } from "../../state/app";
import { askTrust, draftText, failureOf, gh, keyOf, noteMergeBase, prCommits, prDiff, prOf, setViewed, type Failure } from "../../state/github";
import { Body, Refused, When, Writer } from "./bits";
import { usePr, type PrView } from "./context";
import { ThreadCard } from "./Conversation";
import { pageKeys } from "./keys";
import "../../styles/review.css";

/** Diff lines in the list's own reply; files past them come without their hunks, fetched as they near the view. */
const FIRST_LINES = 2500;
/** A box that takes typing: its keys are its own. */
const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** A file with more changed lines than this isn't drawn until asked for. */
export const LARGE_DIFF = 20_000;
const FIRST_CARDS = 6;
const MORE_CARDS = 16;

/** Comments sent and not yet answered for, or refused, by pull request: kept while the page is open, whatever tab shows. */
const [locals, setLocals] = createStore<Record<string, LocalDraft[]>>({});
let localId = 0;
/**
 * The lines each file's open comment box is on, by pull request: kept when the box goes with the lines it was on
 * (Show changes, another tab), so it opens on them again, or what was typed is shown to be placed again.
 */
const [boxes, setBoxes] = createStore<Record<string, Record<string, { picked: Picked; number?: number } | undefined>>>({});
/** Comments GitHub refused whose lines aren't in the version on screen, by pull request and file: each waits, on its own, to be placed again. */
const [waiting, setWaiting] = createStore<Record<string, Record<string, string[]>>>({});
export const localDrafts = (key: string): readonly LocalDraft[] => locals[key] ?? [];

/** Sends a comment (again): it shows where it was written with Saving…, and stays there with the reason if GitHub refuses. */
function sendLocal(view: PrView, key: string, head: string, d: Omit<LocalDraft, "id" | "status" | "error" | "stale" | "head"> & { id?: string }) {
    const id = d.id ?? `${++localId}`;
    const draft: LocalDraft = { ...d, id, head, status: "saving", error: undefined, stale: undefined };
    setLocals(key, (list) => [...(list ?? []).filter((x) => x.id !== id), draft]);
    const { path, subject, line, side, startLine, startSide, body, now } = draft;
    // Posted at once on its own, or added to the review (which is started if there's none).
    void view.act({ kind: now ? "lineComment" : "draft", path, subject, body, head, ...(line !== undefined ? { line, side } : {}), ...(startLine !== undefined ? { startLine, startSide } : {}) }).then(
        () => setLocals(key, (list) => (list ?? []).filter((x) => x.id !== id)),
        (e) => setLocals(key, (x) => x.id === id, { status: "failed", error: failureOf(e).message, stale: failureOf(e).code === "stale" }),
    );
}
const dropLocal = (key: string, id: string) => setLocals(key, (list) => (list ?? []).filter((x) => x.id !== id));

/** A comment being saved, or one GitHub refused: in its box again, with the reason. */
function LocalCard(p: { d: LocalDraft; pending: boolean; onRetry: (body: string, now: boolean) => void; onDiscard: () => void }) {
    const view = usePr();
    return (
        <Show
            when={p.d.status === "failed"}
            fallback={
                <article class="gh-comment gh-local" aria-busy="true">
                    <header class="gh-comment-head">
                        <span class="gh-who">{view.pr().viewer.login}</span>
                        <span class="tag">Saving…</span>
                    </header>
                    <Body text={p.d.body} />
                </article>
            }
        >
            <div class="gh-local-failed">
                <Refused message={p.d.error}>
                    {/* Written against a version new commits replaced: the latest is shown, and it's sent from there. */}
                    <Show when={p.d.stale}>
                        <button class="link-btn" onClick={() => view.showChanges()}>
                            Show changes
                        </button>
                    </Show>
                </Refused>
                <Writer
                    id={`local:${p.d.id}`}
                    label="Your comment"
                    initial={p.d.body}
                    onCancel={p.onDiscard}
                    buttons={[
                        ...(p.pending ? [] : [{ label: "Comment now", primary: p.d.now, run: (t: string) => p.onRetry(t, true) }]),
                        { label: "Add to review", primary: !p.d.now || p.pending, run: (t: string) => p.onRetry(t, false) },
                    ]}
                />
            </div>
        </Show>
    );
}

/** A comment typed and not sent, with no lines to be on: its text, kept in sight until it's placed again or discarded. */
function Unplaced(p: { text: string; path?: string; onDiscard: () => void }) {
    return (
        <div class="gh-file-talk gh-unplaced" role="status">
            <Refused message={p.path ? `Not sent. ${nameOf(p.path)} isn't in these changes now.` : "Not sent. Pick its lines again."}>
                <button class="link-btn" onClick={p.onDiscard}>
                    Discard
                </button>
            </Refused>
            <Body text={p.text} />
        </div>
    );
}

/** The box for a new comment: Add to review (it waits in your review) or, with no review in progress, Comment now. */
function DraftBox(p: { id: string; label: string; pending: boolean; onSend: (body: string, now: boolean) => void; onCancel: () => void }) {
    return (
        <Writer
            id={p.id}
            label={`Comment on ${p.label}`}
            placeholder="Leave a comment"
            autofocus
            onCancel={p.onCancel}
            note={<span class="gh-draft-lines">{p.label[0]!.toUpperCase() + p.label.slice(1)}</span>}
            buttons={[
                // GitHub posts a single comment only while no review of yours is pending.
                ...(p.pending ? [] : [{ label: "Comment now", title: "Posted at once, on its own", run: (t: string) => p.onSend(t, true) }]),
                { label: "Add to review", primary: true, title: "Waits in your review until you submit it", run: (t: string) => p.onSend(t, false) },
            ]}
        />
    );
}

/** Which changes: all of them, those since your review, or one commit. */
function RangeMenu(p: { range: GhDiffRange; onPick: (r: GhDiffRange) => void; reviewed?: string; gone: boolean; number: number }) {
    let anchor: HTMLButtonElement | undefined;
    const [open, setOpen] = createSignal(false);
    const [commits] = createResource(open, async (): Promise<{ list: GhPrCommit[]; error?: string }> => {
        try {
            return { list: (await prCommits(p.number)).slice().reverse() };
        } catch (e) {
            return { list: [], error: failureOf(e).message };
        }
    });
    const label = () => {
        const r = p.range;
        if (r.kind === "all") return "All changes";
        if (r.kind === "since") return "Since your review";
        return commits()?.list.find((c) => c.sha === r.sha)?.subject ?? r.sha.slice(0, 7);
    };
    const pick = (r: GhDiffRange) => {
        setOpen(false);
        p.onPick(r);
    };
    const Radio = (r: { on: boolean; disabled?: string; onPick: () => void; children: JSX.Element }) => (
        <button class="menu-item menu-item-two" role="menuitemradio" aria-checked={r.on} aria-disabled={r.disabled ? "true" : undefined} onClick={() => !r.disabled && r.onPick()}>
            <span class="menu-check">
                <Show when={r.on}>
                    <Check size={14} />
                </Show>
            </span>
            {r.children}
        </button>
    );
    return (
        <>
            <button ref={anchor} class="select rv-view" aria-haspopup="menu" aria-expanded={open()} aria-label={`Which changes: ${label()}`} title="Which changes" onClick={() => setOpen(!open())}>
                <span class="select-value">{label()}</span>
                <ChevronDown size={13} class="select-caret" />
            </button>
            <Menu label="Which changes" class="menu-wide menu-scroll" open={open()} anchor={() => anchor} onClose={() => setOpen(false)} placement="bottom" align="start" width={344} maxHeight={560}>
                <Radio on={p.range.kind === "all"} onPick={() => pick({ kind: "all" })}>
                    <span class="menu-item-text">
                        <span class="menu-item-name">All changes</span>
                        <span class="menu-item-sub">Everything the pull request changes</span>
                    </span>
                </Radio>
                <Show when={p.reviewed}>
                    <Radio on={p.range.kind === "since"} disabled={p.gone ? "That version is gone" : undefined} onPick={() => pick({ kind: "since", sha: p.reviewed! })}>
                        <span class="menu-item-text">
                            <span class="menu-item-name">Since your review</span>
                            <span class="menu-item-sub">{p.gone ? "That version is gone" : "What changed after you last reviewed"}</span>
                        </span>
                    </Radio>
                </Show>
                <div class="menu-sep" />
                <div class="menu-label">One commit</div>
                <Show when={commits()} fallback={<div class="menu-note">Loading commits…</div>}>
                    <Show when={!commits()!.error} fallback={<div class="menu-note">{commits()!.error}</div>}>
                        <For each={commits()!.list} fallback={<div class="menu-note">No commits.</div>}>
                            {(c) => (
                                <Radio on={p.range.kind === "commit" && p.range.sha === c.sha} onPick={() => pick({ kind: "commit", sha: c.sha })}>
                                    <span class="menu-item-text">
                                        <span class="menu-item-name">{c.subject}</span>
                                        <span class="menu-item-sub">
                                            <span class="mono">{c.sha.slice(0, 7)}</span> · {c.author}
                                        </span>
                                    </span>
                                </Radio>
                            )}
                        </For>
                    </Show>
                </Show>
            </Menu>
        </>
    );
}

export interface FileJump {
    path: string;
    line?: number;
    /** The last line of a range gone to (a guide's stop). */
    end?: number;
    side?: GhDiffSide;
    /** Bumped for each request, so the same place asked for twice is gone to twice. */
    n: number;
}

export function Files(p: {
    /** A file (and its lines) to show: a thread's place, a guide's stop. */
    jump?: FileJump;
    /** The guide's stop Files is on: "Stop 3 of 8", with ← and →. */
    tour?: { at: number; of: number; title: string };
    onTour?: (step: 1 | -1) => void;
    onEndTour?: () => void;
}) {
    const view = usePr();
    const pr = view.pr;
    const key = keyOf(pr().repo, view.number);
    const pending = () => pr().pendingReview;
    /** The version on screen: the head as the window last showed it. New commits are said, and shown when asked for. */
    const head = () => prOf(view.number)?.seen?.head ?? pr().head.sha;
    const [range, setRange] = createSignal<GhDiffRange>({ kind: "all" });
    const [sinceGone, setSinceGone] = createSignal(false);
    const [again, setAgain] = createSignal(0);

    /** Orders the marks set here and the reads begun: each takes the next number (a clock can give two the same). */
    let turn = 0;
    type Got = { data?: Awaited<ReturnType<typeof prDiff>>; error?: Failure; of: string; asked: { head: string; base: string; all: boolean; range: GhDiffRange; ws: boolean; at: number } };
    const [got] = createResource(
        () => ({ head: head(), base: pr().base.ref, range: range(), ws: prefs.reviewIgnoreWhitespace, n: again() }),
        async (a): Promise<Got> => {
            const of = JSON.stringify([a.head, a.base, a.range, a.ws]);
            const asked = { head: a.head, base: a.base, all: a.range.kind === "all", range: a.range, ws: a.ws, at: ++turn };
            try {
                return { of, asked, data: await prDiff(view.number, { head: a.head, range: a.range, lines: FIRST_LINES, whole: true, ...(a.ws ? { ignoreWhitespace: true } : {}) }) };
            } catch (e) {
                const error = failureOf(e);
                // The version you last reviewed can't be had any more (a force push since): the item greys.
                if (a.range.kind === "since" && (error.code === "stale" || error.code === "not_found")) {
                    batch(() => {
                        setSinceGone(true);
                        setRange({ kind: "all" });
                    });
                    toast(error.message.replace(/\.$/, ""), "warn");
                }
                return { of, asked, error };
            }
        },
    );
    // The whole diff's base is the merge base, which a guide is written against: taken from the diff that's shown
    // (an answer for a base branch it was since moved off is never that), with the branch it was asked for.
    createEffect(() => {
        const g = got();
        if (g?.data && g.asked.all && g.data.source === "local") noteMergeBase(view.number, g.asked.head, g.asked.base, g.data.base);
    });
    const diff = () => got.latest?.data;
    const error = () => (got.loading ? undefined : got.latest?.error);
    const files = (): GhPrFile[] => diff()?.files ?? [];
    const fileKey = (f: GhPrFile) => f.pathToken ?? f.path;

    // ---- Viewed: GitHub's own record, shown at once and put back if GitHub refuses.
    const [marks, setMarks] = createSignal<Record<string, GhViewedState>>({});
    const viewedOf = (f: GhPrFile): GhViewedState => marks()[f.path] ?? f.viewed;
    const viewedCount = () => files().filter((f) => viewedOf(f) === "viewed").length;
    const [closed, setClosed] = createSignal<ReadonlySet<string>>(new Set());
    const setFold = (ks: readonly string[], fold: boolean) =>
        setClosed((old) => {
            const next = new Set(old);
            for (const k of ks) fold ? next.add(k) : next.delete(k);
            return next;
        });
    /** When (in that order) each file's mark was last set here, and how many of its changes are still being saved. */
    const marked = new Map<string, number>();
    const saving = new Map<string, number>();
    /** Counts each file's folds and unfolds done by hand (its header), by its key. */
    const byHand = new Map<string, number>();
    const mark = (f: GhPrFile, viewed: boolean) => {
        const was = viewedOf(f);
        const k = fileKey(f);
        const folded = closed().has(k);
        const hand = byHand.get(k);
        const put = (to: GhViewedState) => (marked.set(f.path, ++turn), setMarks((m) => ({ ...m, [f.path]: to })));
        // What it was before this change, to go back to if GitHub refuses: a mark set here earlier, as old as it
        // was (a read since may have GitHub's newer word), or none (the diff's own).
        const before = f.path in marks() ? { to: was, at: marked.get(f.path) ?? 0 } : undefined;
        put(viewed ? "viewed" : "unviewed");
        // Viewed folds it away; not viewed after all, it's open again.
        setFold([k], viewed);
        saving.set(f.path, (saving.get(f.path) ?? 0) + 1);
        void setViewed(view.number, f.path, viewed).finally(() => saving.set(f.path, saving.get(f.path)! - 1)).then(
            (now) => put(now),
            (e) => {
                // (An earlier mark only if no read has begun since it was set: one that has says what GitHub holds.)
                if (before && before.at >= (got.latest?.asked.at ?? 0)) (marked.set(f.path, before.at), setMarks((m) => ({ ...m, [f.path]: before.to })));
                else (marked.delete(f.path), setMarks(({ [f.path]: _, ...rest }) => rest));
                // Refused: folded or open as it was, unless it was folded or opened by hand meanwhile.
                if (hand === byHand.get(k)) setFold([k], folded);
                toast(failureOf(e).message, "error");
            },
        );
    };

    // ---- The stack
    const stack = createStack();
    let scroller!: HTMLDivElement;
    let section!: HTMLElement;
    let listEl!: HTMLDivElement;
    onMount(() => stack.attach(scroller, listEl));
    // Scrolled by hand (the wheel, a touch, the keys that scroll, the scrollbar): the list follows the view again,
    // and a place still being gone to is left.
    onMount(() => {
        const byHand = () => void ((wentTo = undefined), going++);
        // (Tab too, from the file list as well: the focus it moves brings its file into view. Not the keys of a box
        // being typed in: they scroll nothing.)
        const keys = (e: KeyboardEvent) => (e.key === "Tab" || (scroller.contains(e.target as Node) && !typing(e.target) && /^(Arrow(Up|Down)|Page(Up|Down)|Home|End| )$/.test(e.key))) && byHand();
        const bar = (e: PointerEvent) => e.target === scroller && byHand();
        scroller.addEventListener("wheel", byHand, { passive: true });
        scroller.addEventListener("touchmove", byHand, { passive: true });
        section.addEventListener("keydown", keys);
        scroller.addEventListener("pointerdown", bar);
        onCleanup(() => {
            scroller.removeEventListener("wheel", byHand);
            scroller.removeEventListener("touchmove", byHand);
            section.removeEventListener("keydown", keys);
            scroller.removeEventListener("pointerdown", bar);
        });
    });
    onCleanup(() => stack.detach());
    const sameKeys = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k, i) => k === b[i]);
    const keys = createMemo(() => files().map(fileKey), [], { equals: sameKeys });
    const byKey = createMemo(() => new Map(files().map((f) => [fileKey(f), f] as const)));
    const [made, setMade] = createSignal(0);
    createEffect(on(() => keys().length > 0 && made() === 0, (start) => start && setMade(FIRST_CARDS)));
    createEffect(() => {
        const m = made();
        if (!m || m >= keys().length) return;
        const f = requestAnimationFrame(() => setMade(m + MORE_CARDS));
        onCleanup(() => cancelAnimationFrame(f));
    });
    const madeKeys = createMemo<readonly string[]>(
        (was) => {
            const kept = new Set(was);
            return keys().filter((k, i) => i < made() || kept.has(k));
        },
        [],
        { equals: sameKeys },
    );
    const [flash, setFlash] = createSignal<{ k: string; n: number }>();
    /** The line being gone to: its file's diff draws it wherever the view is, so it's there to scroll to. */
    const [spot, setSpot] = createSignal<{ k: string; side: GhDiffSide; line: number; end?: number }>();
    const [current, setCurrent] = createSignal<string>();
    /**
     * The file last gone to (a guide's stop, J and K, a thread's or the list's link), until the view is scrolled by
     * hand: the list marks it, not the file at the view's top. A file near the end can't reach the top, and a line
     * brought to the middle leaves the file before it there; the scrolling that goes to it says nothing of either.
     */
    let wentTo: string | undefined;
    /** Counts the goings-to, and the diffs drawn: one still on its way when the next begins stops. */
    let going = 0;
    onCleanup(() => void going++);
    /** The file at the top of the view: the list marks it, and J, K and V start from it. */
    const noteCurrent = () => {
        if (wentTo !== undefined) return;
        const path = stack.top()?.getAttribute("aria-label");
        const f = path ? files().find((x) => x.path === path) : undefined;
        setCurrent(f ? fileKey(f) : keys()[0]);
    };
    let scrollFrame = 0;
    const onScroll = () => {
        if (!scrollFrame) scrollFrame = requestAnimationFrame(() => ((scrollFrame = 0), noteCurrent()));
    };
    onCleanup(() => cancelAnimationFrame(scrollFrame));

    /** A line of a drawn file, by its side and number. */
    const rowOf = (card: HTMLElement, side: GhDiffSide, line: number): HTMLElement | undefined => {
        for (const row of card.querySelectorAll<HTMLElement>(".dl:not(.sep), .sl:not(.sep)")) {
            const cells = row.querySelectorAll<HTMLElement>(".ln");
            const cell = row.classList.contains("sl") ? (side === "old" ? cells[0] : cells[1]) : cells.length > 1 ? (side === "old" ? cells[0] : cells[1]) : cells[0];
            if (cell?.textContent === String(line) && (cells.length > 1 || side === "new" || row.classList.contains("del"))) return row;
        }
        return undefined;
    };
    const jumpTo = (k: string, smooth: boolean, at?: { line?: number; end?: number; side?: GhDiffSide }) => {
        setFold([k], false);
        const i = keys().indexOf(k);
        if (i < 0) return;
        wentTo = k;
        setCurrent(k);
        setSpot(at?.line === undefined ? undefined : { k, side: at.side ?? "new", line: at.line, end: at.end });
        if (i >= made()) setMade(i + 1);
        // (Still waiting for its lines when another place is gone to, or another diff is drawn: it gives up.)
        const mine = ++going;
        let tries = 0;
        let there = false;
        let still = 0;
        let last = NaN;
        let quiet = 0;
        let tall = 0;
        let calm = 0;
        let flashed = false;
        const go = () => {
            if (mine !== going) return;
            const el = stack.card(k);
            // (A long list's cards take a few frames to be made.)
            if (!el) return void (++tries < 120 && requestAnimationFrame(go));
            // To its file first, once: its lines may never be drawn (a large diff waits to be asked for).
            if (!there) {
                there = true;
                stack.scrollTo(el, smooth);
                setFlash((f) => ({ k, n: (f?.n ?? 0) + 1 }));
                setCurrent(k);
                // The keys that scroll (Page Down, Space) are the diff's from here; a box being typed in keeps them.
                const on = document.activeElement;
                if (!scroller.contains(on) && !typing(on)) scroller.focus({ preventScroll: true });
            }
            if (at?.line === undefined) {
                // Its header kept at the top until the view has stayed put: a file on the way that got its lines while
                // the view glided there has moved it. (Not while it's still gliding.)
                quiet = scroller.scrollTop === last ? quiet + 1 : 0;
                if (quiet >= 3) stack.scrollTo(el, false);
                last = scroller.scrollTop;
                return void (quiet < 15 && ++tries < 240 && requestAnimationFrame(go));
            }
            // Its line, once the file's diff is drawn (it's fetched and drawn as it nears the view); for a line past
            // where a long file's diff is cut short, the note that says so.
            const row = rowOf(el, at.side ?? "new", at.line);
            const to = row ?? el.querySelector<HTMLElement>(".diff-note[data-spot]");
            if (!to) {
                // Kept at its file meanwhile: files over it that get their lines now push it screens away, where it's
                // put away again and its lines never come.
                still = calm = 0;
                stack.scrollTo(el, false);
                return void (++tries < 240 && requestAnimationFrame(go));
            }
            // Not before the page has stopped growing and shrinking for two frames: a diff just drawn hasn't measured
            // its lines yet, and a place worked out from its guesses can be screens off, past the file's end.
            if (calm < 2) {
                calm = scroller.scrollHeight === tall ? calm + 1 : 0;
                tall = scroller.scrollHeight;
                if (calm < 2) return void (++tries < 240 && requestAnimationFrame(go));
            }
            // To its place (a line in the middle; a range as spotTop has it, measured as it's drawn: its first and
            // last lines are both there), and again until it stays there: the lines drawn around it come in at their
            // own heights, where there were guesses.
            const was = scroller.scrollTop;
            const view = scroller.getBoundingClientRect();
            const box = to.getBoundingClientRect();
            const endRow = row && at.end !== undefined && at.end !== at.line ? rowOf(el, at.side ?? "new", at.end) : undefined;
            const span = Math.max(box.height, (endRow ?? to).getBoundingClientRect().bottom - box.top);
            const head = el.firstElementChild instanceof HTMLElement ? el.firstElementChild.offsetHeight : 0;
            const next = scroller.scrollTop + box.top - view.top - spotTop(view.height, span, box.height, head);
            // (A range longer than the view from the file's first lines: its header at the top, not the end of the file before it.)
            scroller.scrollTop = span > view.height - head ? Math.max(next, el.offsetTop) : next;
            still = Math.abs(scroller.scrollTop - was) < 1 ? still + 1 : 0;
            if (row && !flashed) {
                flashed = true;
                row.classList.remove("gh-spot");
                void row.offsetWidth;
                row.classList.add("gh-spot");
            }
            if (still < 12 && ++tries < 240) requestAnimationFrame(go);
            // (There: its row needn't stay drawn once the view has left it.)
            else setSpot(undefined);
        };
        requestAnimationFrame(go);
    };

    // Another diff (another version, another range): its own viewed marks; what you viewed starts folded.
    // And then the place asked for (a thread's file, a guide's stop), once the files are listed: after the folding,
    // in one pass, so a file gone to isn't folded again for being viewed.
    let jumped: number | undefined;
    createEffect(
        on([() => got.latest?.of, () => p.jump?.n, () => keys().length > 0], ([of], was) => {
            if (!was || of !== was[0]) {
                // (The list marks the file at the view's top again, once this diff's files are drawn, unless a place is gone to below.)
                wentTo = undefined;
                going++;
                setSpot(undefined);
                onScroll();
                setMarks({});
                setClosed(new Set(files().filter((f) => f.viewed === "viewed").map(fileKey)));
                setMade(0);
            }
            const j = p.jump;
            if (!j || j.n === jumped || !keys().length) return;
            jumped = j.n;
            const f = files().find((x) => x.path === j.path);
            if (f) jumpTo(fileKey(f), false, { line: j.line, end: j.end, side: j.side });
            else toast(`${nameOf(j.path)} isn't in these changes`, "warn");
        }),
    );
    // Read again (R, the bar's button): the viewed marks are GitHub's as it now has them, one ticked elsewhere too.
    // But for one set here since that read began, or still being saved: the read may not have it yet.
    createEffect(on(() => got.latest, (g) => g && setMarks((m) => Object.fromEntries(Object.entries(m).filter(([path]) => saving.get(path) || (marked.get(path) ?? 0) >= g.asked.at))), { defer: true }));

    // ---- Keys: J and K move between files, V marks the one in view and goes to the next not viewed.
    const step = (by: 1 | -1) => {
        const ks = keys();
        if (!ks.length) return;
        const at = ks.indexOf(current() ?? "");
        const to = ks[Math.max(0, Math.min(ks.length - 1, (at < 0 ? (by > 0 ? -1 : ks.length) : at) + by))]!;
        jumpTo(to, true);
    };
    onMount(() => {
        // R reads the pull request (PullRequest.tsx) and, with Files on screen, its diff: the viewed marks come with it.
        const outer = pageKeys.r;
        const read = () => {
            outer?.();
            setAgain((n) => n + 1);
        };
        pageKeys.r = read;
        onCleanup(() => {
            if (pageKeys.r === read) pageKeys.r = outer;
        });
        pageKeys.j = () => (p.tour && p.onTour ? p.onTour(1) : step(1));
        pageKeys.k = () => (p.tour && p.onTour ? p.onTour(-1) : step(-1));
        pageKeys.v = () => {
            if (view.readOnly()) return;
            const ks = keys();
            const at = Math.max(0, ks.indexOf(current() ?? ks[0] ?? ""));
            const f = byKey().get(ks[at] ?? "");
            if (!f) return;
            if (viewedOf(f) !== "viewed") mark(f, true);
            const next = [...ks.slice(at + 1), ...ks.slice(0, at)].find((k) => viewedOf(byKey().get(k)!) !== "viewed" && k !== ks[at]);
            if (next) jumpTo(next, true);
        };
        onCleanup(() => {
            delete pageKeys.j;
            delete pageKeys.k;
            delete pageKeys.v;
        });
    });

    // ---- Comments
    const threads = () => pr().threads;
    const mine = () => localDrafts(key);
    const counts = createMemo(() => threadCounts(threads()));
    /**
     * Lines take comments on the whole pull request's diff: the lines GitHub's own diff has. With whitespace changes
     * hidden that still holds: what's left changed is changed in GitHub's diff too, and its context lies within the
     * same lines of it.
     */
    const commentable = () => !view.readOnly() && pr().viewer.canComment && range().kind === "all" && got.latest?.asked.all === true;
    /** The version the lines on screen are of: the diff as drawn, which trails `head()` while a newer one is read. */
    const drawnHead = () => diff()?.head ?? head();
    /** The lines on screen are an earlier version's than the newest, which the threads are numbered for. */
    const older = () => drawnHead() !== pr().head.sha;
    /** Threads the viewer couldn't place among that earlier version's lines (commentsFor's `place` says, as it draws). */
    const [lost, setLost] = createSignal<ReadonlySet<string>>(new Set());
    const lose = (id: string, is: boolean) => {
        // After the viewer's own pass over its comments, which is where this is told from (and after another
        // diff's reset below: each pass says again what it couldn't place).
        queueMicrotask(() => setLost((s) => (s.has(id) === is ? s : new Set(is ? [...s, id] : [...s].filter((x) => x !== id)))));
    };
    createEffect(on(() => got.latest?.of, () => setLost(new Set<string>()), { defer: true }));
    const send = (d: Omit<LocalDraft, "id" | "status" | "error" | "stale" | "head"> & { id?: string }) => sendLocal(view, key, drawnHead(), d);
    /**
     * A refused comment, sent again. One written on a version new commits replaced goes again only if its number
     * still names the same line here (lib/github-drafts.ts sameAnchor): else it would land on other code.
     */
    const retry = (d: LocalDraft, body: string, now: boolean) => {
        // Never to a line number of another version: `moved` put it on its lines here, or took it out of its place.
        if (d.subject === "line" && d.head !== drawnHead()) return;
        send({ ...d, body, now });
    };
    const linesOf = (path: string) => files().find((f) => f.path === path)?.hunks.flatMap((h) => h.lines) ?? [];
    const slot = (path: string) => `draft:${key}:${path}`;
    const putBox = (path: string, at: { picked: Picked; number?: number } | undefined) => {
        if (!boxes[key]) setBoxes(key, {});
        setBoxes(key, path, at);
    };
    /** The files whose comment box is drawn. */
    const [boxOpen, setBoxOpen] = createSignal<ReadonlySet<string>>(new Set());
    /** Counts what's put in a file's slot other than by typing in its box. */
    const [slotted, setSlotted] = createSignal(0);
    /** A file's comment typed and not sent, with no box open on it: shown at the file's top, to be placed again. */
    const unplaced = (path: string): string | undefined => {
        slotted();
        return boxOpen().has(path) ? undefined : draftText.get(slot(path)) || undefined;
    };
    const waitingFor = (path: string): readonly string[] => waiting[key]?.[path] ?? [];
    const setWaitingFor = (path: string, to: (list: readonly string[]) => string[]) => {
        if (!waiting[key]) setWaiting(key, {});
        setWaiting(key, path, to(waitingFor(path)));
    };
    /** Files with text not sent that the changes on screen don't have (a push took the file out of them): shown above the files. */
    const strays = createMemo(() => {
        slotted();
        if (!diff()) return [];
        const here = new Set(files().map((f) => f.path));
        const paths = new Set([...Object.keys(boxes[key] ?? {}), ...Object.keys(waiting[key] ?? {})].filter((path) => !here.has(path)));
        return [...paths].flatMap((path) => [...(draftText.get(slot(path)) ? [{ path, text: draftText.get(slot(path)), slot: true, i: 0 }] : []), ...waitingFor(path).map((text, i) => ({ path, text, slot: false, i }))]);
    });
    const dropUnplaced = (path: string) => {
        draftText.set(slot(path), "");
        putBox(path, undefined);
        setSlotted((n) => n + 1);
    };
    /**
     * Another version is on screen: a comment GitHub refused on the last one goes to its lines here, where they're
     * found reading the same; where they aren't, its text waits at the file's top to be placed again. Never to the
     * same line number, which is other code now.
     */
    let shownHead: string | undefined;
    createEffect(() => {
        const at = drawnHead();
        if (!diff() || got.loading) return;
        // Only the whole diff's lines take comments: another range (one commit) places nothing.
        if (range().kind !== "all") return;
        // Drawn for the first time (the tab opened), or another version: with no place asked for, it opens where
        // a comment is still to be sent, not at the top.
        const drawn = shownHead !== at && !(shownHead === undefined && p.jump);
        shownHead = at;
        let moved: LocalDraft | undefined;
        for (const d of untrack(mine)) {
            if (d.subject !== "line" || d.status !== "failed" || d.head === at) continue;
            // (A file whose lines aren't listed yet has none to find it on: it waits at the file's top.)
            const lines = linesOf(d.path);
            const found = findLines(d.picked, lines, d.line);
            const spot = found && spotOf(lines.slice(found.lo, found.hi + 1));
            if (spot) {
                setLocals(key, (x) => x.id === d.id, { ...spot, startLine: spot.startLine, startSide: spot.startSide, head: at, stale: false, error: undefined });
                moved ??= { ...d, ...spot };
            } else {
                const typed = draftText.get(`local:${d.id}`) || d.body;
                setWaitingFor(d.path, (list) => [...list, typed]);
                draftText.set(`local:${d.id}`, "");
                dropLocal(key, d.id);
            }
        }
        if (!drawn) return;
        const unsent = files().find((f) => draftText.get(slot(f.path)) || waitingFor(f.path).length);
        if (unsent) {
            // At its lines, where they're found (its box opens there); else at its file's top, where its text waits.
            const lines = linesOf(unsent.path);
            const box = boxes[key]?.[unsent.path];
            const found = box && findLines(box.picked, lines, box.number);
            const spot = found && spotOf(lines.slice(found.lo, found.hi + 1));
            untrack(() => jumpTo(fileKey(unsent), false, spot ? { line: spot.line, side: spot.side } : undefined));
        } else if (moved) {
            const to = files().find((f) => f.path === moved!.path);
            if (to) untrack(() => jumpTo(fileKey(to), false, { line: moved!.line, side: moved!.side }));
        }
    });
    // What's waiting to be placed is in sight: its file isn't left folded.
    createEffect(() => {
        const open = files().filter((f) => closed().has(fileKey(f)) && (unplaced(f.path) || waitingFor(f.path).length));
        if (open.length) setFold(open.map(fileKey), false);
    });
    const commentsFor = (path: string): DiffComments => {
        // The same comments in the same places keep their objects, so the viewer keeps their cards (and a reply being typed).
        const list = createMemo<ReviewComment[]>(
            (was) => {
                const old = new Map(was.map((c) => [c.id, c] as const));
                return placedComments(path, threads(), mine().filter((d) => d.head === drawnHead() || d.subject !== "line"), older()).map((c) => {
                    const o = old.get(c.id);
                    return o && samePlaces([o], [c]) ? o : c;
                });
            },
            [],
            { equals: samePlaces },
        );
        const thread = (id: string): GhThread | undefined => threads().find((t) => t.id === id);
        const local = (id: string): LocalDraft | undefined => mine().find((d) => d.id === id);
        return {
            get list() {
                return list();
            },
            add() {},
            edit() {},
            remove() {},
            // Threads are numbered for the newest version: on an older one (new commits not shown yet), a thread is
            // drawn on its own lines, wherever they are here (lib/github-drafts.ts placeOlder); one whose lines
            // aren't found is at the file's top meanwhile (`moved`, below).
            place: (c, lines) => {
                const id = placedId(c.id).thread;
                const t = id && older() ? thread(id) : undefined;
                if (!t) return placeByLine(c, lines);
                // Told of the lines the viewer has (with the hidden ones it was asked to show): what it can't
                // place is what the file's top shows.
                const at = placeOlder(t, lines);
                lose(t.id, !at);
                return at;
            },
            allows: () => commentable(),
            // (Only on lines that take comments: not in another range, whose numbers aren't the whole diff's.)
            resume: (lines) => {
                const at = boxes[key]?.[path];
                return commentable() && at && draftText.get(slot(path)) ? findLines(at.picked, lines, at.number) : undefined;
            },
            card: (c) => {
                const id = placedId(c.id);
                return (
                    <div class="gh-inline">
                        <Show when={id.thread ? thread(id.thread) : undefined}>{(t) => <ThreadCard thread={t()} inline />}</Show>
                        <Show when={id.local ? local(id.local) : undefined}>
                            {(d) => <LocalCard d={d()} pending={Boolean(pending())} onRetry={(body, now) => retry(d(), body, now)} onDiscard={() => dropLocal(key, d().id)} />}
                        </Show>
                    </div>
                );
            },
            box: (b) => {
                // Nothing being written here: a refused comment waiting to be placed is, in this box.
                const next = draftText.get(slot(path)) ? undefined : waitingFor(path)[0];
                if (next !== undefined) {
                    draftText.set(slot(path), next);
                    setWaitingFor(path, (list) => list.slice(1));
                }
                setBoxOpen((s) => new Set(s).add(path));
                onCleanup(() => setBoxOpen((s) => new Set([...s].filter((x) => x !== path))));
                // The lines it's on, as they read: how it finds them again on another version.
                createEffect(() => {
                    const lines = b.lines as DiffLine[];
                    if (lines.length) putBox(path, { picked: pickedOf(lines), number: spotOf(lines)?.line });
                });
                return (
                    <div class="gh-inline">
                        {/* What's typed is kept by the file, not by its lines: after Show changes it's there again
                            wherever in the file the box is opened next. Cancel drops it, as in the viewer's own box. */}
                        <DraftBox
                            id={slot(path)}
                            label={b.label}
                            pending={Boolean(pending())}
                            onCancel={() => {
                                draftText.set(slot(path), "");
                                putBox(path, undefined);
                                b.onCancel();
                            }}
                            onSend={(body, now) => {
                                // Only the whole diff's lines are numbered as GitHub takes them (another range was chosen
                                // with the box open, and its diff isn't here yet): what's typed stays, with why.
                                if (!commentable()) throw new Error("Choose All changes to comment on lines.");
                                // The lines as picked now: a pick can be widened while the box is open.
                                const spot = spotOf(b.lines as DiffLine[]);
                                if (spot) send({ path, subject: "line", ...spot, picked: pickedOf(b.lines as DiffLine[]), body, now });
                                // Sent (it shows as being saved, and comes back in a box of its own if refused): nothing waits here.
                                draftText.set(slot(path), "");
                                putBox(path, undefined);
                                b.onDone();
                            }}
                        />
                    </div>
                );
            },
        };
    };
    /** The file whose own comment box is open (Comment on file). */
    const [fileBox, setFileBox] = createSignal<string>();
    /** Large files shown anyway. */
    const [shownLarge, setShownLarge] = createSignal<ReadonlySet<string>>(new Set());
    const large = (f: GhPrFile) => f.added + f.removed > LARGE_DIFF && !shownLarge().has(f.path);

    const fetchOne = async (f: GhPrFile, full: boolean) => {
        try {
            // Of the diff its card is of (the one drawn: its version, its range, its whitespace view), not one
            // chosen since and still being read: its lines are numbered as the rest of the card's.
            const of = got.latest?.asked;
            const r = await prDiff(view.number, { head: drawnHead(), range: of?.range ?? range(), path: f.path, whole: true, ...(full ? { full: true } : {}), ...((of ? of.ws : prefs.reviewIgnoreWhitespace) ? { ignoreWhitespace: true } : {}) });
            const one = r.files[0];
            return { file: one && !one.deferred ? one : undefined, error: one ? "Couldn't load this diff." : "No longer changed. Read the diff again." };
        } catch (e) {
            return { error: failureOf(e).message };
        }
    };

    const [listShown, setListShown] = createSignal(true);
    const total = () => files().length + (diff()?.more ?? 0);
    const sourceNote = () => {
        const d = diff();
        if (d?.source !== "github") return undefined;
        return d.why === "fetch_failed" ? "From GitHub · Couldn't fetch" : "From GitHub";
    };
    // Only Git in the folder reads it from the repository: ignoring its configuration wouldn't, so that isn't offered.
    const trust = () => gh.where && askTrust(gh.where.cwd, () => setAgain((n) => n + 1), "Git runs the repository's configured programs to read the changes here.");

    const card = (k: string) => {
        let last = byKey().get(k)!;
        const f = () => (last = byKey().get(k) ?? last);
        const path = untrack(() => f().path);
        const fileThreads = () => threads().filter((t) => t.path === path && t.subject === "file");
        /**
         * Threads on lines that aren't found in the version on screen (an earlier one than they're numbered for):
         * kept in sight at the file's top until Show changes. Told once the file's lines are listed.
         */
        const moved = createMemo(() => (older() ? threads().filter((t) => t.path === path && lost().has(t.id) && inDiff(t, true)) : []));
        const fileLocals = () => mine().filter((d) => d.path === path && d.subject === "file");
        /** A large file, until it's asked for: its name and counts, no lines. */
        const shownFile = (): GhPrFile => (large(f()) ? { ...f(), hunks: [], deferred: false, truncated: false, note: "Large diff" } : f());
        return (
            <FileCard
                k={k}
                file={shownFile()}
                stack={stack}
                closed={closed().has(k)}
                split={reviewSplit()}
                comments={commentsFor(path)}
                ownLinesOnly
                count={counts().get(path)}
                flash={flash()?.k === k ? flash()!.n : 0}
                spot={spot()?.k === k ? spot() : undefined}
                onToggle={(all) => {
                    const which = all ? keys() : [k];
                    for (const x of which) byHand.set(x, (byHand.get(x) ?? 0) + 1);
                    setFold(which, !closed().has(k));
                }}
                onCopy={() => void copyText(path).then((ok) => ok && toast("Path copied", "success"))}
                full={(x) => fetchOne(x as GhPrFile, false)}
                whole={diff()?.source === "local" ? (x) => fetchOne(x as GhPrFile, true) : undefined}
                eager={untrack(() => keys().indexOf(k)) < 2}
                mark={viewedOf(f()) === "dismissed" ? "Changed since viewed" : undefined}
                extra={
                    <>
                        <Show when={commentable()}>
                            <button class="icon-btn icon-btn-sm" title="Comment on file" aria-label={`Comment on ${path}`} onClick={() => (setFold([k], false), setFileBox(path))}>
                                <MessageSquarePlus size={13} />
                            </button>
                        </Show>
                        <Show when={!view.readOnly()}>
                            <label class="check gh-viewed" title="Viewed">
                                <input type="checkbox" checked={viewedOf(f()) === "viewed"} onChange={(e) => mark(f(), e.currentTarget.checked)} aria-label={`Viewed ${path}`} />
                                <span class="check-box" aria-hidden="true">
                                    <Check size={11} stroke-width={3} />
                                </span>
                                <span class="check-label">Viewed</span>
                            </label>
                        </Show>
                    </>
                }
                above={
                    <>
                        <Show when={unplaced(path)}>{(text) => <Unplaced text={text()} onDiscard={() => dropUnplaced(path)} />}</Show>
                        <For each={waitingFor(path)}>{(text, i) => <Unplaced text={text} onDiscard={() => setWaitingFor(path, (list) => list.filter((_, j) => j !== i()))} />}</For>
                        <Show when={moved().length}>
                            <div class="gh-file-talk">
                                <p class="note" role="status">
                                    <span class="note-body">Moved in the new version</span>
                                    <button class="link-btn" onClick={() => view.showChanges()}>
                                        Show changes
                                    </button>
                                </p>
                                <For each={moved()}>{(t) => <ThreadCard thread={t} inline />}</For>
                            </div>
                        </Show>
                        <Show when={fileThreads().length || fileLocals().length || fileBox() === path}>
                            <div class="gh-file-talk">
                                <For each={fileThreads()}>{(t) => <ThreadCard thread={t} inline />}</For>
                                <For each={fileLocals()}>{(d) => <LocalCard d={d} pending={Boolean(pending())} onRetry={(body, now) => retry(d, body, now)} onDiscard={() => dropLocal(key, d.id)} />}</For>
                                <Show when={fileBox() === path}>
                                    <DraftBox
                                        id={`draft:${key}:${path}:file`}
                                        label="the file"
                                        pending={Boolean(pending())}
                                        onCancel={() => setFileBox(undefined)}
                                        onSend={(body, now) => {
                                            send({ path, subject: "file", body, now });
                                            setFileBox(undefined);
                                        }}
                                    />
                                </Show>
                            </div>
                        </Show>
                        <Show when={large(f())}>
                            <div class="rf-wait">
                                <button class="link-btn" onClick={() => setShownLarge((s) => new Set(s).add(path))}>
                                    Show anyway
                                </button>
                            </div>
                        </Show>
                        <Show when={diff()?.source === "github" && !f().hunks.length && !f().deferred && f().note}>
                            <div class="rf-wait">
                                <button class="link-btn" onClick={() => void openExternal(`${pr().url}/files`)}>
                                    Open on GitHub
                                </button>
                            </div>
                        </Show>
                    </>
                }
            />
        );
    };

    return (
        <section ref={section} class="rv gh-files" aria-label="Files">
            <header class="rv-bar">
                <button class="icon-btn" classList={{ active: listShown() }} aria-pressed={listShown()} aria-label="File list" title={listShown() ? "Hide the file list" : "Show the file list"} onClick={() => setListShown(!listShown())}>
                    <PanelLeft size={15} />
                </button>
                <RangeMenu range={range()} onPick={setRange} reviewed={pr().viewer.reviewedSha} gone={sinceGone()} number={view.number} />
                <Show when={files().length}>
                    <span class="gh-viewed-count" title={`${plural(total(), "file")}`}>
                        Viewed {viewedCount()} of {total()}
                    </span>
                </Show>
                <span class="grow" />
                <Show when={files().length}>
                    <span class="stat rv-total">
                        <Counts added={diff()?.added} removed={diff()?.removed} />
                    </span>
                </Show>
                <WhitespaceToggle />
                <SplitToggle />
                <button class="icon-btn" title="Read the diff again" aria-label="Read the diff again" disabled={got.loading} onClick={() => setAgain((n) => n + 1)}>
                    <Show when={got.loading} fallback={<RefreshCw size={14} />}>
                        <Spinner size={14} />
                    </Show>
                </button>
                <Show when={!view.readOnly() && pr().viewer.canComment}>
                    <button class="btn btn-sm btn-primary gh-submit" onClick={() => view.review()}>
                        Submit review…
                        <Show when={pending()?.comments}>
                            <span class="gh-submit-count num">{pending()!.comments}</span>
                        </Show>
                    </button>
                </Show>
            </header>
            {/* The guide's stop Files is on: above what scrolls, so ← and → stay in reach. */}
            <Show when={p.tour}>
                {(t) => (
                    <div class="gh-tour" role="status">
                        <span class="truncate">
                            <b>
                                Stop {t().at} of {t().of}
                            </b>{" "}
                            · {t().title}
                        </span>
                        <span class="grow" />
                        <button class="icon-btn icon-btn-sm" aria-label="Previous stop" title="Previous stop (K)" disabled={t().at <= 1} onClick={() => p.onTour?.(-1)}>
                            <ArrowLeft size={14} />
                        </button>
                        <button class="icon-btn icon-btn-sm" aria-label="Next stop" title="Next stop (J)" disabled={t().at >= t().of} onClick={() => p.onTour?.(1)}>
                            <ArrowRight size={14} />
                        </button>
                        <button class="link-btn" onClick={() => p.onEndTour?.()}>
                            Done
                        </button>
                    </div>
                )}
            </Show>
            {/* Not sent, and its file isn't in these changes any more (a push took it out): kept in sight. */}
            <div class="gh-strays gh-scroll" hidden={!strays().length}>
            <For each={strays()}>
                {(s) => (
                    <Unplaced
                        text={s.text}
                        path={s.path}
                        onDiscard={() => {
                            if (s.slot) draftText.set(slot(s.path), "");
                            else setWaitingFor(s.path, (list) => list.filter((_, j) => j !== s.i));
                            if (!draftText.get(slot(s.path))) putBox(s.path, undefined);
                            setSlotted((n) => n + 1);
                        }}
                    />
                )}
            </For>
            </div>
            <div class="gh-files-cols" data-list={listShown() ? "on" : "off"}>
                <Show when={listShown()}>
                    <nav class="gh-filelist" aria-label="Changed files">
                        <Show when={sourceNote()}>
                            <p class="gh-filelist-note" title={diff()?.note}>
                                {sourceNote()}
                                <Show when={diff()?.why === "untrusted"}>
                                    {" · "}
                                    <button class="link-btn" onClick={trust}>
                                        Trust this folder
                                    </button>
                                </Show>
                            </p>
                        </Show>
                        <div class="gh-filelist-rows gh-scroll">
                            <For each={files()}>
                                {(f) => (
                                    <button class="gh-filerow" classList={{ on: current() === fileKey(f), viewed: viewedOf(f) === "viewed" }} title={f.from ? `${f.from} → ${f.path}` : f.path} onClick={() => jumpTo(fileKey(f), true)}>
                                        <span class="gh-filerow-mark" aria-hidden="true">
                                            <Show when={viewedOf(f) === "viewed"}>
                                                <Check size={11} stroke-width={3} />
                                            </Show>
                                        </span>
                                        <span class="path">
                                            <Show when={dirOf(f.path)}>
                                                <span class="path-dir">{dirOf(f.path)}</span>
                                            </Show>
                                            <span class="path-base">{nameOf(f.path)}</span>
                                        </span>
                                        <Show when={counts().get(f.path)}>
                                            {(n) => (
                                                <span class="rv-file-comments" aria-label={plural(n(), "comment")}>
                                                    <MessageSquare size={11} aria-hidden="true" />
                                                    {n()}
                                                </span>
                                            )}
                                        </Show>
                                        <span class="stat">
                                            <Counts added={f.added} removed={f.removed} />
                                        </span>
                                        <Show when={viewedOf(f) === "viewed"}>
                                            <span class="sr-only">Viewed</span>
                                        </Show>
                                    </button>
                                )}
                            </For>
                            <Show when={diff()?.more}>
                                <p class="gh-filelist-note">
                                    {plural(diff()!.more!, "more file")} ·{" "}
                                    <button class="link-btn" onClick={() => void openExternal(`${pr().url}/files`)}>
                                        Open on GitHub
                                    </button>
                                </p>
                            </Show>
                        </div>
                    </nav>
                </Show>
                <div ref={scroller} class="insp-body rv-body gh-files-body" tabindex={-1} aria-busy={got.loading} onScroll={onScroll}>
                    <div class="rv-notes">
                        <Show when={view.newCommits() !== 0}>
                            <div class="note selectable" role="status">
                                <span class="note-body">{view.newCommits() > 0 ? plural(view.newCommits(), "new commit") : "New commits"}</span>
                                <button class="link-btn" onClick={() => view.showChanges()}>
                                    Show changes
                                </button>
                            </div>
                        </Show>
                        <Show when={diff()?.rewritten}>
                            <div class="note selectable" role="status">
                                <span class="note-body">History rewritten since your review</span>
                            </div>
                        </Show>
                        <Show when={range().kind !== "all" && pr().viewer.canComment && !view.readOnly()}>
                            <div class="note selectable">
                                <span class="note-body">Lines take comments in All changes.</span>
                                <button class="link-btn" onClick={() => setRange({ kind: "all" })}>
                                    All changes
                                </button>
                            </div>
                        </Show>
                    </div>
                    <div ref={listEl} class="rv-list">
                        {/* Another version's files are new cards: none keeps the last one's lines on screen while its
                            own are read, where a comment would be numbered from the wrong one. */}
                        <Show when={got.latest?.of ?? drawnHead()} keyed>
                            {(_head) => <For each={madeKeys()}>{(k) => card(k)}</For>}
                        </Show>
                    </div>
                    <Show when={!files().length}>
                        <Show
                            when={!error()}
                            fallback={
                                <div class="blank selectable" role="alert">
                                    <p class="blank-title">{error()!.message}</p>
                                    {/* Only Git in the folder can read it (a comparison across a force push): trusted, it does. */}
                                    <Show
                                        when={error()!.code === "needs_trust"}
                                        fallback={
                                            <button class="btn btn-sm" onClick={() => setAgain((n) => n + 1)}>
                                                Try again
                                            </button>
                                        }
                                    >
                                        <button class="btn btn-sm" onClick={trust}>
                                            Trust this folder
                                        </button>
                                    </Show>
                                </div>
                            }
                        >
                            <div class="blank selectable">
                                <Show when={diff()} fallback={<p class="blank-title">Reading the changes…</p>}>
                                    <p class="blank-title">{range().kind === "since" ? "No changes since your review" : "No changes"}</p>
                                </Show>
                            </div>
                        </Show>
                    </Show>
                </div>
            </div>
        </section>
    );
}
