// The Suggested page, over the conversation as Pull requests is: every task agents have suggested that waits for the
// user, from every session, most important first and in plain words (src/agent/suggestion-notes.ts). The list on the
// left; on the right the one it's on, explained, to start or dismiss (blocks/SuggestCard.tsx), or those picked, to do so at once.
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, Suspense } from "solid-js";
import { ArrowLeft, Bug, Check, ChevronRight, Eye, FlaskConical, FolderGit2, Gauge, Hand, Lightbulb, MessageCircleWarning, PackageX, Search, ShieldAlert, X } from "lucide-solid";
import type { SuggestionCard, SuggestionNote, SuggestionRow } from "@shared/protocol";
import { activate } from "../state/navigation";
import { app } from "../state/app";
import { reportError, toast } from "../state/toasts";
import { prefs } from "../state/prefs";
import { focusComposer, setSettingsTab } from "../state/ui";
import { isDesktop, os } from "../lib/platform";
import { since } from "@words/format";
import { now } from "../lib/clock";
import { boxName, openStarted } from "../state/suggestions";
import { apart, askAbout, asks, cardOf, dismiss, failed, FOLDED, follow, isNew, keyOf, loadSuggested, plainTitle, projectKey, projectName, sawSuggested, sectioned, sessionTitle, silent, sorting, startedFrom, together, togetherCalls, waiting, waitingSignature, type Age, type Section } from "../state/suggested";
import { Pending } from "./blocks/SuggestCard";
import { SortDialog } from "./SuggestedSort";
import { Bar } from "./github/Bar";
import { Caret, Drop, Waiting } from "./github/bits";
import { Dialog } from "./ui/Dialog";
import { Spinner } from "./ui/bits";
import "../styles/github.css";
import "../styles/suggested.css";

/** The project it was left on, so coming back finds it. */
const [project, setProject] = createSignal<string>();

const says = (e: unknown) => (e instanceof Error ? e.message : String(e));
const toSession = (r: SuggestionRow) => (setSettingsTab(undefined), void activate(r.session));
const ask = (rows: readonly SuggestionRow[]) => void askAbout(rows).catch(reportError);
const startedToast = (n: number, sessionId: string, started: Parameters<typeof openStarted>[1]) => toast(n > 1 ? `${n} tasks started` : "Task started", "success", { label: "Open", run: () => (setSettingsTab(undefined), openStarted(sessionId, started)) });

function Tick(p: { on: boolean; label: string; onPick: (e: MouseEvent) => void }) {
    return (
        <button class="sgd-tick" role="checkbox" aria-checked={p.on} aria-label={p.label} onClick={(e) => (e.stopPropagation(), p.onPick(e))}>
            <span data-on={p.on || undefined}><Show when={p.on}><Check size={11} stroke-width={3} /></Show></span>
        </button>
    );
}

const KINDS: Record<SuggestionNote["kind"], { label: string; icon: typeof Bug; tone?: "red" | "amber" }> = {
    lost: { label: "Lost content", icon: PackageX, tone: "red" },
    security: { label: "Security", icon: ShieldAlert, tone: "red" },
    asks: { label: "Permissions", icon: Hand, tone: "amber" },
    broken: { label: "Broken", icon: Bug },
    misleading: { label: "Misleading", icon: MessageCircleWarning },
    speed: { label: "Speed", icon: Gauge },
    visual: { label: "Visual", icon: Eye },
    tests: { label: "Tests", icon: FlaskConical },
};

/** Its card is asked for once the list has stayed on it this long: not for each one passed by on the way. */
const SETTLED_MS = 90;

/** The one the list is on: what it is, in plain words, and what it starts with. */
function Reading(p: { row: SuggestionRow; onBack: () => void; onGone: () => void }) {
    // One pane, one task. Read once: the card asks for it as it's taken down, when the list may no longer have it.
    const key = keyOf(p.row);
    const age = () => (now(), since(p.row.at));
    const [card, setCard] = createSignal<SuggestionCard>();
    const [problem, setProblem] = createSignal<string>();
    const soon = setTimeout(() => void cardOf(p.row).then(setCard, (e) => setProblem(says(e))), SETTLED_MS);
    onCleanup(() => clearTimeout(soon));
    const note = () => p.row.note;
    const kind = () => note() && KINDS[note()!.kind];
    const body = () => (
        <div class="sgd-says">
            <button type="button" class="btn btn-sm btn-ghost sgd-back" onClick={() => p.onBack()}><ArrowLeft size={14} />All tasks</button>
            <Show when={note()?.level !== "done" && kind()}>{(k) => <span class="sgd-kind" data-tone={k().tone}>{k().icon({ size: 14 })}{k().label}</span>}</Show>
            <h2>{plainTitle(p.row)}</h2>
            <Show when={note()?.done}>{(why) => <p>{why()}.</p>}</Show>
            {/* Not sorted yet: what its own agent said it saw. */}
            <Show when={note() ? note()!.text : card()?.suggestion.why}>{(t) => <p>{t()}</p>}</Show>
            <Show when={note()?.when}>{(t) => <><h3>When you'd notice</h3><p>{t()}</p></>}</Show>
            <Show when={note()?.sure}>{(t) => <><h3>How sure we are</h3><p>{t()}</p></>}</Show>
            <h3>Found in</h3>
            <p class="sgd-came"><button type="button" class="sgd-from" title="Open session" onClick={() => toSession(p.row)}>{sessionTitle(p.row)}</button><span>{age() === "now" ? "just now" : `${age()} ago`}</span></p>
        </div>
    );
    return (
        <Show when={card()} fallback={<div class="sg"><div class="sg-scroll">{body()}<Show when={problem()}><p class="sgd-bad">{problem()}</p></Show></div></div>}>
            {(c) => (
                <Pending
                    suggestion={c().suggestion}
                    sessionId={p.row.session}
                    key={key}
                    enter={false}
                    place={{
                        from: { ...c().from, title: sessionTitle(p.row) },
                        body,
                        started: (s) => (startedToast(1, p.row.session, s), p.onGone(), startedFrom([p.row])),
                        ask: () => ask([p.row]),
                        dismiss: { label: "Dismiss", run: () => (p.onGone(), void dismiss([p.row])) },
                    }}
                />
            )}
        </Show>
    );
}

/** Several, as one card: every prompt in one, to edit before it starts. */
function Together(p: { rows: readonly SuggestionRow[]; onClose: () => void; onStarted: () => void }) {
    const [card, setCard] = createSignal<SuggestionCard>();
    const [problem, setProblem] = createSignal<string>();
    Promise.all(p.rows.map(cardOf)).then((all) => setCard(together(all)), (e) => setProblem(says(e)));
    const first = p.rows[0]!;
    return (
        <Dialog open onClose={p.onClose} width={720} bare edge labelledBy="sgd-together" class="sgd-dialog">
            <Show when={card()} fallback={<div class="sgd-wait"><Show when={problem()} fallback={<Spinner size={14} />}><span class="sgd-bad">{problem()}</span></Show></div>}>
                {(c) => (
                    <Pending
                        suggestion={c().suggestion}
                        sessionId={first.session}
                        key={p.rows.map(keyOf).join(" ")}
                        enter={false}
                        place={{
                            from: { ...c().from, title: sessionTitle(first) },
                            head: <span class="sg-kicker" id="sgd-together">{p.rows.length} tasks, one session</span>,
                            started: (s) => (startedToast(p.rows.length, first.session, s), startedFrom(p.rows), p.onStarted()),
                            dismiss: { label: "Cancel", run: p.onClose },
                            calls: togetherCalls(p.rows),
                        }}
                    />
                )}
            </Show>
        </Dialog>
    );
}

export default function SuggestedPage() {
    const close = () => setSettingsTab(undefined);
    // Marked as new while the page is up, though they count as seen from now on.
    const seen = prefs.suggestedSeen ?? 0;
    const [query, setQuery] = createSignal("");
    const [opened, setOpened] = createSignal<string>();
    const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set());
    const [toSort, setToSort] = createSignal<readonly SuggestionRow[]>();
    const [joining, setJoining] = createSignal<readonly SuggestionRow[]>();
    let el: HTMLDivElement | undefined;
    let find: HTMLInputElement | undefined;

    const load = () => loadSuggested().then(() => failed() ?? sawSuggested());
    createEffect(on(createMemo(waitingSignature), () => void load()));
    onCleanup(follow());
    // A session picked in the sidebar (the one already open too) or a new one: that's what's wanted now.
    createEffect(on([() => app.activeId, () => app.opening?.id, focusComposer], close, { defer: true }));

    const projects = createMemo(() => {
        const by = new Map<string, { key: string; name: string; machine?: string; n: number }>();
        for (const r of waiting() ?? []) {
            const key = projectKey(r);
            const had = by.get(key);
            if (had) had.n++;
            else by.set(key, { key, name: projectName(r.project), machine: r.machine, n: 1 });
        }
        return [...by.values()].sort((a, b) => b.n - a.n);
    });
    // One whose last task has gone: all of them again.
    const at = () => projects().find((x) => x.key === project());
    const rows = createMemo(() => {
        const words = query().toLowerCase().split(/\s+/).filter(Boolean);
        return (waiting() ?? []).filter((r) => (!at() || projectKey(r) === at()!.key) && words.every((w) => `${r.note?.title ?? ""} ${r.note?.text ?? ""} ${r.title} ${sessionTitle(r)}`.toLowerCase().includes(w)));
    });
    const groups = createMemo(() => sectioned(rows()));
    const [toggled, setToggled] = createSignal<ReadonlySet<string>>(new Set());
    /** What can wait is closed, unless it's searched. */
    const shown = (name: Section | Age) => Boolean(query().trim()) || FOLDED.has(name as Section) === toggled().has(name);
    const toggle = (name: string) => setToggled((was) => (was.has(name) ? new Set([...was].filter((x) => x !== name)) : new Set([...was, name])));
    const inSight = createMemo(() => groups().flatMap((g) => (shown(g.name) ? g.items : [])));
    /** Each one's place in the whole list, a search or not. */
    const places = createMemo(() => new Map(sectioned((waiting() ?? []).filter((r) => (!at() || projectKey(r) === at()!.key) && r.note && r.note.level !== "done")).flatMap((g) => g.items).map((r, i) => [keyOf(r), i + 1])));
    // Only what's shown counts as picked: a filter doesn't leave some picked out of sight.
    const chosen = createMemo(() => inSight().filter((r) => picked().has(keyOf(r))));
    let last: string | undefined;
    const pick = (r: SuggestionRow, e?: MouseEvent) => {
        const key = keyOf(r);
        const next = new Set(picked());
        const on = !next.has(key);
        const all = inSight().map(keyOf);
        const from = e?.shiftKey && last ? all.indexOf(last) : -1;
        const to = all.indexOf(key);
        for (const k of from < 0 ? [key] : all.slice(Math.min(from, to), Math.max(from, to) + 1)) on ? next.add(k) : next.delete(k);
        last = key;
        setPicked(next);
    };
    const pickAll = (items: readonly SuggestionRow[], on: boolean) =>
        setPicked((was) => {
            const next = new Set(was);
            for (const r of items) on ? next.add(keyOf(r)) : next.delete(keyOf(r));
            return next;
        });
    const none = () => setPicked(new Set<string>());
    /** The one the list is on: the last pressed or walked to, else the first. */
    const current = createMemo(() => (rows().some((r) => keyOf(r) === opened()) ? opened() : inSight()[0] && keyOf(inSight()[0]!)));
    // It stays on it as a sort moves the rest around it. One nobody pressed is let go once the sort has folded it away.
    let held: string | undefined;
    createEffect(() => {
        if (sorting().length) return void (opened() === undefined && setOpened((held = current())));
        if (held && opened() === held && !inSight().some((r) => keyOf(r) === held)) setOpened(undefined);
        held = undefined;
    });
    /** Being sorted now, of what's shown. */
    const atWork = createMemo(() => {
        const here = sorting().filter((s) => !at() || projectKey(s) === at()!.key);
        return here.find((s) => asks(s.session)) ?? here[0];
    });
    /** What Sort goes over: those not sorted yet, else all of them again; not a search's few. */
    const sortable = createMemo(() => {
        const all = (waiting() ?? []).filter((r) => !at() || projectKey(r) === at()!.key);
        const fresh = all.filter((r) => !r.note);
        return fresh.length ? fresh : all;
    });
    /** Where only one of the two fits: the task, not the list. */
    const [reading, setReading] = createSignal(false);
    const hit = (key: string | undefined) => (key ? el?.querySelector<HTMLElement>(`.sgd-row[data-key="${CSS.escape(key)}"] .sgd-hit`) : undefined);
    const back = () => (setReading(false), requestAnimationFrame(() => hit(current())?.focus()));
    /** It's leaving the list: on to the one after it. */
    const onward = (key: string) => {
        const all = inSight().map(keyOf);
        const i = all.indexOf(key);
        const next = all[i + 1] ?? all[i - 1];
        setOpened(next);
        if (!next) setReading(false);
        requestAnimationFrame(() => hit(next)?.focus());
    };

    /** Arrows walk the rows, x picks one, / goes to the search. */
    const keys = (e: KeyboardEvent) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const t = e.target as HTMLElement;
        const typing = t.matches("input, textarea");
        if (e.key === "/" && !typing) return e.preventDefault(), find?.focus();
        const row = t.closest<HTMLElement>(".sgd-row");
        if (e.key === "x" && row) {
            const r = rows().find((x) => keyOf(x) === row.dataset.key);
            return r && (e.preventDefault(), pick(r));
        }
        if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || (typing && t !== find) || t.closest(".sgd-side")) return;
        const all = [...(el?.querySelectorAll<HTMLElement>(".sgd-row .sgd-hit") ?? [])];
        const i = row ? all.indexOf(row.querySelector<HTMLElement>(".sgd-hit")!) : -1;
        if (i < 0 && t !== find) return;
        e.preventDefault();
        const to = all[i + (e.key === "ArrowDown" ? 1 : -1)];
        if (to) setOpened(to.closest<HTMLElement>(".sgd-row")!.dataset.key);
        (to ?? (e.key === "ArrowUp" ? find : undefined))?.focus();
    };
    onMount(() => {
        const root = el!.closest<HTMLElement>(".app");
        root?.setAttribute("data-github", "");
        // Esc: what's picked, then back to the list where only one fits, then the page (App.tsx).
        const esc = (e: KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(".dialog-backdrop, .menu, .popover")) return;
            if ((e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable]")) return;
            const alone = reading() && !el?.querySelector<HTMLElement>(".sgd-list")?.offsetParent;
            if (!alone && !chosen().length) return;
            e.preventDefault();
            chosen().length ? none() : back();
        };
        document.addEventListener("keydown", esc);
        onCleanup(() => {
            document.removeEventListener("keydown", esc);
            root?.removeAttribute("data-github");
        });
    });

    const Row = (q: { r: SuggestionRow }) => {
        const key = keyOf(q.r);
        const on = () => picked().has(key);
        const kind = () => (q.r.note && q.r.note.level !== "done" ? KINDS[q.r.note.kind] : undefined);
        return (
            <div class="sgd-row" data-key={key} data-current={(!chosen().length && current() === key) || undefined} data-picked={on() || undefined}>
                <span class="sgd-lead"><span class="sgd-n">{places().get(key) ?? <Show when={q.r.note?.level !== "done"} fallback={<Check size={13} />}><Show when={isNew(q.r, seen)}><i class="sgd-new" title="New" /></Show></Show>}</span><Tick on={on()} label={`Select ${plainTitle(q.r)}`} onPick={(e) => pick(q.r, e)} /></span>
                <button class="sgd-hit" aria-current={current() === key || undefined} onClick={(e) => (e.shiftKey || e.metaKey || e.ctrlKey ? pick(q.r, e) : (none(), (held = undefined), setOpened(key), setReading(true)))}>{plainTitle(q.r)}</button>
                <span class="sgd-end">
                    <Show when={kind()}>{(k) => <span class="sgd-kind" data-tone={k().tone} title={k().label}>{k().icon({ size: 14 })}</span>}</Show>
                    <button class="icon-btn icon-btn-sm sgd-x" title="Dismiss" aria-label={`Dismiss ${plainTitle(q.r)}`} onClick={() => (current() === key && onward(key), void dismiss([q.r]))}><X size={14} /></button>
                </span>
            </div>
        );
    };

    const Several = () => (
        <div class="sg sgd-several" role="group" aria-label={`${chosen().length} selected`}>
            <div class="sg-scroll">
                <div class="sgd-says">
                    <h2>{chosen().length} selected</h2>
                    <ul><For each={chosen()}>{(r) => <li>{plainTitle(r)}</li>}</For></ul>
                </div>
            </div>
            <footer class="sg-foot">
                <p class="sg-status">{chosen().length > 1 ? apart(chosen()) : ""}</p>
                <button class="btn btn-sm btn-ghost" onClick={none}>Clear</button>
                <button class="btn btn-sm" onClick={() => { const r = chosen(); none(); void dismiss(r); }}>Dismiss</button>
                <button class="btn btn-sm" disabled={Boolean(apart(chosen()))} onClick={() => ask(chosen())}>Ask</button>
                <Show when={chosen().length > 1}><button class="btn btn-sm btn-primary" disabled={Boolean(apart(chosen()))} onClick={() => setJoining(chosen())}>Start as one session</button></Show>
            </footer>
        </div>
    );

    return (
        <div ref={el} class={`gh sgd ${prefs.sidebar ? "" : "rail-off"} ${isDesktop && os === "macos" ? "traffic" : ""}`} onKeyDown={keys}>
            <Bar title={<>
                <h2>Suggested</h2>
                <Show when={projects().length > 1}>
                    <Drop label="Project" class="gh-place" align="start" width={260} trigger={<><FolderGit2 size={14} /><span class="truncate">{at()?.name ?? "All projects"}</span><Caret /></>}>
                        {(shutMenu) => (
                            <div class="menu-scroll">
                                <For each={[undefined, ...projects()]}>{(x) => (
                                    <button class="menu-item" role="menuitemradio" aria-checked={x?.key === at()?.key} onClick={() => (shutMenu(), setProject(x?.key), setOpened(undefined))}>
                                        <span class="menu-check"><Show when={x?.key === at()?.key}><Check size={14} /></Show></span>
                                        <span class="menu-item-name">{x ? x.name : "All projects"}</span>
                                        <span class="menu-item-note">{x ? `${x.machine ? `${x.machine} · ` : ""}${x.n}` : waiting()?.length}</span>
                                    </button>
                                )}</For>
                            </div>
                        )}
                    </Drop>
                </Show>
            </>}>
                <Show when={waiting()?.length}>
                    <label class="gh-find sgd-find">
                        <Search size={14} />
                        <input ref={find} value={query()} aria-label="Search suggested tasks" placeholder="Search" spellcheck={false} autocomplete="off" onInput={(e) => setQuery(e.currentTarget.value)} onKeyDown={(e) => {
                            if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), query() ? setQuery("") : find?.blur());
                        }} />
                    </label>
                    <Show when={atWork()} fallback={<button class="btn btn-sm" onClick={() => setToSort(sortable())}>Sort</button>}>
                        {(s) => <button class="btn btn-sm" title="Open session" onClick={() => (setSettingsTab(undefined), void activate(s().session))}><Show when={asks(s().session)} fallback={<><Spinner size={13} />Sorting…</>}>Needs you</Show></button>}
                    </Show>
                </Show>
            </Bar>
            <div class="sgd-panes" data-reading={reading() && current() ? "" : undefined} data-picking={chosen().length ? "" : undefined}>
                <div class="sgd-list">
                    <Show when={silent().length}><div class="note" data-tone="amber" role="status"><span class="note-body">{silent().map(boxName).join(", ")} didn't answer.</span><button class="link-btn" onClick={() => void load()}>Try again</button></div></Show>
                    <Show when={failed()}>{(why) => <div class="note" data-tone="amber" role="status"><span class="note-body">{why()}</span><button class="link-btn" onClick={() => void load()}>Try again</button></div>}</Show>
                    <Show when={waiting()} fallback={<Show when={!failed()}><div class="gh-rows"><Waiting rows={8} /></div></Show>}>
                        <Show when={rows().length} fallback={<div class="gh-empty"><Lightbulb size={22} /><p>{waiting()!.length ? "Nothing matches" : "No suggested tasks"}</p></div>}>
                            <Suspense>
                                <For each={groups().map((g) => g.name)}>{(name) => {
                                    const items = createMemo(() => groups().find((g) => g.name === name)?.items ?? []);
                                    const all = () => items().every((r) => picked().has(keyOf(r)));
                                    return (
                                        <section class="sgd-group" data-level={name} aria-label={name}>
                                            <header class="sgd-head">
                                                <button class="sgd-fold" aria-expanded={shown(name)} onClick={() => toggle(name)}><h3>{name}</h3><span>{items().length}</span><ChevronRight size={14} /></button>
                                                <Show when={name === "Nothing left to do"} fallback={<Show when={shown(name)}><button class="link-btn sgd-all" onClick={() => pickAll(items(), !all())}>{all() ? "Clear" : "Select all"}</button></Show>}>
                                                    <button class="btn btn-sm" onClick={() => void dismiss(items())}>Dismiss all</button>
                                                </Show>
                                            </header>
                                            <Show when={shown(name)}><div class="sgd-rows"><For each={items()}>{(r) => <Row r={r} />}</For></div></Show>
                                        </section>
                                    );
                                }}</For>
                            </Suspense>
                        </Show>
                    </Show>
                </div>
                <Show when={current()}>
                    <div class="sgd-side">
                        <Show when={!chosen().length} fallback={<Several />}>
                            <Show when={current()} keyed>{(key) => {
                                const row = createMemo((was?: SuggestionRow) => waiting()?.find((r) => keyOf(r) === key) ?? was);
                                return <Show when={row()}>{(r) => <Reading row={r()} onBack={back} onGone={() => onward(key)} />}</Show>;
                            }}</Show>
                        </Show>
                    </div>
                </Show>
            </div>
            <Show when={toSort()} keyed>{(r) => <SortDialog rows={r} onClose={() => setToSort(undefined)} />}</Show>
            <Show when={joining()} keyed>{(r) => <Together rows={r} onClose={() => setJoining(undefined)} onStarted={() => (setJoining(undefined), none())} />}</Show>
        </div>
    );
}
