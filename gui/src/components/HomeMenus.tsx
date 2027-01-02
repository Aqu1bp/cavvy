// Home's menus (Home.tsx, WorktreePicker.tsx): the project, the branch or worktree, and what a worktree of its own
// starts from. A line for each choice, with what tells it from the others at the far end. Not in the startup bundle: fetched as the pointer reaches what opens them.

import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { Check, FolderDown, FolderOpen, GitPullRequest, Plus, Search, Trash2 } from "lucide-solid";
import type { GitBranchList, ProjectInfo, SessionSummary, WorktreeInfo } from "@shared/protocol";
import { NO_PROJECT, recentProjects } from "../lib/home-project";
import { isNoProject, reportError } from "../state/app";
import { openNoProject } from "../state/no-project";
import { menuIndex } from "../lib/menu";
import { findStart, startRows, type StartRow, type UsualStart } from "../lib/start-rows";
import { findWorktrees, worktreeRows, type WorktreeRow } from "../lib/worktree-rows";
import { Menu } from "./ui/Menu";
import "../styles/review.css";

// For those that fetch it with this (WorktreePicker.tsx).
export { openNoProject };
/** `open`: what opens the new folder, when it isn't Home as it is (setting up). */
export const openClone = (open?: (path: string) => unknown) => import("./CloneDialog").then((m) => m.openClone(open), reportError);

/** All the same, and all opening downwards: in a short window the list gets shorter (minHeight) instead. */
const WIDTH = 380;

/** A place, at a line's end: too long, it keeps its last folders. */
const Where = (p: { path: string }) => <span class="menu-item-note menu-where path-end"><bdi dir="ltr">{p.path}</bdi></span>;

const Tick = (p: { on: boolean }) => <span class="menu-check">{p.on && <Check size={14} />}</span>;

export function ProjectMenu(p: { open: boolean; anchor: () => HTMLElement | undefined; onClose: () => void; projects: readonly ProjectInfo[]; value?: string; home?: string; onPick: (path: string) => void; onBrowse: () => void }) {
    return (
        <Menu label="Recent projects" open={p.open} anchor={p.anchor} onClose={p.onClose} width={WIDTH} minHeight={150} align="end" class="home-menu">
            <div class="home-menu-body">
                <div class="home-menu-list">
                    <For each={recentProjects(p.projects, p.home)} fallback={<p class="menu-none">No projects yet.</p>}>
                        {(pr) => (
                            <button role="menuitemradio" aria-checked={pr.path === p.value} class="menu-item" title={pr.path} onClick={() => p.onPick(pr.path)}>
                                <Tick on={pr.path === p.value} />
                                <span class="menu-item-name">{pr.name}</span>
                                {pr.where && <Where path={pr.where} />}
                            </button>
                        )}
                    </For>
                </div>
                <div class="home-menu-part">
                    <button role="menuitemradio" aria-checked={isNoProject(p.value)} class="menu-item" onClick={() => (p.onClose(), void openNoProject())}>
                        <Tick on={isNoProject(p.value)} />
                        <span class="menu-item-name">{NO_PROJECT}</span>
                    </button>
                    <button role="menuitem" class="menu-item" onClick={p.onBrowse}>
                        <FolderOpen size={14} />
                        <span class="menu-item-name">Open folder…</span>
                    </button>
                    <button role="menuitem" class="menu-item" onClick={() => (p.onClose(), void openClone())}>
                        <FolderDown size={14} />
                        <span class="menu-item-name">Clone from a Git URL…</span>
                    </button>
                </div>
            </div>
        </Menu>
    );
}

/** More than this many worktrees: a search over them. */
const FEW = 8;

/** Listed again as its menu opens: a line that's the same is the same one, so it keeps its place and the keyboard's. */
const keep = <T,>(next: T[], before: readonly T[]): T[] => {
    const had = new Map(before.map((r) => [JSON.stringify(r), r]));
    return next.map((r) => had.get(JSON.stringify(r)) ?? r);
};

/** A searchable menu's keys: `box` is its body, `input` its search field while there is one. */
function searchable(box: () => HTMLElement | undefined, input: () => HTMLInputElement | undefined, q: () => string) {
    const field = () => (input()?.isConnected ? input() : undefined);
    const stops = () => [...(box()?.querySelectorAll<HTMLElement>("input, .menu-item:not(:disabled)") ?? [])];
    // Up and down go through every line, the search field before the first; Enter there takes the first match.
    const onKey = (e: KeyboardEvent) => {
        const at = document.activeElement as HTMLElement;
        if (e.key === "ArrowDown" || e.key === "ArrowUp" || (at !== field() && (e.key === "Home" || e.key === "End"))) {
            e.preventDefault();
            const all = stops();
            // From a row's bin, on from its row; a missing one's row is no stop, so up from its bin is the one before.
            const here = all.includes(at) ? at : all.findLast((s) => s.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING);
            const before = e.key === "ArrowUp" && here && here !== at && !at.parentElement?.contains(here);
            const next = before ? here : all[menuIndex(all.length, all.indexOf(here!), e.key)];
            next?.focus({ preventScroll: true });
            next?.scrollIntoView({ block: "nearest" });
        } else if (e.key === "Enter" && at === field()) {
            e.preventDefault();
            if (q().trim()) box()?.querySelector<HTMLElement>(".home-menu-list .menu-item:not(:disabled)")?.click();
        } else if (field() && at !== field() && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) field()?.focus();
    };
    const first = () => field() ?? box()?.querySelector<HTMLElement>(':is([aria-checked="true"], [aria-selected="true"])') ?? undefined;
    return { onKey, first };
}

const Find = (p: { ref: (el: HTMLInputElement) => void; q: string; onQ: (q: string) => void; what: string }) => (
    <label class="rv-search">
        <Search size={13} />
        <input ref={p.ref} value={p.q} onInput={(e) => p.onQ(e.currentTarget.value)} placeholder={`Search ${p.what}…`} aria-label={`Search ${p.what}`} spellcheck={false} />
    </label>
);

export function WorktreeMenu(p: {
    open: boolean;
    anchor: () => HTMLElement | undefined;
    onClose: () => void;
    /** Undefined while this folder's are first listed. */
    worktrees?: WorktreeInfo[];
    error?: string;
    /** On the machine Home is on: what was worked in last comes first. */
    sessions: readonly SessionSummary[];
    home?: string;
    /** A worktree of its own is offered, and whether it's the choice. */
    offered: boolean;
    own: boolean;
    onOwn: () => void;
    onPick: (path: string) => void;
    onRemove: (w: WorktreeInfo) => void;
    onCreate: () => void;
    onPullRequest: () => void;
}) {
    let input: HTMLInputElement | undefined;
    let box: HTMLDivElement | undefined;
    const [q, setQ] = createSignal("");
    createEffect(on(() => p.open, (o) => o && setQ("")));
    // Ordered as it opens: a session working meanwhile doesn't move a row from under the pointer.
    const rows = createMemo(on(() => p.open && p.worktrees, (list, _, before: WorktreeRow[] = []) => (list ? keep(worktreeRows(list, p.sessions, p.home), before) : [])));
    const found = createMemo(() => findWorktrees(rows(), q()));
    const main = () => p.worktrees?.some((w) => w.main);
    const { onKey, first } = searchable(() => box, () => input, q);
    return (
        <Menu kind="dialog" label="Choose a worktree" open={p.open} anchor={p.anchor} onClose={p.onClose} onKeyDown={onKey} initialFocus={first} align="end" width={WIDTH} minHeight={196} class="home-menu">
            <div class="home-menu-body" ref={box}>
                <Show when={rows().length > FEW || q()}>
                    <Find ref={(el) => (input = el)} q={q()} onQ={setQ} what="worktrees" />
                </Show>
                <Show when={p.offered && !q().trim()}>
                    <div class="home-menu-part">
                        <button type="button" role="menuitemradio" aria-checked={p.own} class="menu-item" onClick={p.onOwn}>
                            <Tick on={p.own} />
                            <span class="menu-item-name">Own worktree</span>
                        </button>
                    </div>
                </Show>
                <div class="home-menu-list" role="listbox" aria-label="Worktrees">
                    <Show when={p.worktrees && !p.error} fallback={<p class="menu-none">{p.error ?? "Loading worktrees…"}</p>}>
                        <For each={found()} fallback={<p class="menu-none">{q().trim() ? "No worktrees match." : "No worktrees found."}</p>}>
                            {(r, i) => (
                                <div class="wt-row">
                                    {/* Searching, the first is what Enter takes. */}
                                    <button type="button" role="option" aria-selected={r.w.current && !p.own} class="menu-item" classList={{ sel: Boolean(q().trim()) && !i() && !r.gone }} disabled={r.gone} title={r.title} onClick={() => p.onPick(r.w.path)}>
                                        <Tick on={r.w.current && !p.own} />
                                        <span class="menu-item-name">{r.name}</span>
                                        {r.where ? <Where path={r.where} /> : r.note && <span class="menu-item-note menu-where" classList={{ problem: r.problem }}>{r.note}</span>}
                                    </button>
                                    <Show when={r.w.managed && main()}>
                                        <button type="button" class="icon-btn icon-btn-sm wt-remove" title="Remove worktree…" aria-label={`Remove worktree ${r.name}`} onClick={() => p.onRemove(r.w)}>
                                            <Trash2 size={14} />
                                        </button>
                                    </Show>
                                </div>
                            )}
                        </For>
                    </Show>
                </div>
                <Show when={main()}>
                    <div class="home-menu-part">
                        <button type="button" class="menu-item" onClick={p.onCreate}>
                            <Plus size={14} />
                            <span class="menu-item-name">New worktree…</span>
                        </button>
                        <button type="button" class="menu-item" onClick={p.onPullRequest}>
                            <GitPullRequest size={14} />
                            <span class="menu-item-name">Work on a pull request…</span>
                        </button>
                    </div>
                </Show>
            </div>
        </Menu>
    );
}

/** What a worktree of its own starts from. */
export function StartMenu(p: {
    open: boolean;
    anchor: () => HTMLElement | undefined;
    onClose: () => void;
    /** On the first line. */
    usual: UsualStart;
    /** The branch picked (its full name). */
    value?: string;
    /** Undefined while this folder's are first listed. */
    branches?: GitBranchList;
    error?: string;
    onPick: (ref?: string) => void;
}) {
    let input: HTMLInputElement | undefined;
    let box: HTMLDivElement | undefined;
    const [q, setQ] = createSignal("");
    // The one picked is in view, however far down.
    createEffect(on(() => p.open && p.branches, (o) => o && requestAnimationFrame(() => box?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }))));
    createEffect(on(() => p.open, (o) => o && setQ("")));
    const rows = createMemo((before: StartRow[]) => (p.open ? keep(startRows(p.branches, p.usual), before) : before), []);
    const found = createMemo(() => findStart(rows(), q()));
    const { onKey, first } = searchable(() => box, () => input, q);
    return (
        <Menu kind="dialog" label="Choose a branch" open={p.open} anchor={p.anchor} onClose={p.onClose} onKeyDown={onKey} initialFocus={first} align="end" width={WIDTH} minHeight={150} class="home-menu">
            <div class="home-menu-body" ref={box}>
                {/* Always: what's typed before the branches are listed finds them as they come. */}
                <Find ref={(el) => (input = el)} q={q()} onQ={setQ} what="branches" />
                <div class="home-menu-list" role="listbox" aria-label="Branches">
                    <For each={found()} fallback={p.branches && <p class="menu-none">No branches match.</p>}>
                        {(r, i) => (
                            <button type="button" role="option" aria-selected={r.ref === p.value} class="menu-item" classList={{ sel: Boolean(q().trim()) && !i() }} title={r.name} onClick={() => p.onPick(r.ref)}>
                                <Tick on={r.ref === p.value} />
                                <span class="menu-item-name">{r.name}</span>
                                {r.note && <span class="menu-item-note menu-where">{r.note}</span>}
                            </button>
                        )}
                    </For>
                    <Show when={p.error || !p.branches}>
                        <p class="menu-none">{p.error ?? "Loading branches…"}</p>
                    </Show>
                </div>
            </div>
        </Menu>
    );
}
