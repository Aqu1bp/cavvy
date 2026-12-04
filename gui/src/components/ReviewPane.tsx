// The diff reader: the inspector widens into it (lib/layout.ts). One toolbar row: back; a view menu
// for which changes (this session's, uncommitted, the branch, a recorded turn, or another
// worktree's); "vs <base>" and a commit to show in Branch view; the files as a jump list; the view's total; side by side;
// refresh. Under it every file is stacked in one scroll, each under a sticky header that folds it,
// and lines take comments for the next message; Commit and Push at the foot. Opened from the side
// panel, the title bar's changes chip or a turn's Review changes, scrolled to the file asked for.
// Git's views show every change in the folder, whoever made it; outside a Git repository This session
// shows only what the edit tools did. Another worktree of the repository
// (where an agent works) can be read too: its branch and uncommitted changes only; commenting,
// committing, pushing and opening in the editor stay with the session's own folder. Only the files
// near the view have their diff drawn (lib/review-stack.ts), so a 300-file view opens like one file.

import { batch, createEffect, createMemo, createResource, createSignal, For, lazy, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { ArrowLeft, Check, ChevronDown, ChevronRight, CircleAlert, Columns2, Copy, FileText, FolderOpen, GitBranch, MessageSquare, Pilcrow, RefreshCw, Rows2, SquareArrowOutUpRight, X } from "lucide-solid";
import type { FileDiff, GitFileDiff, GitScope, SessionWorktreeInfo } from "@shared/protocol";
import type { SessionHandle } from "../state/app";
import { app, reportError, revealsIn, rpc, toast } from "../state/app";
import { prefs, setPrefs } from "../state/prefs";
import { panelFull, review, reviewSplit, setCommitRequest, setReview, setReviewDrag, setReviewSplit, shellLayout } from "../state/ui";
import { frameDrag } from "../lib/drag";
import { viewFile } from "../lib/file-view";
import { changedOutside, commitUnavailable, fetchGitChanges, lastView, readerOpened, refreshGitChanges, sessionReadReady, sessionShown, useGitChanges, type ReviewScope } from "../state/changes";
import { editorName, openInEditor } from "../state/actions";
import { copyText, revealPath } from "../lib/platform";
import { plural, since } from "../lib/format";
import { incompleteLine } from "../lib/turn-places";
import { dirOf, nameOf, REVIEW_DEFAULT, REVIEW_STEP, reviewDragWidth, reviewWidthRange } from "../lib/inspector";
import { Counts, DiffView, type DiffComments } from "./blocks/DiffView";
import { expand, gaps, shapeOf } from "../lib/diff-expand";
import { buildComment } from "../lib/review-comments";
import { findPick, pickGone, pickHeld, pickKey, pickParams, type ReviewPick } from "../lib/review-pick";
import { anchorShift, cardAt, foldsSmoothly, oneSided, pieceDiffs, shownFor, SINCE, stackRows, viewBefore } from "../lib/review-stack";
import { viewLabel, viewMenu, type TurnItem, type ViewItem } from "../lib/review-menu";
import { newCommentId, reviewComments } from "../state/review-comments";
import { PublishStatus } from "./PublishStatus";
import { BasePicker, CommitPicker } from "./BasePicker";
import { facts, rankedWorktrees, ReviewWorktreePicker, usable, workNamed, worktreeLabel } from "./ReviewWorktreePicker";
import { followAgent, keepWorktree, ownOnScreen, pickScope, pickWorktree, requestWorktree, whereWorks, workView, worktreeWork, type ReviewPlace, type WorktreeWork } from "../lib/worktree-work";
import { Spinner } from "./ui/bits";
import { Menu } from "./ui/Menu";
import "../styles/review.css";

/** Go to file and Search in project come with the reader (App.tsx loads this chunk at idle). */
export { openFinder } from "./FileFinder";

/** The file viewer (Go to file, Search in project): in the diff reader's place, its own chunk. */
const FileViewer = lazy(() => import("./FileViewer").then((m) => ({ default: m.FileViewer })));

type Row = FileDiff & Partial<Pick<GitFileDiff, "change" | "from" | "kind" | "deferred" | "filter" | "pathToken" | "lines" | "at" | "since" | "pieces" | "between">>;
/** A file as the stack draws it: the session's diffs here, a pull request's in components/github/Files.tsx. */
export type StackFile = Row;
/** A file here: by its handle when its name was shown redacted (two can show the same name), else by name. */
const key = (f: Row) => f.pathToken ?? f.path;

const changeOf = (f: Row): GitFileDiff["change"] => f.change ?? f.status;

/** What the file is, beside its name, when there is more to say: "Symbolic link", "Renamed from …". */
function fileTag(f: Row): string | undefined {
    // Its turns' changes drawn apart, each under its turn: why.
    if (f.between) return "Changed between turns";
    if (f.kind === "link") return "Symbolic link";
    // Its diff, when there is one, is of what git stores (an LFS pointer, say), not the file on disk.
    if (f.filter) return `Filter: ${f.filter}`;
    if (f.kind === "submodule") return "Submodule";
    if (f.kind === "repo") return "Repository";
    if (f.kind === "folder") return "Folder";
    return changeOf(f) === "renamed" && f.from ? `Renamed from ${f.from}` : undefined;
}

/** A view's second line when Cavvy has nothing more particular to say (its base, why it can't be picked): the views the menu lists. */
const BLURB: Partial<Record<ViewItem["scope"], string>> = {
    session: "What its turns wrote",
    uncommitted: "The working tree against the last commit",
    branch: "Everything since the branch left its base",
    cavvy: "What Cavvy's edit tools changed",
};

/** What happened to a file, in a word: the files menu's note, and the header's name for a screen reader (no letter tiles: owner). */
const KIND: Record<GitFileDiff["change"], string> = {
    modified: "Modified",
    added: "Added",
    untracked: "New",
    deleted: "Deleted",
    renamed: "Renamed",
    typechange: "Type changed",
};
const kindOf = (f: Row) => KIND[changeOf(f)] ?? KIND.modified;

/** Side by side, or unified, at the panel's width. */
export function SplitToggle() {
    return (
        <div class="segmented segmented-sm rv-layout" role="radiogroup" aria-label="Diff layout">
            <button class="segmented-item" role="radio" aria-checked={!reviewSplit()} aria-label="Unified" title="Unified" onClick={() => setReviewSplit(false)}>
                <Rows2 size={13} />
            </button>
            <button class="segmented-item" role="radio" aria-checked={reviewSplit()} aria-label="Side by side" title="Side by side" onClick={() => setReviewSplit(true)}>
                <Columns2 size={13} />
            </button>
        </div>
    );
}

/** Lines that differ only in whitespace shown as changes (pressed), or as unchanged: remembered as a preference. */
export function WhitespaceToggle() {
    const shown = () => !prefs.reviewIgnoreWhitespace;
    return (
        <button class="icon-btn" classList={{ active: shown() }} aria-pressed={shown()} aria-label="Show whitespace changes" title={shown() ? "Hide whitespace changes" : "Show whitespace changes"} onClick={() => setPrefs("reviewIgnoreWhitespace", shown())}>
            <Pilcrow size={14} />
        </button>
    );
}

/**
 * The reader's left edge, while it docks: drag (or arrow keys) to widen it; double-click for
 * the default. It starts from the width shown, which the layout may have widened past the saved one.
 */
export function ReviewResizer() {
    const [dragging, setDragging] = createSignal(false);
    const shown = () => shellLayout().inspector.width;
    const set = (w: number) => setPrefs("reviewWidth", w);
    /** Ends the drag under way, if any: on release, and when the reader closes in the middle of one (Esc). */
    let stop: (() => void) | undefined;
    onCleanup(() => stop?.());
    const start = (e: PointerEvent) => {
        if (e.button !== 0) return;
        e.preventDefault();
        stop?.();
        const x = e.clientX;
        const from = shown();
        setDragging(true);
        document.body.classList.add("resizing");
        // Shown once a frame, saved to the preferences on release (or when the reader closes mid-drag).
        const drag = frameDrag({
            show: setReviewDrag,
            commit: (w) => batch(() => {
                if (w !== undefined) set(w);
                setReviewDrag(undefined);
            }),
        });
        // On the window, not the handle: the handle can go away mid-drag, and its listeners with it.
        const move = (ev: PointerEvent) => drag.move(reviewDragWidth(from, ev.clientX - x));
        const end = () => {
            drag.end();
            stop = undefined;
            setDragging(false);
            document.body.classList.remove("resizing");
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", end);
            window.removeEventListener("pointercancel", end);
        };
        stop = end;
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", end);
        window.addEventListener("pointercancel", end);
    };
    return (
        <div
            class={`insp-resizer rv-resizer ${dragging() ? "drag" : ""}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the diff reader"
            aria-valuenow={shown()}
            aria-valuemin={reviewWidthRange(shown(), shellLayout().sheet.w).min}
            aria-valuemax={reviewWidthRange(shown(), shellLayout().sheet.w).max}
            tabIndex={0}
            onPointerDown={start}
            onDblClick={() => set(REVIEW_DEFAULT)}
            onKeyDown={(e) => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                e.preventDefault();
                set(reviewDragWidth(shown(), e.key === "ArrowLeft" ? -REVIEW_STEP : REVIEW_STEP));
            }}
        />
    );
}

/** Cards made as the reader opens past the first screen's, then each frame until every file has one. */
const FIRST_CARDS = 3;
const MORE_CARDS = 16;
/** A card's header and gap, and a diff row, in px: enough to tell which files the first screen holds. */
const CARD_PX = 50;
const ROW_PX = 18;

/** Worktrees named in the view menu; the rest are under "Every worktree…". */
const MENU_WORKTREES = 4;

/** The toolbar's view button and its menu: the views, the recorded turns, and the worktree. */
function ViewMenu(p: {
    label: string;
    /** Another worktree's branch, when one is looked at: a tinted chip in the button. */
    away?: string;
    menu: { views: ViewItem[]; turns: TurnItem[] };
    /** The Worktree section: shown in a repository, or while away. */
    worktreesShown: boolean;
    value?: string;
    worktrees?: SessionWorktreeInfo[];
    loading: boolean;
    error?: string;
    work: () => Map<string, WorktreeWork>;
    onOpen: () => void;
    onView: (scope: ViewItem["scope"]) => void;
    onTurn: (id: number) => void;
    onWorktree: (worktree: string | undefined) => void;
}) {
    let anchor: HTMLButtonElement | undefined;
    const [open, setOpen] = createSignal(false);
    const [every, setEvery] = createSignal(false);
    createEffect(on(open, (o) => o && p.onOpen(), { defer: true }));
    const work = createMemo(() => (open() ? p.work() : new Map<string, WorktreeWork>()));
    /** The first few by rank, and the one looked at wherever it ranks. */
    const shortList = createMemo(() => {
        const all = rankedWorktrees(p.worktrees ?? [], work());
        const top = all.slice(0, MENU_WORKTREES);
        const on = p.value !== undefined ? all.find((w) => w.path === p.value) : undefined;
        return on && !top.includes(on) ? [...top.slice(0, -1), on] : top;
    });
    const isOn = (w: SessionWorktreeInfo) => (p.value === undefined ? w.current : w.path === p.value);
    const pick = (run: () => void) => {
        setOpen(false);
        run();
    };
    const Radio = (r: { on: boolean; disabled?: string; title?: string; two?: boolean; onPick: () => void; children: any }) => (
        <button class={r.two ? "menu-item menu-item-two" : "menu-item"} role="menuitemradio" aria-checked={r.on} aria-disabled={r.disabled ? "true" : undefined} title={r.disabled ?? r.title} onClick={() => !r.disabled && pick(r.onPick)}>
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
            <button ref={anchor} class="select rv-view" aria-haspopup="menu" aria-expanded={open()} aria-label={`Which changes: ${p.label}`} title={p.away ? `${p.label} in ${p.away}` : "Which changes"} onClick={() => setOpen(!open())}>
                {/* The view, as in the session's folder; another worktree's marked so (the note below names it). */}
                <Show when={p.away}>
                    <GitBranch size={13} class="rv-view-icon" />
                </Show>
                <span class="select-value">{p.label}</span>
                <ChevronDown size={13} class="select-caret" />
            </button>
            <Menu label="Which changes" class="menu-wide rv-view-menu" open={open()} anchor={() => anchor} onClose={() => setOpen(false)} placement="bottom" align="start" width={336} maxHeight={680}>
                <div class="menu-label">Which changes</div>
                <For each={p.menu.views}>
                    {(v) => (
                        <Radio on={v.on} disabled={v.disabled} two onPick={() => p.onView(v.scope)}>
                            <span class="menu-item-text">
                                <span class="menu-item-name">{v.label}</span>
                                <span class="menu-item-sub">{v.disabled ?? v.desc ?? BLURB[v.scope]}</span>
                            </span>
                        </Radio>
                    )}
                </For>
                <Show when={p.menu.turns.length}>
                    <div class="menu-sep" />
                    <div class="menu-label">Recorded turns</div>
                    <For each={p.menu.turns}>
                        {(t) => (
                            <Radio on={t.on} disabled={t.disabled} title={`${t.prompt}\n${new Date(t.startedAt).toLocaleString()}`} onPick={() => p.onTurn(t.id)}>
                                <span class="menu-item-name">
                                    {t.label} · {t.prompt}
                                </span>
                                <span class="menu-item-note">{t.disabled ? "Unavailable" : since(t.startedAt) === "now" ? "Just now" : `${since(t.startedAt)} ago`}</span>
                            </Radio>
                        )}
                    </For>
                </Show>
                <Show when={p.worktreesShown}>
                    <div class="menu-sep" />
                    <div class="menu-label">Worktree</div>
                    <Show when={!p.error} fallback={<div class="menu-note">{p.error}</div>}>
                        <Show when={p.worktrees} fallback={<div class="menu-note">{p.loading ? "Loading worktrees…" : "No worktrees."}</div>}>
                            <For each={shortList()}>
                                {(w) => {
                                    const named = () => workNamed(work().get(w.path));
                                    const name = () => (w.current ? "Session's folder" : <span class="mono rv-menu-branch">{worktreeLabel(w)}</span>);
                                    const who = () => {
                                        const n = named();
                                        if (!n.length) return facts(w);
                                        return `${n[0]!.agent ? "Sub-agent" : "Session"}: ${n[0]!.text}${n.length > 1 ? ` · +${n.length - 1} more` : ""}`;
                                    };
                                    return (
                                        <Radio on={isOn(w)} two={Boolean(who())} disabled={usable(w) ? undefined : facts(w)} title={`${w.path}${facts(w) ? `\n${facts(w)}` : ""}`} onPick={() => p.onWorktree(w.current ? undefined : w.path)}>
                                            {/* The session's own: "Session's folder" (This session is a view's name), its branch beside it; another: its branch. */}
                                            <Show when={who()} fallback={<span class="menu-item-name">{name()}</span>}>
                                                <span class="menu-item-text">
                                                    <span class="menu-item-name">{name()}</span>
                                                    <span class="menu-item-sub">{who()}</span>
                                                </span>
                                            </Show>
                                            <Show when={w.current}>
                                                <span class="menu-item-note">{worktreeLabel(w)}</span>
                                            </Show>
                                        </Radio>
                                    );
                                }}
                            </For>
                            <Show when={(p.worktrees?.length ?? 0) > shortList().length}>
                                <button class="menu-item" role="menuitem" onClick={() => pick(() => setEvery(true))}>
                                    <span class="menu-item-name">Every worktree… ({p.worktrees!.length})</span>
                                </button>
                            </Show>
                        </Show>
                    </Show>
                </Show>
            </Menu>
            <ReviewWorktreePicker open={every()} anchor={() => anchor} onClose={() => setEvery(false)} value={p.value} worktrees={p.worktrees} loading={p.loading} error={p.error} work={p.work} onOpen={p.onOpen} onPick={p.onWorktree} />
        </>
    );
}

/** A file's +a −d, as DiffStat draws it: −d alone for a deletion. */
function Stat(p: { added: number; removed: number }) {
    return (
        <span class="stat">
            <Counts added={p.added} removed={p.removed} />
        </span>
    );
}

/** The toolbar's "N files": a jump list of the files, with Show and Fold every file. */
function FilesMenu(p: { label: string; files: Row[]; more?: string; comments: (f: Row) => number | undefined; onJump: (f: Row) => void; onFoldAll: (fold: boolean) => void }) {
    let anchor: HTMLButtonElement | undefined;
    const [open, setOpen] = createSignal(false);
    const pick = (run: () => void) => {
        setOpen(false);
        run();
    };
    return (
        <>
            <button ref={anchor} class="select rv-files" aria-haspopup="menu" aria-expanded={open()} aria-label="Jump to a file" title="Jump to a file" onClick={() => setOpen(!open())}>
                <span class="select-value">{p.label}</span>
                <ChevronDown size={13} class="select-caret" />
            </button>
            <Menu label="Files" class="menu-scroll rv-files-menu" open={open()} anchor={() => anchor} onClose={() => setOpen(false)} placement="bottom" align="start" width={400} maxHeight={560}>
                <Show when={open()}>
                    <For each={p.files}>
                        {(f) => (
                            <button class="menu-item" role="menuitem" title={f.from ? `${f.from} → ${f.path}` : f.path} onClick={() => pick(() => p.onJump(f))}>
                                <span class="path menu-item-name">
                                    <Show when={dirOf(f.path)}>
                                        <span class="path-dir">{dirOf(f.path)}</span>
                                    </Show>
                                    <span class="path-base">{nameOf(f.path)}</span>
                                </span>
                                <span class="menu-item-note">{kindOf(f)}</span>
                                <Show when={p.comments(f)}>
                                    {(n) => (
                                        <span class="rv-file-comments" aria-label={plural(n(), "comment")}>
                                            <MessageSquare size={12} aria-hidden="true" />
                                            {n()}
                                        </span>
                                    )}
                                </Show>
                                <Stat added={f.added} removed={f.removed} />
                            </button>
                        )}
                    </For>
                </Show>
                <Show when={p.more}>
                    <div class="menu-note">{p.more}</div>
                </Show>
                <div class="menu-sep" />
                <button class="menu-item" role="menuitem" onClick={() => pick(() => p.onFoldAll(false))}>
                    <span class="menu-item-name">Show every file</span>
                </button>
                <button class="menu-item" role="menuitem" onClick={() => pick(() => p.onFoldAll(true))}>
                    <span class="menu-item-name">Fold every file</span>
                </button>
            </Menu>
        </>
    );
}

/**
 * The stacked files' scroller: which files are near the view (their diffs are drawn) and far from it (drawn
 * no longer), the header stuck at the top, and the scroll kept on what's in view when files above it change
 * height (a diff drawn at last, one put away). WebKit doesn't anchor the scroll itself.
 */
export function createStack() {
    let root: HTMLElement | undefined;
    let list: HTMLElement | undefined;
    let near: IntersectionObserver | undefined;
    let far: IntersectionObserver | undefined;
    let sizes: ResizeObserver | undefined;
    const cards = new Map<Element, { near: (v: boolean) => void; far: () => void }>();
    const byKey = new Map<string, HTMLElement>();
    const heights = new WeakMap<Element, number>();
    let stuck: Element | undefined;
    let frame = 0;
    const observe = (el: Element) => {
        near?.observe(el);
        far?.observe(el);
        sizes?.observe(el);
    };
    /** The file under the view's top: its header is the stuck one, while its file scrolls under it. */
    const markStuck = () => {
        frame = 0;
        if (!root || !list) return;
        const items = list.children;
        const y = root.scrollTop;
        const i = cardAt(items.length, (n) => (items[n] as HTMLElement).offsetTop, y);
        const card = i >= 0 ? (items[i] as HTMLElement) : undefined;
        const head = card?.firstElementChild as HTMLElement | null | undefined;
        const next = card && head && card.offsetTop < y && card.offsetTop + card.offsetHeight > y + head.offsetHeight ? head : undefined;
        if (next === stuck) return;
        stuck?.classList.remove("stuck");
        next?.classList.add("stuck");
        stuck = next;
    };
    const onScroll = () => {
        if (!frame) frame = requestAnimationFrame(markStuck);
    };
    /** Where the view was at its last two scroll events, the later last (review-stack.ts viewBefore). */
    let seen: [number, number] = [0, 0];
    const scrolled = () => {
        seen = [seen[1], root!.scrollTop];
        onScroll();
    };
    return {
        /** The scroller and the files' list, once both are in the page. */
        attach(scroller: HTMLElement, files: HTMLElement) {
            root = scroller;
            list = files;
            // Drawn a screen ahead, put away three screens behind: a short scroll back finds them still there.
            near = new IntersectionObserver((entries) => entries.forEach((e) => cards.get(e.target)?.near(e.isIntersecting)), { root, rootMargin: "100% 0px" });
            far = new IntersectionObserver((entries) => entries.forEach((e) => !e.isIntersecting && cards.get(e.target)?.far()), { root, rootMargin: "300% 0px" });
            sizes = new ResizeObserver((entries) => {
                const changes: { top: number; before: number; after: number }[] = [];
                for (const e of entries) {
                    const el = e.target as HTMLElement;
                    const after = e.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight;
                    const before = heights.get(el);
                    heights.set(el, after);
                    if (before !== undefined && before !== after) changes.push({ top: el.offsetTop, before, after });
                }
                if (changes.length && root) {
                    const from = viewBefore(root.scrollTop, seen[1], seen[0], root.scrollHeight - root.clientHeight);
                    const to = from + anchorShift(changes.sort((a, b) => a.top - b.top), from);
                    if (Math.abs(to - root.scrollTop) >= 0.5) root.scrollTop = to;
                    seen = [root.scrollTop, root.scrollTop];
                }
                onScroll();
            });
            for (const el of cards.keys()) observe(el);
            root.addEventListener("scroll", scrolled, { passive: true });
        },
        detach() {
            near?.disconnect();
            far?.disconnect();
            sizes?.disconnect();
            root?.removeEventListener("scroll", scrolled);
            cancelAnimationFrame(frame);
        },
        add(el: HTMLElement, k: string, hooks: { near: (v: boolean) => void; far: () => void }) {
            cards.set(el, hooks);
            byKey.set(k, el);
            observe(el);
        },
        remove(el: HTMLElement, k: string) {
            cards.delete(el);
            if (byKey.get(k) === el) byKey.delete(k);
            near?.unobserve(el);
            far?.unobserve(el);
            sizes?.unobserve(el);
            if (stuck && el.contains(stuck)) stuck = undefined;
        },
        card: (k: string) => byKey.get(k),
        /** The file whose header is at (or stuck to) the top of the view. */
        top(): HTMLElement | undefined {
            if (!root || !list) return undefined;
            const items = list.children;
            const i = cardAt(items.length, (n) => (items[n] as HTMLElement).offsetTop, root.scrollTop);
            return i >= 0 ? (items[i] as HTMLElement) : undefined;
        },
        /** Puts a file's header at the top of the view: smoothly when it's near and motion is on. */
        scrollTo(el: HTMLElement, smooth: boolean) {
            if (!root) return;
            const still = prefs.motion === "instant" || matchMedia("(prefers-reduced-motion: reduce)").matches;
            const far = Math.abs(el.offsetTop - root.scrollTop) > 2 * root.clientHeight;
            const glides = smooth && !still && !far;
            root.scrollTo({ top: el.offsetTop, behavior: glides ? "smooth" : "auto" });
            // (There at once: a file that changes height before the scroll event comes is placed against here.)
            if (!glides) seen = [root.scrollTop, root.scrollTop];
        },
    };
}
export type Stack = ReturnType<typeof createStack>;

/** A selection with an end inside `el`. */
const selectionIn = (el: Element) => {
    const s = document.getSelection();
    return Boolean(s && !s.isCollapsed && ((s.anchorNode && el.contains(s.anchorNode)) || (s.focusNode && el.contains(s.focusNode))));
};

/**
 * One file in the stack: a sticky header (fold, name and folder, comments, +a −d, open) over
 * its diff. The diff is drawn once the file nears the view, and put away when it's far and nothing's under
 * way in it (a comment being written, the focus, a selection); a box its last height stands in for it.
 */
export function FileCard(p: {
    k: string;
    file: Row;
    /** More in its header, before its own buttons (a pull request's Viewed box). */
    extra?: JSX.Element;
    /** Over its diff, inside the fold (a pull request's comments on the file itself). */
    above?: JSX.Element;
    /** A note beside its name, in the colour of something to look at ("Changed since viewed"). */
    mark?: string;
    /** Only the diff's own lines take comments, not the hidden ones shown on request (GitHub takes none there). */
    ownLinesOnly?: boolean;
    stack: Stack;
    closed: boolean;
    split: boolean;
    /** Fixed for the card's life: the session's own folder's diff takes comments. */
    comments?: DiffComments;
    /** A line of its diff being gone to (and its range's last): drawn wherever the view is. */
    spot?: { side: "old" | "new"; line: number; end?: number };
    count?: number;
    flash: number;
    onToggle: (all: boolean) => void;
    onOpen?: () => void;
    /** The whole file in the file viewer, at its first change. */
    onView?: () => void;
    onReveal?: () => void;
    /** Its path to the clipboard: as listed, or (`absolute`) in full. */
    onCopy: (absolute: boolean) => void;
    /** A file whose hunks didn't fit in the list's reply: fetched by itself once drawn. */
    full: (f: Row) => Promise<{ file?: Row; error?: string }>;
    /** The file with every line, for the lines its diff leaves out (lib/diff-expand.ts); not in Cavvy's record of its edits. */
    whole?: (f: Row) => Promise<{ file?: Row; error?: string }>;
    /** In view as the reader opens: drawn at once, not a frame later when the stack sees it near. */
    eager?: boolean;
}) {
    let el!: HTMLElement;
    let body!: HTMLDivElement;
    const [near, setNear] = createSignal(false);
    const [drawn, setDrawn] = createSignal(untrack(() => Boolean(p.eager && !p.closed)));
    /** The diff's height when it was put away, held by the box that stands in for it. */
    const [held, setHeld] = createSignal<number>();
    createEffect(() => {
        if (near() && !p.closed) setDrawn(true);
    });
    const putAway = () => {
        if (!untrack(drawn) || el.querySelector(".dc-box") || el.contains(document.activeElement) || selectionIn(el)) return;
        // Its height while it waited for its hunks says nothing of the diff's.
        setHeld(untrack(() => p.closed || shown().deferred) ? undefined : body.offsetHeight);
        setDrawn(false);
    };
    // Folded: put away once the fold has run (the diff is still there for the animation).
    createEffect(
        on(
            () => p.closed,
            (closed) => {
                if (!closed) return;
                const t = setTimeout(putAway, 450);
                onCleanup(() => clearTimeout(t));
            },
            { defer: true },
        ),
    );
    // Another layout draws every line again at another height.
    createEffect(on(() => p.split, () => setHeld(undefined), { defer: true }));
    onMount(() => p.stack.add(el, p.k, { near: setNear, far: putAway }));
    onCleanup(() => p.stack.remove(el, p.k));
    createEffect(
        on(
            () => p.flash,
            (n) => {
                if (!n) return;
                el.classList.remove("flash");
                void el.offsetWidth;
                el.classList.add("flash");
            },
            { defer: true },
        ),
    );

    // Its hunks, when the list's reply left them out: asked for once the diff is drawn, and again for each new
    // listing (a refresh: the file may have changed even if its counts didn't), not when it's only drawn again.
    // The last ones stay on screen while new ones load, so a comment being written stays with them.
    type Full = { of: Row; file?: Row; error?: string };
    let last: Full | undefined;
    const [full, { refetch }] = createResource<Full, Row>(
        () => drawn() && p.file.deferred && p.file,
        async (f, { refetching }) => (last = !refetching && last?.of === f ? last : { of: f, ...(await p.full(f)) }),
    );
    const [got, setGot] = createSignal<Row>();
    createEffect(() => {
        const r = full();
        if (r?.file) setGot(r.file);
        // Not another listing's lines in place of why this one's didn't come (another view's, kept by the same card).
        else if (r?.error) setGot(undefined);
    });
    const shown = (): Row => (p.file.deferred ? (got() ?? p.file) : p.file);
    // The lines its diff leaves out, opened run by run: the whole file is fetched at the first, and kept while the diff
    // keeps its shape. One fetched again with other hunks starts closed.
    const [opened, setOpened] = createSignal<ReadonlySet<number>>(new Set());
    const [whole, setWhole] = createSignal<Row>();
    const [fetching, setFetching] = createSignal(false);
    const shape = createMemo(() => shapeOf(shown()));
    createEffect(on(shape, () => batch(() => {
        setOpened(new Set<number>());
        setWhole(undefined);
    }), { defer: true }));
    const expanded = createMemo(() => expand(shown(), whole(), opened()));
    const drawnDiff = (): Row => (opened().size && whole() ? { ...shown(), hunks: expanded().hunks } : shown());
    /** The diff's own lines, as objects: the hidden ones shown on request are others. */
    const ownLines = createMemo(() => (p.ownLinesOnly ? new Set(shown().hunks.flatMap((h) => h.lines)) : undefined));
    const given = untrack(() => p.comments);
    const comments: DiffComments | undefined = given && untrack(() => p.ownLinesOnly)
        ? { get list() { return given.list; }, add: given.add, edit: given.edit, remove: given.remove, place: given.place, card: given.card, box: given.box, resume: given.resume, allows: (l) => Boolean(ownLines()?.has(l)) && (given.allows?.(l) ?? true) }
        : given;
    const openGap = async (at: number) => {
        let all = whole();
        if (!all) {
            setFetching(true);
            const was = shape();
            const r = await p.whole!(shown()).finally(() => setFetching(false));
            if (!r.file) return void toast(r.error ?? "Couldn't load the file", "warn");
            if (shape() !== was) return;
            setWhole((all = r.file));
        }
        const next = new Set(opened()).add(at);
        if (expand(shown(), all, next).stale.includes(at)) {
            // The whole file was cut short before this gap's end: it's too long, not changed.
            const g = gaps(shown()).find((x) => x.at === at);
            const reached = Math.max(0, ...all.hunks.flatMap((h) => h.lines.map((l) => l.b ?? 0)));
            return void toast(all.truncated && g && g.newFrom + g.count - 1 > reached ? "Too long to show here." : "The file changed. Refresh to see it.", "warn");
        }
        setOpened(next);
    };
    /** A hunk header's button for the lines hidden before hunk `h` (the number of hunks: after the last). */
    const gap = (h: number) => {
        const g = () => expanded().before[h];
        return (
            <Show when={g()}>
                {(x) => (
                    <button class="dv-gapbtn" disabled={fetching()} onClick={() => void openGap(x().at)}>
                        {fetching() ? "Loading…" : x().count === 1 ? "Show 1 hidden line" : `Show ${x().count.toLocaleString()} hidden lines`}
                    </button>
                )}
            </Show>
        );
    };
    const one = createMemo(() => oneSided(shown()));
    // Drawn apart (its turns' changes, or what was committed on a branch): each piece a diff of its own, under its label.
    const pieces = createMemo(() => pieceDiffs(shown()));
    const rows = () => stackRows(drawnDiff());
    const tag = () => fileTag(p.file);
    const kind = () => kindOf(p.file);
    const toggle = (e: MouseEvent) => {
        if ((e.target as Element).closest(".rv-file-actions")) return;
        // Text picked in the header (its name, say) isn't a click on it.
        if (!document.getSelection()?.isCollapsed && selectionIn(e.currentTarget as Element)) return;
        p.onToggle(e.altKey);
    };
    return (
        <section ref={el} class="cfile rv-file" classList={{ closed: p.closed, instant: !foldsSmoothly(rows()) }} style={{ "--rows": rows(), "--held": held() ? `${held()}px` : undefined }} aria-label={p.file.path}>
            <div class="cfile-head" onClick={toggle}>
                <button
                    class="cfile-toggle"
                    aria-expanded={!p.closed}
                    aria-label={`${p.closed ? "Show" : "Fold"} ${p.file.path}, ${kind().toLowerCase()}`}
                    title={`${p.file.from ? `${p.file.from} → ${p.file.path}` : p.file.path}\n${p.closed ? "Show" : "Fold"} (⌥-click: every file)`}
                    onClick={(e) => {
                        e.stopPropagation();
                        p.onToggle(e.altKey);
                    }}
                >
                    <ChevronRight size={13} class="chev" data-open={!p.closed || undefined} />
                    <span class="path">
                        <Show when={dirOf(p.file.path)}>
                            <span class="path-dir">{dirOf(p.file.path)}</span>
                        </Show>
                        <span class="path-base">{nameOf(p.file.path)}</span>
                    </span>
                    <Show when={tag()}>
                        <span class="rv-file-note">{tag()}</span>
                    </Show>
                    <Show when={p.file.since}>{(since) => <span class="rv-file-note rv-file-since">{SINCE[since()]}</span>}</Show>
                    <Show when={p.mark}>
                        <span class="rv-file-note rv-file-since">{p.mark}</span>
                    </Show>
                </button>
                <Show when={p.count}>
                    {(n) => (
                        <span class="rv-file-comments" title={plural(n(), "comment")} aria-label={plural(n(), "comment")}>
                            <MessageSquare size={12} aria-hidden="true" />
                            {n()}
                        </span>
                    )}
                </Show>
                <Stat added={shown().added} removed={shown().removed} />
                <span class="rv-file-actions">
                    {p.extra}
                    <Show when={p.onView}>
                        <button class="icon-btn icon-btn-sm" title="View file" aria-label={`View ${p.file.path}`} onClick={() => p.onView!()}>
                            <FileText size={13} />
                        </button>
                    </Show>
                    <button class="icon-btn icon-btn-sm" title="Copy path (⌥-click: full path)" aria-label={`Copy the path of ${p.file.path}`} onClick={(e) => p.onCopy(e.altKey)}>
                        <Copy size={13} />
                    </button>
                    <Show when={p.onOpen}>
                        <button class="icon-btn icon-btn-sm" title={`Open in ${editorName() ?? "your editor"}`} aria-label={`Open ${p.file.path} in editor`} onClick={() => p.onOpen!()}>
                            <SquareArrowOutUpRight size={13} />
                        </button>
                    </Show>
                    <Show when={p.onReveal}>
                        <button class="icon-btn icon-btn-sm" title="Reveal in Finder" aria-label={`Reveal ${p.file.path} in Finder`} onClick={() => p.onReveal!()}>
                            <FolderOpen size={13} />
                        </button>
                    </Show>
                </span>
            </div>
            <div class="rf-b">
                <div class="rf-in" ref={body}>
                    <Show when={drawn()} fallback={<Show when={!p.closed}>{<div class="rf-ph" />}</Show>}>
                        {p.above}
                        <Show
                            when={!shown().deferred}
                            fallback={
                                <div class="rf-wait selectable">
                                    <Show when={!full.loading && full()?.error} fallback={<span class="dim">Loading…</span>}>
                                        {full()!.error}{" "}
                                        <button class="link-btn" onClick={() => void refetch()}>
                                            Try again
                                        </button>
                                    </Show>
                                </div>
                            }
                        >
                            <Show
                                when={pieces()}
                                fallback={<DiffView diff={drawnDiff()} split={p.split && !one()} oneSide={one()} windowed comments={comments} spot={p.spot} gap={p.whole ? gap : undefined} tail={!!p.whole && expanded().before.at(-1) !== undefined} />}
                            >
                                <For each={pieces()}>
                                    {(piece) => (
                                        <>
                                            <div class="rv-piece">
                                                <span class="rv-piece-label">{piece.label}</span>
                                                <Stat added={piece.diff.added} removed={piece.diff.removed} />
                                            </div>
                                            <DiffView diff={piece.diff} split={p.split && !oneSided(piece.diff)} oneSide={oneSided(piece.diff)} windowed />
                                        </>
                                    )}
                                </For>
                            </Show>
                        </Show>
                    </Show>
                </div>
            </div>
        </section>
    );
}

/** The diff reader, or the file viewer when a file is open in its place (review().file). */
export function ReviewPane(p: { handle: SessionHandle }) {
    return (
        <Show when={review()?.file} fallback={<DiffReader handle={p.handle} />}>
            <FileViewer handle={p.handle} />
        </Show>
    );
}

function DiffReader(p: { handle: SessionHandle }) {
    const id = () => p.handle.id;
    const [publishRequest, setPublishRequest] = createSignal<string>();
    createEffect(on(id, () => setPublishRequest(undefined)));
    const saved = lastView.get(p.handle.id);
    /** A request for a file or a view (a turn's Review changes, the side panel's files) is about the session's own folder, unless it names another worktree. */
    const asksOwn = (r: ReturnType<typeof review>) => Boolean(r && r.worktree === undefined && (r.scope || r.turnId !== undefined || r.path));
    const opened = (c: ReviewPlace, r: ReturnType<typeof review>): ReviewPlace => {
        // A turn's card naming another worktree it worked in: that worktree, on what the turn did there (or its branch);
        // the header's or the side panel's, where the session works: on the view counted there (workView).
        if (r?.worktree !== undefined) return requestWorktree(c, r.worktree, r.scope ?? (r.worktree === agentIn() ? counted() : undefined));
        const here = asksOwn(r) ? pickWorktree(c, undefined) : c;
        return r?.scope ? pickScope(here, r.scope) : here;
    };
    // Which folder, view and base: the session's own, or another worktree's (lib/worktree-work.ts); kept per session while the app runs.
    // First opened while the agent works in another worktree: that one.
    // Or, when it hasn't moved, the one the session's latest changes are in (SessionState.workedIn). A memo: a new
    // workedIn for the same worktree (its branch renamed) isn't a move.
    const agentIn = createMemo(() => whereWorks(p.handle.view.state)?.path);
    // The view counted there (workView): memos, so only a change moves the reader.
    const counted = createMemo(() => workView(p.handle.view.state));
    // Not opened before: This session (Uncommitted until it has something to show), or its branch where its own folder is a
    // worktree it made on a branch of its own (SessionState.ownBranch).
    const start: ReviewPlace = saved ? { worktree: saved.worktree, scope: saved.scope ?? "session", base: saved.base, own: saved.own } : followAgent({ scope: p.handle.view.state.ownBranch ? "branch" : "session" }, agentIn(), undefined, counted());
    const [place, setPlace] = createSignal<ReviewPlace>(opened(start, review()));
    // The session moving while the reader is open: it follows. Where it was is kept from the start (a deferred `on` doesn't).
    let was = untrack(agentIn);
    createEffect(on([agentIn, counted], ([now, there]) => {
        const from = was;
        was = now;
        // Where it works hasn't moved (its first changes there are in): the reader moves only if it's looking there.
        setPlace((c) => (now === from && c.worktree !== now ? c : followAgent(c, now, from, there)));
    }, { defer: true }));
    const scope = () => place().scope;
    const base = () => place().base;
    /** Another worktree being looked at; undefined for the session's own folder. */
    const worktree = () => place().worktree;
    const away = () => worktree() !== undefined;
    const setBase = (b: string | undefined) => setPlace((c) => ({ ...c, base: b }));
    const [turnId, setTurnId] = createSignal<number | undefined>(review()?.turnId ?? saved?.turnId);
    /** The Commit view's commit: the last one, until another is picked. */
    const [commitSha, setCommitSha] = createSignal<string | undefined>(saved?.commit);
    /** The file asked for (the side panel's row, a turn's card): scrolled to once it's listed, or fetched by itself. */
    const [picked, setPicked] = createSignal<ReviewPick>();
    /** A pick still to scroll to. */
    const [jump, setJump] = createSignal<ReviewPick>();
    const asPick = (r: { path?: string; token?: string } | undefined): ReviewPick | undefined => (r?.path !== undefined ? { path: r.path, ...(r.token ? { token: r.token } : {}) } : undefined);
    const ask = (pick: ReviewPick | undefined) => batch(() => {
        setPicked(pick);
        setJump(pick);
    });
    // Start on the file and view it was opened for; a new request moves there.
    createEffect(
        on(
            review,
            (r) => {
                setPlace((c) => opened(c, r));
                if (r?.turnId !== undefined) setTurnId(r.turnId);
                ask(asPick(r));
            },
            { defer: true },
        ),
    );
    ask(asPick(review()));
    createEffect(() => lastView.set(id(), { scope: scope(), base: base(), turnId: turnId(), commit: commitSha(), worktree: worktree(), own: place().own }));

    /** The view picked, as shown: This session is Uncommitted until the server says it has something to show (an older server never does). */
    // Another worktree's This session is offered only where the session changed files (viewMenu).
    const viewScope = (): ReviewScope => (away() ? scope() : shownFor(scope(), sessionShown(id())));
    const gitScope = (): GitScope => (viewScope() === "cavvy" ? "uncommitted" : (viewScope() as GitScope));
    const commitOf = () => (gitScope() === "commit" ? commitSha() : undefined);
    readerOpened();
    const [git] = useGitChanges(() => p.handle, gitScope, () => (gitScope() === "branch" ? base() : undefined), () => (gitScope() === "turn" ? turnId() : undefined), worktree, commitOf, { first: true });

    // The repository's worktrees: listed once, and again each time the view menu opens, on Refresh, and when the
    // worktree looked at fails to load, so one that's been removed falls back to the session's folder.
    // (Not with each refresh of the diff: the list counts commits in every worktree.)
    const [listing, { refetch: refetchWorktrees }] = createResource(
        () => sessionReadReady(p.handle) && { id: id() },
        async ({ id }): Promise<{ list?: SessionWorktreeInfo[]; error?: string }> => {
            try {
                return { list: await rpc.call("session.worktrees", { id }) };
            } catch (e) {
                return { error: e instanceof Error ? e.message : String(e) };
            }
        },
    );
    /** The worktree looked at that went away, named until another is picked. */
    const [gone, setGone] = createSignal<string>();
    createEffect(() => {
        const list = listing()?.list;
        const was = untrack(worktree);
        if (!list || was === undefined) return;
        const next = keepWorktree(untrack(place), list);
        if (next.worktree === was) return;
        setGone(was);
        setPlace(next);
        ask(undefined);
    });
    // Its diff failing (the folder deleted, say): check whether it's still there.
    createEffect(on(() => away() && git()?.error, (e) => e && void refetchWorktrees(), { defer: true }));
    const chooseWorktree = (w: string | undefined) => {
        if (w === worktree()) return;
        batch(() => {
            setGone(undefined);
            ask(undefined);
            setPlace((c) => pickWorktree(c, w));
        });
    };
    const chooseScope = (v: ReviewScope) => batch(() => {
        ask(undefined);
        setPlace((c) => pickScope(c, v));
    });
    const chooseTurn = (t: number) => batch(() => {
        ask(undefined);
        setTurnId(t);
        // In another worktree: one of the turns that worked there (the menu lists no other).
        setPlace((c) => (away() ? { ...c, scope: "turn" } : pickScope(c, "turn")));
    });
    /** What works in each worktree: the sessions in it, and the sub-agents the server found there. */
    const work = () => worktreeWork(listing()?.list ?? [], app.sessions, { home: app.hello?.homeDir, self: id() });
    /** Outside a Git repository, Cavvy's own record is all there is. */
    const noRepo = () => git()?.repo === false;
    const shownScope = (): ReviewScope => (noRepo() && !away() ? "cavvy" : viewScope());
    /** The diff on screen is the session's own folder's (not the answer for another worktree, still shown while the session's loads). */
    const own = () => ownOnScreen(worktree(), shownScope(), git());
    /** The folder the files on screen are relative to. */
    const shownRoot = () => (own() ? p.handle.view.state.cwd : (git()?.worktree ?? worktree() ?? p.handle.view.state.cwd));
    const [cavvy, { refetch: refetchCavvy }] = createResource(
        () => sessionReadReady(p.handle) && shownScope() === "cavvy" && { id: id(), n: p.handle.view.state.filesChanged, edits: p.handle.view.state.edits, busy: p.handle.view.state.busy, outside: changedOutside() },
        ({ id }) =>
            rpc.call("session.changes", { id }).catch((e) => {
                if (sessionReadReady(p.handle)) reportError(e);
                return { files: [], added: 0, removed: 0, tracked: true };
            }),
    );
    const view = () => (shownScope() === "cavvy" ? cavvy() : git());
    const loading = () => (shownScope() === "cavvy" ? cavvy.loading : git.loading);
    const files = (): Row[] => view()?.files ?? [];
    const more = () => (shownScope() !== "cavvy" && git()?.more) || 0;
    const error = () => (shownScope() !== "cavvy" ? git()?.error : undefined);
    /** Commit opens the Commit dialog with every file; it picks from there. A collapsed folder or a nested repository can't be. */
    const commitPaths = () => files().filter((f) => f.kind !== "folder" && f.kind !== "repo").map(key);
    const commitDisabled = () => commitUnavailable(p.handle) ?? (loading() ? "Loading changes" : error() ? "Refresh first" : !commitPaths().length ? "Nothing to commit" : undefined);
    /**
     * Commit in This session, whose list has what's committed too: what's left to commit is read as the button is
     * pressed (never while a reply streams), and the dialog opens with all of it, or a toast says there's nothing.
     */
    let readingLeft = false;
    const commitLeft = async () => {
        // Pressed twice: one read, one dialog.
        if (readingLeft) return;
        readingLeft = true;
        try {
            const asked = id();
            const left = await fetchGitChanges(asked, "uncommitted");
            // Another session shown, or a reply begun, meanwhile.
            if (id() !== asked || commitUnavailable(p.handle)) return;
            // A read that failed, or a folder that's no longer a repository: the dialog says so.
            if (left.repo && !left.error && !left.files.some((f) => f.kind !== "folder" && f.kind !== "repo")) return void toast("Nothing to commit");
            setCommitRequest({ id: asked });
        } finally {
            readingLeft = false;
        }
    };

    const absolute = (path: string) => {
        const full = path.startsWith("/") ? path : path.startsWith("~/") && app.hello?.homeDir ? `${app.hello.homeDir}/${path.slice(2)}` : `${shownRoot()}/${path}`;
        // Files elsewhere in the repository come as ../path.
        const parts: string[] = [];
        for (const part of full.split("/")) {
            if (part === "..") parts.pop();
            else if (part !== ".") parts.push(part);
        }
        return parts.join("/") || "/";
    };
    /** Turn cards name files relative to the folder or absolutely; the lists, relative (../ for the rest of the repository). */
    const same = (a: string, b: string) => absolute(a) === absolute(b);
    const listedPick = createMemo(() => {
        const want = picked();
        return want ? findPick(files(), want, same) : undefined;
    });
    // Asked for a file the list doesn't hold (past its 300): fetched by itself, and shown above the rest. Its
    // answer counts only for the view, base and path it was asked for; the resource keeps its last.
    /** The pick in the view it's asked for in, as a key. */
    const pickView = () => {
        const want = picked();
        return want && JSON.stringify([id(), gitScope(), base(), turnId(), commitOf(), worktree(), pickKey(want)]);
    };
    const unlistedKey = () => (shownScope() !== "cavvy" && view() && !listedPick() ? pickView() : undefined);
    // Once the list has held the pick, its leaving the list (a commit, say) ends the asking (lib/review-pick.ts).
    let held: string | undefined;
    createEffect(() => {
        const key = pickView();
        if (listedPick()) held = pickHeld(held, key, true, git.loading);
        else if (pickGone(held, key, false, git.loading)) {
            held = undefined;
            setPicked(undefined);
        }
    });
    const [unlisted, { refetch: refetchUnlisted }] = createResource(
        () => {
            if (!sessionReadReady(p.handle)) return false;
            const key = unlistedKey();
            return key ? { key, id: id(), scope: gitScope(), base: base(), turnId: turnId(), commit: commitOf(), worktree: worktree(), pick: picked()! } : false;
        },
        async (k) => {
            // A handle goes as one, never as a file's name.
            const q = pickParams(k.pick);
            const r = await fetchGitChanges(k.id, k.scope, k.base, q.path, k.turnId, k.worktree, q.pathToken, { commit: k.commit });
            const f = r.files[0];
            return { key: k.key, file: f, error: r.error ?? (f ? undefined : "No changes in this view") };
        },
    );
    const asked = () => {
        const u = unlisted();
        return u && u.key === unlistedKey() ? u : undefined;
    };
    /** The requested file isn't in the list: it's shown on its own, or why it can't be. */
    const askedFor = () => unlistedKey() !== undefined;
    // A file whose hunks didn't fit in the list's reply, fetched on its own (for the card that draws it).
    // `whole`: with every line as context, for the lines its diff leaves out.
    const fetchFull = (f: Row, whole = false) => {
        const k = { id: id(), scope: gitScope(), base: base(), turnId: turnId(), worktree: worktree(), commit: commitOf() };
        return fetchGitChanges(k.id, k.scope, k.base, f.path, k.turnId, k.worktree, f.pathToken, { commit: k.commit, full: whole }).then((r) => {
            const got = r.files[0];
            return { file: got && !got.deferred ? got : undefined, error: r.error ?? (got ? "Couldn't load this diff." : "No longer changed. Refresh.") };
        });
    };
    const loadLog = () => rpc.call("session.gitLog", { id: id(), ...(worktree() !== undefined ? { worktree: worktree() } : {}) });
    /** A commit picked (beside Branch's base, or in the Commit view): that commit, in the Commit view. */
    const chooseCommit = (sha: string) => batch(() => {
        ask(undefined);
        setCommitSha(sha);
        setPlace((c) => pickScope(c, "commit"));
    });
    const copyPath = async (f: Row, full: boolean) => {
        if (await copyText(full ? absolute(f.path) : f.path)) toast(full ? "Full path copied" : "Path copied", "success");
    };
    // A failed Branch view (no main branch to default to) still needs branches to pick from.
    const [fallback] = createResource(
        () => (sessionReadReady(p.handle) && gitScope() === "branch" && git()?.error && !git()?.bases.length ? { id: id(), worktree: worktree() } : false),
        (k) => fetchGitChanges(k.id, "uncommitted", undefined, undefined, undefined, k.worktree),
    );
    const bases = () => (git()?.bases.length ? git()!.bases : (fallback()?.bases ?? []));
    /** The picked base's name to show: a handle (a name shown redacted) never is; its listed name is, if known. */
    const baseLabel = () => {
        const b = base();
        if (!b?.startsWith("git:")) return b;
        const i = (git()?.bases.length ? git()!.baseTokens : fallback()?.baseTokens)?.indexOf(b) ?? -1;
        return i >= 0 ? bases()[i] : undefined;
    };

    const refresh = () => {
        // Every view of it (the header's Changes too), not this one only.
        refreshGitChanges();
        if (away()) void refetchWorktrees();
        if (shownScope() === "cavvy") void refetchCavvy();
    };

    /** A file's comments: by its handle when its name was shown redacted (another may show the same), else by name. They wait in this session's composer until the next message. */
    const commentsFor = (f: Row): DiffComments => ({
        get list() {
            return reviewComments.list(id()).filter((c) => (f.pathToken ? c.fileKey === f.pathToken : !c.fileKey && same(c.path, f.path)));
        },
        add: (lines, text, around) => {
            const c = buildComment({ id: newCommentId(), path: f.path, ...(f.pathToken ? { fileKey: f.pathToken } : {}), lines, text, ...around });
            if (c) reviewComments.add(id(), c);
        },
        edit: (commentId, text) => reviewComments.edit(id(), commentId, text),
        remove: (commentId) => reviewComments.remove(id(), [commentId]),
    });
    /** How many comments each listed file has. */
    const commentCounts = createMemo(() => {
        const out = new Map<string, number>();
        // Another worktree's files take no comments, and the session's don't belong on them.
        if (!own()) return out;
        for (const c of reviewComments.list(id())) {
            const k = c.fileKey ?? absolute(c.path);
            out.set(k, (out.get(k) ?? 0) + 1);
        }
        return out;
    });
    const countOf = (f: Row) => commentCounts().get(f.pathToken ?? absolute(f.path));

    const count = () => {
        const n = files().length + more();
        const plus = shownScope() !== "cavvy" && git()?.moreAtLeast ? "+" : "";
        return plus ? `${n.toLocaleString()}+ files` : plural(n, "file");
    };
    const moreLabel = () => (more() ? `${more().toLocaleString()}${git()?.moreAtLeast ? "+" : ""} more not shown` : undefined);
    const branchLabel = () => git()?.head?.branch ?? (git()?.head?.sha ? `HEAD ${git()!.head!.sha!.slice(0, 7)}` : "HEAD");
    const empty = () => {
        const v = view();
        if (!v) return undefined;
        if (shownScope() === "cavvy") return v.tracked === false ? "Not saved yet" : "No changes yet";
        if (shownScope() === "branch") return `No changes vs ${git()?.base?.ref ?? "its base"}`;
        if (shownScope() === "commit") return git()?.repo === false ? undefined : "No changes in this commit";
        if (shownScope() === "turn" || shownScope() === "last-turn") return git()?.incomplete ? "Snapshot incomplete" : "No changes in this turn";
        if (shownScope() === "session") return git()?.incomplete ? "Snapshot incomplete" : "No changes in this session";
        return "Nothing to commit";
    };
    // The Branch view's base as last read: another view's answer (a commit's) doesn't carry one, and the menu keeps saying it.
    const [seenBase, setSeenBase] = createSignal<string>();
    createEffect(() => {
        const b = git()?.base?.ref ?? git()?.defaultBase;
        if (b) setSeenBase(b);
    });
    const menu = createMemo(() => viewMenu({ place: place(), turnId: turnId(), repo: !noRepo(), reason: git()?.reason, turns: git()?.turns, busy: p.handle.view.state.busy, branch: git()?.head ? branchLabel() : undefined, base: git()?.base?.ref ?? baseLabel() ?? git()?.defaultBase ?? seenBase(), session: away() || sessionShown(id()) }));
    /** The branch of the worktree looked at, for the chip and the notice. */
    const awayBranch = () => {
        const w = worktree();
        if (w === undefined) return undefined;
        const listed = listing()?.list?.find((x) => x.path === w);
        return listed ? worktreeLabel(listed) : (git()?.head?.branch ?? nameOf(w));
    };

    // ---- The stack: which files are folded, the one asked for scrolled to and flashed.
    /** Folded files, by card. Kept as views change: the same file folded in one stays folded in the next. */
    const [closed, setClosed] = createSignal<ReadonlySet<string>>(new Set());
    const [flash, setFlash] = createSignal<{ k: string; n: number }>();
    const stack = createStack();
    let scroller!: HTMLDivElement;
    let listEl!: HTMLDivElement;
    onMount(() => stack.attach(scroller, listEl));
    onCleanup(() => stack.detach());
    /** A card per file and folder: the same file in another worktree is another card (it takes no comments). */
    const cardKey = (f: Row) => JSON.stringify([own() ? null : shownRoot(), key(f)]);
    const ASKED = "asked";
    // By key, not by the file's object: a refresh (an edit landing, a turn ending) updates each diff in place,
    // so a comment being written, the scroll and the focus all stay.
    const sameKeys = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k, i) => k === b[i]);
    const keys = createMemo(() => files().map(cardKey), [], { equals: sameKeys });
    const byKey = createMemo(() => new Map(files().map((f) => [cardKey(f), f] as const)));
    /** The files in the first screenful, by their rows: drawn as their cards are made. */
    const eager = createMemo(() => {
        const out = new Set<string>();
        let y = 0;
        const room = untrack(() => scroller?.clientHeight) || 900;
        for (const f of files()) {
            if (y > room) break;
            out.add(cardKey(f));
            y += CARD_PX + stackRows(f) * ROW_PX;
        }
        return out;
    });
    // Cards made so far: the first screen's and a few more at once, then a part a frame, so a 300-file
    // view opens like a one-file one. Another view starts over (keeping the cards it still lists).
    const [made, setMade] = createSignal(0);
    const first = () => untrack(eager).size + FIRST_CARDS;
    createEffect(on(() => [shownScope(), base(), turnId(), commitOf(), worktree()], () => setMade(0), { defer: true }));
    createEffect(on(() => keys().length > 0 && made() === 0, (start) => start && setMade(first())));
    createEffect(() => {
        const m = made();
        if (!m || m >= keys().length) return;
        const f = requestAnimationFrame(() => setMade(m + MORE_CARDS));
        onCleanup(() => cancelAnimationFrame(f));
    });
    // A card still listed in another view (another base, say) stays as it is, a comment being written with it;
    // the rest are made a part at a time again.
    const madeKeys = createMemo<readonly string[]>(
        (was) => {
            const kept = new Set(was);
            return keys().filter((k, i) => i < made() || kept.has(k));
        },
        [],
        { equals: sameKeys },
    );
    const setFold = (ks: readonly string[], fold: boolean) =>
        setClosed((old) => {
            const next = new Set(old);
            for (const k of ks) fold ? next.add(k) : next.delete(k);
            return next;
        });
    /** Folding the file being read (its header stuck), or every file: the file at the top stays at the top. */
    const toggle = (k: string, all: boolean) => {
        const fold = !closed().has(k);
        const top = all ? stack.top() : stack.card(k);
        if (top && top.offsetTop < scroller.scrollTop) scroller.scrollTop = top.offsetTop;
        setFold(all ? [...keys(), ...(asked()?.file ? [ASKED] : [])] : [k], fold);
    };
    const jumpTo = (k: string, smooth: boolean) => {
        setFold([k], false);
        const i = keys().indexOf(k);
        if (i >= made()) setMade(i + 1);
        requestAnimationFrame(() => {
            const el = stack.card(k);
            if (!el) return;
            stack.scrollTo(el, smooth);
            setFlash((f) => ({ k, n: (f?.n ?? 0) + 1 }));
        });
    };
    // A file asked for: scrolled to once its card is there (listed, or fetched by itself above the rest).
    // Not against the last view's answer, still shown while the new one loads: its cards are about to go.
    createEffect(() => {
        if (!jump() || loading()) return;
        const f = listedPick();
        const there = f ? cardKey(f) : asked()?.file ? ASKED : undefined;
        if (!there) return;
        setJump(undefined);
        jumpTo(there, false);
    });

    const card = (k: string, f: () => Row, comments: DiffComments | undefined) => (
        <FileCard
            k={k}
            file={f()}
            stack={stack}
            closed={closed().has(k)}
            split={reviewSplit()}
            comments={comments}
            count={countOf(f())}
            flash={flash()?.k === k ? flash()!.n : 0}
            onToggle={(all) => toggle(k, all)}
            // The editor opens files in the session's folders only (fs.open confines it); another worktree's file can be revealed in Finder.
            onOpen={own() && changeOf(f()) !== "deleted" && f().kind !== "repo" && f().kind !== "submodule" ? () => void openInEditor(absolute(f().path), undefined, { gitToken: f().pathToken }) : undefined}
            // The viewer reads the session's folder as it is now: not another worktree's file, a deleted one, or a commit's.
            onView={own() && !commitOf() && !f().pathToken && changeOf(f()) !== "deleted" && f().kind !== "repo" && f().kind !== "submodule" ? () => viewFile(f().path, f().hunks[0]?.newStart ?? f().at) : undefined}
            onReveal={revealsIn(id()) ? () => void (f().pathToken ? openInEditor("", undefined, { gitToken: f().pathToken, editor: "finder" }) : revealPath(absolute(f().path))).catch(reportError) : undefined}
            full={fetchFull}
            whole={shownScope() !== "cavvy" ? (x) => fetchFull(x, true) : undefined}
            onCopy={(abs) => void copyPath(f(), abs)}
            eager={eager().has(k) || (jump() !== undefined && listedPick() !== undefined && cardKey(listedPick()!) === k)}
        />
    );

    return (
        <section class="rv review" data-full={panelFull() || undefined} aria-label="Review changes">
            <Show when={shellLayout().inspector.mode === "dock"}>
                <ReviewResizer />
            </Show>
            <header class="rv-bar">
                <button class="icon-btn rv-back" title={prefs.panel ? "Back to the side panel (Esc)" : "Close (Esc)"} aria-label="Close review" onClick={() => setReview(undefined)}>
                    <Show when={prefs.panel} fallback={<X size={16} />}>
                        <ArrowLeft size={16} />
                    </Show>
                </button>
                <ViewMenu
                    label={viewLabel(shownScope(), turnId(), git()?.turns)}
                    away={awayBranch()}
                    menu={menu()}
                    worktreesShown={!noRepo() || away()}
                    value={worktree()}
                    worktrees={listing()?.list}
                    loading={listing.loading}
                    error={listing()?.error}
                    work={work}
                    onOpen={() => void refetchWorktrees()}
                    onView={chooseScope}
                    onTurn={chooseTurn}
                    onWorktree={chooseWorktree}
                />
                <Show when={shownScope() === "commit"}>
                    <CommitPicker value={git()?.commit} load={loadLog} onPick={chooseCommit} />
                </Show>
                <Show when={shownScope() === "branch"}>
                    <BasePicker value={git()?.base?.ref ?? baseLabel() ?? git()?.defaultBase} current={git()?.base ? (git()!.base!.refToken ?? git()!.base!.ref) : (base() ?? git()?.defaultBaseToken ?? git()?.defaultBase)} bases={bases()} tokens={git()?.bases.length ? git()!.baseTokens : fallback()?.baseTokens} onPick={setBase} />
                    {/* One of the branch's commits by itself: the Commit view. */}
                    <CommitPicker load={loadLog} onPick={chooseCommit} />
                </Show>
                <Show when={files().length}>
                    <FilesMenu label={count()} files={files()} more={moreLabel()} comments={countOf} onJump={(f) => jumpTo(cardKey(f), true)} onFoldAll={(fold) => {
                        const top = stack.top();
                        if (fold && top && top.offsetTop < scroller.scrollTop) scroller.scrollTop = top.offsetTop;
                        setFold([...keys(), ...(asked()?.file ? [ASKED] : [])], fold);
                    }} />
                </Show>
                <span class="grow" />
                <Show when={files().length}>
                    <span class="stat rv-total" title={`${count()}, +${view()?.added ?? 0} −${view()?.removed ?? 0} in all`}>
                        <Counts added={view()?.added} removed={view()?.removed} />
                    </span>
                </Show>
                <Show when={shownScope() !== "cavvy"}>
                    <WhitespaceToggle />
                </Show>
                <SplitToggle />
                <button class="icon-btn" title="Refresh" aria-label="Refresh" disabled={loading()} onClick={refresh}>
                    <Show when={loading()} fallback={<RefreshCw size={14} />}>
                        <Spinner size={14} />
                    </Show>
                </button>
            </header>
            <div ref={scroller} class="insp-body rv-body" aria-busy={loading()}>
                <div class="rv-notes">
                    <Show when={away()}>
                        <div class="note selectable" role="status">
                            <GitBranch size={13} />
                            <span class="note-body">
                                Viewing <code>{awayBranch()}</code>, read-only.
                            </span>
                            <button class="link-btn" onClick={() => chooseWorktree(undefined)}>
                                Back to the session's folder
                            </button>
                        </div>
                    </Show>
                    {/* Mounted with Push (its dialog is PublishStatus's); its note shows in Branch view. */}
                    <Show when={git()?.repo && own()}>
                        <PublishStatus handle={p.handle} shown={shownScope() === "branch"} request={publishRequest()} onClose={() => setPublishRequest(undefined)} />
                    </Show>
                    <Show when={noRepo() && !away() && git()?.reason}>
                        <div class="note selectable">
                            <span class="note-body">{git()!.reason}</span>
                        </div>
                    </Show>
                    <Show when={gone()}>
                        {(w) => (
                            <div class="note selectable" data-tone="amber" role="status">
                                <span class="note-body">
                                    <code>{w()}</code> is gone. Showing this folder.
                                </span>
                            </div>
                        )}
                    </Show>
                    {/* External Git history excluded from this turn or session view (merges, pulls, rebases, switches, resets). */}
                    <Show when={shownScope() !== "cavvy" && git()?.setAside}>
                        {(line) => (
                            <div class="note selectable" role="status">
                                <span class="note-body">{line()}</span>
                            </div>
                        )}
                    </Show>
                    {/* A problem with the turn's snapshot, in one line; what Git or the snapshot said, on hover. */}
                    <Show when={shownScope() !== "cavvy" && (git()?.incomplete || git()?.notes?.length) ? incompleteLine(git()?.notes) : undefined}>
                        {(line) => (
                            <div class="note selectable" data-tone="amber" role="status" title={line().detail}>
                                <span class="note-body">{git()?.incomplete ? line().text : (git()?.notes?.[0] ?? line().text)}</span>
                            </div>
                        )}
                    </Show>
                    <Show when={askedFor() && !asked()?.file}>
                        <div class="note selectable">
                            <Show when={!unlisted.loading && asked()?.error} fallback={<span class="note-body dim">Loading…</span>}>
                                <span class="note-body">
                                    {picked()?.path}: {asked()!.error}
                                </span>
                                <button class="link-btn" onClick={() => void refetchUnlisted()}>
                                    Try again
                                </button>
                            </Show>
                        </div>
                    </Show>
                </div>
                <div ref={listEl} class="rv-list">
                    {/* By the pick, not the file's object: fetched again, the same file updates in place. */}
                    <Show when={asked()?.file && JSON.stringify([own() ? null : shownRoot(), pickKey(picked()!)])} keyed>
                        {(k) => {
                            let last = asked()!.file!;
                            const f = () => (last = asked()?.file ?? last);
                            return card(ASKED, f, JSON.parse(k)[0] === null ? commentsFor(f()) : undefined);
                        }}
                    </Show>
                    <For each={madeKeys()}>
                        {(k) => {
                            let last = byKey().get(k)!;
                            const f = () => (last = byKey().get(k) ?? last);
                            const [wt] = JSON.parse(k) as [string | null, string];
                            return card(k, f, wt === null ? commentsFor(f()) : undefined);
                        }}
                    </For>
                </div>
                <Show when={moreLabel()}>
                    <div class="rv-more">{moreLabel()}</div>
                </Show>
                <Show when={!files().length && !asked()?.file}>
                    <Show when={!error()} fallback={<ErrorNote error={error()!} base={base()} onReset={() => setBase(undefined)} />}>
                        <div class="blank selectable">
                            <Show when={view()} fallback={<p class="blank-title">Loading…</p>}>
                                <p class="blank-title">{empty()}</p>
                            </Show>
                        </div>
                    </Show>
                </Show>
            </div>
            <Show when={!noRepo() && own()}>
                <footer class="rv-foot">
                    <span class="grow" />
                    <Show when={shownScope() === "uncommitted"}>
                        <span title={commitDisabled()}>
                            <button class="btn" disabled={Boolean(commitDisabled())} onClick={() => setCommitRequest({ id: id(), paths: commitPaths() })}>
                                Commit…
                            </button>
                        </span>
                    </Show>
                    <Show when={shownScope() === "session"}>
                        <span title={commitUnavailable(p.handle)}>
                            <button class="btn" disabled={Boolean(commitUnavailable(p.handle))} onClick={() => void commitLeft()}>
                                Commit…
                            </button>
                        </span>
                    </Show>
                    <span title={commitUnavailable(p.handle)?.replace(/committing/g, "pushing")}>
                        <button class="btn btn-primary" disabled={Boolean(commitUnavailable(p.handle))} onClick={() => setPublishRequest(id())}>
                            Push…
                        </button>
                    </span>
                </footer>
            </Show>
        </section>
    );
}

function ErrorNote(p: { error: string; base?: string; onReset: () => void }) {
    return (
        <div class="rv-error selectable" role="alert">
            <CircleAlert size={18} />
            <p class="rv-error-title">Couldn't read the changes</p>
            <p class="rv-error-detail">{p.error}</p>
            <Show when={p.base}>
                <button class="btn btn-sm" onClick={() => p.onReset()}>
                    Compare with the main branch
                </button>
            </Show>
        </div>
    );
}
