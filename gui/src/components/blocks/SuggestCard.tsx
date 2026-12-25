// A task the agent suggested (its SuggestTask call), as a card in its turn: the title and prompt to edit, where and on
// what it runs, then Start or Dismiss. Nothing starts until Start is pressed, and nothing on it takes focus by itself:
// it may come while the user types in the composer, and Enter there mustn't start it. Loaded with the first one.

import { createEffect, createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch, untrack, type JSX } from "solid-js";
import { Check, ChevronDown, ChevronRight, CircleAlert, Folder, Laptop, Server, TriangleAlert, X } from "lucide-solid";
import { createStore } from "solid-js/store";
import type { EffortLevel, SuggestionFrom, SuggestionStarted, SuggestionState, Turn } from "@shared/protocol";
import { app, machineOf, type SessionHandle } from "../../state/app";
import { connOn } from "../../state/machines";
import { handleFor, loadEarlier } from "../../state/handles";
import { chooseFolder } from "../../state/actions";
import { setFolderPickerOpen } from "../../state/ui";
import { sp } from "../../state/prefs";
import { tildify } from "@words/format";
import { machine as windowMachine } from "../../lib/platform";
import { awayKey, boxName, chooseEffort, chooseModel, defaultsOf, HERE, START_LIMITS, linkOn, listServers, listsOn, loadMachine, modelsKnownOn, modelsOf, openStarted, setSuggestion, startedOn, startSuggestion, visible, whyLine, windowCalls, type MachineChoice, type StartCalls } from "../../state/suggestions";
import { pickerSlot } from "../../lib/picker-slot";
import { Menu } from "../ui/Menu";
import { Spinner, Toggle } from "../ui/bits";
import "../../styles/suggest.css";

/** What's been changed on a card, kept while the window is open (the card may be drawn again: scrolled away and back, another pane). */
interface Draft {
    title?: string;
    prompt?: string;
    on?: { machine: string | undefined };
    cwd?: string;
    model?: string;
    effort?: EffortLevel;
    worktree?: boolean;
    resume?: string;
}
const drafts = new Map<string, Draft>();
/** Each card's Start attempts, by suggestion: changing where it starts lets the one under way go. */
const attemptsOf = new Map<string, number>();
/** Cards with a Start of this window's under way. */
const [busyOf, setBusyOf] = createStore<Record<string, boolean>>({});
/** What the last Start from this window came to, and whether where it starts has been changed since: by suggestion. */
const [problemOf, setProblemOf] = createStore<Record<string, { message: string; retry?: boolean } | undefined>>({});
const [changedOf, setChangedOf] = createStore<Record<string, boolean>>({});
/** The card's Start as it's drawn now: what the trust question runs once answered (a card drawn again has its own). */
const startOf = new Map<string, () => void>();
/** When this window first saw each claim: its age is timed by this window's clock, not the claiming machine's. */
const claimSeen = new Map<string, { claimedAt: number; at: number }>();
/** Started from this window: shown so even if the suggesting session couldn't be told. */
const [startedHere, setStartedHere] = createStore<Record<string, SuggestionStarted>>({});
/** Suggestions this window has drawn: only one it hasn't, just made, comes in with an entrance. */
const drawn = new Set<string>();
/** A claim this old with no word since may be taken over (the server's SUGGEST_LIMITS.staleClaimMs). */
const STALE_CLAIM_MS = 60_000;
/** A suggestion this recent is one being made now, not one in a session opened or loaded again. */
const FRESH_MS = 15_000;

export default function SuggestCard(p: { suggestion: SuggestionState; sessionId: string }) {
    const s = () => p.suggestion;
    const key = `${p.sessionId}#${p.suggestion.id}`;
    const enter = !drawn.has(key) && Date.now() - p.suggestion.at < FRESH_MS;
    drawn.add(key);
    // Started: as the session says, or (its saying so failed) as this window knows.
    const started = () => (s().state === "started" ? s().started : undefined) ?? (s().state === "dismissed" ? undefined : startedHere[key]);
    return (
        <Switch fallback={<Pending {...p} key={key} enter={enter} />}>
            <Match when={started()}>
                {(started) => (
                    <div class="sg-line" data-ok={!started().problem || undefined} data-unsent={started().problem ? "" : undefined}>
                        <span class="sg-line-icon" aria-hidden="true">
                            <Show when={started().problem} fallback={<Check size={12} stroke-width={2.6} />}>
                                <TriangleAlert size={11} stroke-width={2.4} />
                            </Show>
                        </span>
                        <span class="sg-line-text">
                            <Show when={started().problem} fallback={<>Started “{visible(started().title)}”{onBox(p.sessionId, startedOn(p.sessionId, started()))}</>}>
                                Started, but the prompt wasn't sent: {started().problem}
                            </Show>
                        </span>
                        <button class="link-btn" onClick={() => openStarted(p.sessionId, started())}>
                            Open
                        </button>
                    </div>
                )}
            </Match>
            <Match when={s().state === "dismissed"}>
                <div class="sg-line" data-decision="dismissed">
                    <span class="sg-line-icon" aria-hidden="true">
                        <X size={12} stroke-width={2.6} />
                    </span>
                    <span class="sg-line-text">Dismissed “{visible(s().title)}”</span>
                    <button class="link-btn" onClick={() => void setSuggestion(p.sessionId, s().id, "pending")}>
                        Restore
                    </button>
                </div>
            </Match>
        </Switch>
    );
}

/** What the card says while the target machine's models aren't listed yet. */
const LOADING_MODELS = "Loading models…";
/** About a dozen lines of the prompt show; a longer one scrolls. */
const PROMPT_LINES = 12;
/** Room the model picker wants below the bar, in px at text size 14; with less, it opens up. */
const MENU_ROOM = 320;

/** The waiting cards in sight now ("session#id"): the rest are a jump away (SuggestJump). */
const [cardsInView, setCardsInView] = createSignal<ReadonlySet<string>>(new Set());
const cardInView = (key: string, on: boolean) =>
    setCardsInView((was) => {
        if (was.has(key) === on) return was;
        const next = new Set(was);
        if (on) next.add(key);
        else next.delete(key);
        return next;
    });

/**
 * "N suggested", over the end of the conversation while a waiting card is out of sight: it goes to the newest of
 * them, then at each press to the one before (round again from the oldest). `go` shows a turn and brings what `card`
 * finds in it into view (Transcript.tsx).
 */
export function SuggestJump(p: { handle: SessionHandle; go: (turn: Turn, card: () => HTMLElement | null | undefined) => void; style: JSX.CSSProperties }) {
    const turns = () => p.handle.view.turns;
    const waiting = createMemo(() => (p.handle.view.state.suggestions ?? []).filter((s) => s.state === "pending"));
    const turnOf = (s: SuggestionState) => turns().find((t) => t.blocks.some((b) => b.id === s.id));
    /** The turn it was suggested in, by where that is (as lib/find.ts turnAt): for one whose step the window wasn't sent. */
    const turnAt = (pos: NonNullable<SuggestionState["pos"]>) => {
        let best: Turn | undefined;
        for (const t of turns()) if (t.pos && (t.pos.seg < pos.seg || (t.pos.seg === pos.seg && t.pos.index <= pos.index))) best = t;
        return best;
    };
    // One an older server says no place for, in turns the window doesn't have: nothing to go to.
    const outOfSight = createMemo(() => waiting().filter((s) => !cardsInView().has(`${p.handle.id}#${s.id}`) && (s.pos || turnOf(s))));
    /** The one last gone to: the next press goes on from it, not back to a newer one that's out of sight again. */
    let last: string | undefined;
    const toCard = () => {
        const all = waiting();
        const from = all.findIndex((s) => s.id === last);
        const away = new Set(outOfSight());
        // Back from the last (or from the end), round once.
        let s: SuggestionState | undefined;
        for (let n = 1; n <= all.length && !s; n++) {
            const x = all[((from < 0 ? all.length : from) - n + all.length * 2) % all.length]!;
            if (away.has(x)) s = x;
        }
        if (!s) return;
        last = s.id;
        const go = () => {
            const turn = turnOf(s) ?? (s.pos && turnAt(s.pos));
            if (!turn) return;
            const card = () => document.querySelector<HTMLElement>(`[data-sg="${CSS.escape(s.id)}"]`);
            /** Ringed for a moment, once it's drawn. */
            const mark = () => {
                const el = card();
                if (!el) return false;
                el.classList.remove("flash");
                void el.offsetWidth;
                el.classList.add("flash");
                setTimeout(() => el.classList.remove("flash"), 1800);
                return true;
            };
            p.go(turn, card);
            // Its turn was only a box until now (let go of, far from the view): the card is in it a moment later.
            if (!mark()) setTimeout(() => card() && (p.go(turn, card), mark()), 250);
        };
        // In turns the window hasn't fetched, or among those a gap stands for: those back to it come first.
        if (turnOf(s) || !s.pos || !(p.handle.view.earlier || p.handle.view.gap)) return go();
        void loadEarlier(p.handle, { through: s.pos, upTo: 12 }).then(() => untrack(go));
    };
    return (
        <Show when={outOfSight().length}>
            <button class="jump jump-sg glass" style={p.style} title="Go to the suggested task" onClick={toCard}>
                {waiting().length} suggested
            </button>
        </Show>
    );
}

/** Esc in the card's text leaves it: it doesn't stop the agent's turn, as it would from the composer. */
const leave = (e: KeyboardEvent & { currentTarget: HTMLElement }) => {
    if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    e.preventDefault();
    e.currentTarget.blur();
};

/** " on <box>", when it isn't the suggesting session's machine. */
const onBox = (sessionId: string, on: string | undefined) => (on !== machineOf(sessionId) ? ` on ${boxName(on)}` : "");

/** A card outside its conversation (the Suggested page): what it starts from, its session not being open, and what comes of it. */
export interface CardPlace {
    from: SuggestionFrom;
    /** Its top line, in "Suggested task"'s place. */
    head?: JSX.Element;
    /** A pane of its own: what's said of it, above its prompt, which is folded away. */
    body?: () => JSX.Element;
    started: (started: SuggestionStarted) => void;
    /** Dismiss, or for several at once, Cancel. */
    dismiss: { label: string; run: () => void };
    /** Between them: a chat about it, instead of starting it. */
    ask?: () => void;
    /** For several started as one: what's said of each. */
    calls?: Pick<StartCalls, "suggestion">;
}

/** The card while it waits: everything to set, then Start or Dismiss. Also while it's being started (Starting…). */
export function Pending(p: { suggestion: SuggestionState; sessionId: string; key: string; enter: boolean; place?: CardPlace }) {
    // There by now: the composer's, which the window draws first (lib/picker-slot.ts).
    const ModelPicker = pickerSlot.ModelPicker!;
    const s = () => p.suggestion;
    const draft = drafts.get(p.key) ?? {};
    drafts.set(p.key, draft);
    /** The suggesting session, as it's open here, or as the page read it. */
    const from = (): (SuggestionFrom & { effort?: EffortLevel }) | undefined => {
        const v = handleFor(p.sessionId)?.view.state;
        const read = p.place?.from;
        // The folder as the page read it: with the session's worktree gone, the project it was made from.
        return v ? { title: v.title ?? "", cwd: read?.cwd ?? v.cwd, model: v.model?.ref, effort: v.effort, git: read?.git ?? Boolean(v.branch) } : read;
    };
    const suggesterOn = () => machineOf(p.sessionId);

    // The page has no field for the title: one emptied in the chat's card is the task's own there.
    const [title, setTitle] = createSignal((p.place?.body && !draft.title?.trim() ? undefined : draft.title) ?? visible(s().title));
    const [prompt, setPrompt] = createSignal(draft.prompt ?? visible(s().prompt ?? "", true));
    const [target, setTarget] = createSignal(draft.on);
    const [folder, setFolder] = createSignal(draft.cwd);
    const [pickedModel, setPickedModel] = createSignal(draft.model);
    const [pickedEffort, setPickedEffort] = createSignal(draft.effort);
    const [worktree, setWorktree] = createSignal(draft.worktree);
    const keep = (patch: Draft) => Object.assign(draft, patch);

    /** The machine it starts on: the suggesting session's, unless another is picked. */
    const on = () => (target() ? target()!.machine : suggesterOn());
    // The suggesting session's folder on its own machine; on another, one picked there.
    const cwd = () => folder() ?? (on() === suggesterOn() ? (from()?.cwd ?? "") : "");
    const models = createMemo(() => modelsOf(on()));
    // Start waits for the target's list of models, so the model and its effort are resolved from it. Another machine's
    // is asked for here when it isn't known yet (once: a failure is said, and the picker's Refresh asks again).
    const [listFailed, setListFailed] = createSignal<string>();
    createEffect(() => {
        const k = awayKey(on());
        if (k === undefined || modelsKnownOn(k) || listFailed() === k) return;
        void loadMachine(k).then(() => setListFailed(undefined), () => setListFailed(k));
    });
    const model = createMemo(() =>
        chooseModel({ picked: pickedModel(), hint: s().hint?.model, suggester: from()?.model, targetDefault: defaultsOf(on())?.model, models: models() }),
    );
    const modelInfo = () => models().find((m) => m.ref === model());
    const effort = createMemo(() =>
        chooseEffort(modelInfo(), { picked: pickedEffort(), hint: s().hint?.effort, suggester: model() === from()?.model ? from()?.effort : undefined, targetDefault: defaultsOf(on())?.effort }),
    );
    // In a new worktree by default where the session's folder is a Git repository (it has a branch).
    const inWorktree = () => worktree() ?? Boolean(from()?.git);

    // Starting: this window's Start under way, or the suggestion claimed (in this window or another).
    // Kept by suggestion, as the attempts are: a card drawn again mid-Start still shows it starting.
    const busy = () => Boolean(busyOf[p.key]);
    const setBusy = (v: boolean) => setBusyOf(p.key, v);
    // Claimed more than a minute ago with no word since (the window that claimed it closed mid-start, say): Start
    // is offered again, and takes the claim over. A one-off timer says when that minute is up.
    const [tick, setTick] = createSignal(0);
    const seenAt = () => {
        const c = s().claimedAt ?? 0;
        const had = claimSeen.get(p.key);
        if (had?.claimedAt === c) return had.at;
        const at = Date.now();
        claimSeen.set(p.key, { claimedAt: c, at });
        return at;
    };
    const stale = () => (tick(), s().state === "starting" && Date.now() - seenAt() > STALE_CLAIM_MS);
    createEffect(() => {
        if (s().state !== "starting") return;
        const left = STALE_CLAIM_MS - (Date.now() - seenAt());
        if (left <= 0) return;
        const t = setTimeout(() => setTick((n) => n + 1), left + 50);
        onCleanup(() => clearTimeout(t));
    });
    // This window's own Start too: one that hasn't answered in that minute is let go of, and Start offered again.
    const starting = () => (busy() || s().state === "starting") && !stale();
    /** What the last Start here came to, else what the suggestion says the last one did (any window's). */
    const problem = () => problemOf[p.key];
    const setProblem = (v: { message: string; retry?: boolean } | undefined) => setProblemOf(p.key, v);
    // The last failed Start's reason stays until what it starts with is changed here.
    const changed = () => Boolean(changedOf[p.key]);
    const setChanged = (v: boolean) => setChangedOf(p.key, v);
    /** Something it starts with changed here: the last Start's news no longer applies. */
    const edited = () => {
        setProblem(undefined);
        setChanged(true);
    };
    const message = () => (offline() ? undefined : problem()?.message || (changed() ? undefined : s().failed));

    // The machines to pick from: asked for the first time the menu opens.
    let machineBtn: HTMLButtonElement | undefined;
    const [machinesOpen, setMachinesOpen] = createSignal(false);
    const [servers, setServers] = createSignal<MachineChoice[]>();
    // Only where there's another machine to pick: a window on a server, or this computer with servers.
    const hasServers = () => Boolean(windowMachine || app.hello?.servers || suggesterOn() !== undefined);
    const openMachines = () => {
        if (!machinesOpen()) void listServers().then(setServers);
        setMachinesOpen(!machinesOpen());
    };
    // Known not to be connected: as the list of machines says, or the connection to it here.
    // An open connection to it now says more than the list asked for when the menu opened.
    const offlineOn = (name: string | undefined) => {
        const state = connOn(awayKey(name));
        return state !== "open" && ((name !== undefined && Boolean(servers()?.find((m) => m.name === name)?.offline)) || ["reconnecting", "unavailable", "unauthorized"].includes(state));
    };
    const offline = () => offlineOn(on());
    const pickMachine = (name: string | undefined) => {
        setMachinesOpen(false);
        if (name === on()) return;
        setTarget({ machine: name });
        setChanged(true);
        forget();
        setFolder(undefined);
        keep({ on: { machine: name }, cwd: undefined, resume: undefined });
        setProblem(undefined);
        setListFailed(undefined);
    };

    const pickFolder = async () => {
        const at = on();
        const k = awayKey(on());
        // With no folder of its own yet on a machine the suggesting session isn't on: that machine's home (the picker's
        // own start is beside the session in view, a path on its machine).
        const start = cwd() || (k === undefined && awayKey(suggesterOn()) === undefined ? undefined : "~");
        const dir =
            k === undefined
                ? await chooseFolder({ start, title: "Choose a folder" })
                : await linkOn(on()).then(
                      (link) => (on() === at ? new Promise<string | undefined>((then) => setFolderPickerOpen({ then, link, start, title: "Choose a folder" })) : undefined),
                      () => (on() === at && setProblem({ message: `${boxName(at)} isn't connected.` }), undefined),
                  );
        // Another machine picked meanwhile: this path is the other one's.
        if (!dir || on() !== at) return;
        setFolder(dir);
        setChanged(true);
        forget();
        keep({ cwd: dir, resume: undefined });
        setProblem(undefined);
    };

    const [pickerOpen, setPickerOpen] = createSignal(false);
    const folds = Boolean(p.place?.body);
    // The picker's short lists never change side by themselves (ModelPicker.tsx): up where there's little room below.
    let barEl: HTMLDivElement | undefined;
    const [side, setSide] = createSignal<"top" | "bottom">("bottom");
    const openPicker = (v: boolean) => {
        if (v && barEl) setSide(window.innerHeight - barEl.getBoundingClientRect().bottom < sp(MENU_ROOM) ? "top" : "bottom");
        setPickerOpen(v);
    };
    const [unfolded, setUnfolded] = createSignal(false);
    const why = () => {
        const w = whyLine(s());
        return w && visible(w);
    };
    const blocked = (): string | undefined => {
        if (offline()) return `${boxName(on())} isn't connected.`;
        if (!modelsKnownOn(awayKey(on()))) return listFailed() === awayKey(on()) ? `${boxName(on())} didn't answer.` : LOADING_MODELS;
        if (!title().trim()) return "Give it a title.";
        if (!prompt().trim()) return "Write what to do.";
        if (prompt().trim().length > START_LIMITS.prompt) return "Shorten the prompt.";
        if (!model() || !modelInfo()) return "Pick a model.";
        if (!cwd()) return "Choose a folder.";
        return undefined;
    };

    /** Starts so far, kept with the card's drafts (it may be drawn again meanwhile): only the latest one's outcome counts. */
    const attempts = () => attemptsOf.get(p.key) ?? 0;
    /** The Start under way let go of: no answer in a minute, or where it starts changed (its answer is then ignored). */
    const forget = () => {
        attemptsOf.set(p.key, attempts() + 1);
        setBusy(false);
    };
    const start = async () => {
        // Its card's suggestion gone meanwhile (the session deleted while the trust question was up): nothing to start.
        if (!p.suggestion || starting() || blocked()) return;
        const attempt = attempts() + 1;
        attemptsOf.set(p.key, attempt);
        setBusy(true);
        // A claim that never answers doesn't keep Start away for good.
        const deadline = setTimeout(() => attempt === attempts() && forget(), STALE_CLAIM_MS);
        setProblem(undefined);
        try {
            const outcome = await startSuggestion(
                { sessionId: p.sessionId, from: { title: from()?.title ?? "", on: suggesterOn() }, suggestion: s(), on: on(), cwd: cwd(), title: title().trim(), prompt: prompt().trim(), model: model()!, effort: effort(), worktree: inWorktree(), resume: draft.resume },
                // Once the folder is trusted, Start again: unless where it starts has changed since.
                { ...windowCalls(() => attempt === attempts() && (startOf.get(p.key) ?? run)()), ...p.place?.calls, alive: () => attempt === attempts(), claimed: () => clearTimeout(deadline) },
            );
            if (attempt !== attempts()) return;
            if ((outcome.kind === "failed" || outcome.kind === "trust") && outcome.resume) keep({ resume: outcome.resume });
            if (outcome.kind === "failed") {
                setProblem(outcome.message ? { message: outcome.message, retry: outcome.retry } : undefined);
            } else if (outcome.kind === "started") {
                drafts.delete(p.key);
                setStartedHere(p.key, outcome.started);
                p.place?.started(outcome.started);
            }
        } finally {
            clearTimeout(deadline);
            if (attempt === attempts()) setBusy(false);
        }
    };
    const run = () => void start();
    startOf.set(p.key, run);
    onCleanup(() => startOf.get(p.key) === run && startOf.delete(p.key));

    // The prompt shows all of itself up to a dozen lines, at any width; past that it scrolls, and its box fades on
    // the edge that has more. Measured when it's typed in or its width changes, not while a reply streams past it.
    let promptEl: HTMLTextAreaElement | undefined;
    const [more, setMore] = createSignal({ above: false, below: false });
    const measure = () => {
        const el = promptEl;
        if (!el) return;
        const above = el.scrollTop > 2;
        const below = el.scrollHeight - el.scrollTop - el.clientHeight > 2;
        if (more().above !== above || more().below !== below) setMore({ above, below });
    };
    const fit = () => {
        const el = promptEl;
        if (!el || !el.clientWidth) return;
        // Under a body of its own the whole of it shows, and the page scrolls: held still while it's measured.
        const max = folds ? Infinity : parseFloat(getComputedStyle(el).lineHeight) * PROMPT_LINES;
        const page = folds ? el.closest(".sg-scroll") : null;
        const top = page?.scrollTop ?? 0;
        el.style.height = "auto";
        const full = el.scrollHeight;
        el.style.height = `${Math.min(full, Math.round(max))}px`;
        if (page) page.scrollTop = top;
        el.toggleAttribute("data-scrolls", full > max + 1);
        measure();
    };
    onMount(() => {
        if (!promptEl || typeof ResizeObserver === "undefined") return;
        let width = 0;
        const seen = new ResizeObserver(() => {
            const w = promptEl!.clientWidth;
            if (w === width) return;
            width = w;
            fit();
        });
        seen.observe(promptEl);
        onCleanup(() => seen.disconnect());
    });
    // In sight or not, for the conversation's way to it when it isn't (Transcript.tsx's pill).
    let cardEl: HTMLElement | undefined;
    onMount(() => {
        if (!cardEl || typeof IntersectionObserver === "undefined") return;
        // In the clear: not the strip under the title bar or the composer, and more of it than an edge.
        const sight = new IntersectionObserver((seen) => cardInView(p.key, seen.at(-1)!.isIntersecting), { rootMargin: "-60px 0px -140px 0px", threshold: 0.35 });
        sight.observe(cardEl);
        onCleanup(() => (sight.disconnect(), cardInView(p.key, false)));
    });

    const pickWorktree = (v: boolean) => (setWorktree(v), forget(), edited(), keep({ worktree: v, resume: undefined }));

    /** This computer, not a server: its glyph says which. */
    const here = (name: string | undefined) => name === undefined;
    const folderTip = () => (cwd() ? tildify(cwd(), awayKey(on()) === undefined ? app.hello?.homeDir : undefined) : "Folder");

    return (
        <section ref={cardEl} data-sg={s().id} class={`card sg ${p.enter ? "sg-enter" : ""}`} role="group" aria-label={`Suggested task: ${s().title}`} aria-busy={starting() || undefined}>
            <Show when={!folds}>
                <header class="sg-top">{p.place?.head ?? <span class="sg-kicker">Suggested task</span>}</header>
            </Show>
            <fieldset class="sg-body" disabled={starting()}>
                <div class="sg-scroll">
                <Show when={folds}>
                    {p.place!.body!()}
                    <button type="button" class="sg-fold" aria-expanded={unfolded()} onClick={() => setUnfolded(!unfolded())}>Instructions<ChevronRight size={14} /></button>
                </Show>
                <div class="sg-text" hidden={folds && !unfolded()}>
                {/* Under a body of its own, only the prompt: the body has said the rest. */}
                <Show when={!folds}>
                <input
                    class="sg-title"
                    aria-label="Title"
                    placeholder="Title"
                    maxLength={START_LIMITS.title}
                    value={title()}
                    spellcheck={false}
                    autocomplete="off"
                    onInput={(e) => (setTitle(e.currentTarget.value), edited(), keep({ title: e.currentTarget.value }))}
                    // Enter keeps the title and leaves the field. It doesn't start anything: Start is pressed.
                    onKeyDown={(e) => (e.key === "Enter" ? (e.preventDefault(), e.currentTarget.blur()) : leave(e))}
                />
                <Show when={why()}>{(w) => <p class="sg-why" title={w()}>{w()}</p>}</Show>
                </Show>
                <div
                    class="sg-prompt-box"
                    data-above={more().above ? "" : undefined}
                    data-below={more().below ? "" : undefined}
                    // The box's own edge is part of the field.
                    onMouseDown={(e) => e.target === e.currentTarget && !starting() && (e.preventDefault(), promptEl?.focus())}
                >
                    <textarea
                        ref={promptEl}
                        class="sg-prompt"
                        aria-label="Prompt"
                        placeholder="What the new session should do"
                        rows={2}
                        value={prompt()}
                        spellcheck={false}
                        onKeyDown={leave}
                        onScroll={measure}
                        onInput={(e) => (setPrompt(e.currentTarget.value), edited(), keep({ prompt: e.currentTarget.value }), fit())}
                    />
                </div>
                </div>
                </div>
                <div ref={barEl} class="sg-bar">
                    <ModelPicker
                        open={pickerOpen()}
                        setOpen={openPicker}
                        placement={side()}
                        currentRef={model()}
                        effort={effort()}
                        pickTarget={{
                            ...listsOn(awayKey(on())),
                            machine: awayKey(on()),
                            model: (ref) => (setPickedModel(ref), edited(), keep({ model: ref })),
                            effort: (level) => (setPickedEffort(() => level), edited(), keep({ effort: level })),
                        }}
                    />
                    <Show when={hasServers()}>
                        <button ref={machineBtn} class="bar-btn" data-tip="Runs on" aria-label={`Runs on ${boxName(on())}`} aria-haspopup="menu" aria-expanded={machinesOpen()} onClick={openMachines}>
                            <Show when={here(on())} fallback={<Server size={14} />}>
                                <Laptop size={14} />
                            </Show>
                            <span class="bar-main">{boxName(on())}</span>
                            <Show when={offline()}>
                                <span class="bar-dim">Offline</span>
                            </Show>
                            <ChevronDown size={13} class="bar-chev" />
                        </button>
                        <Menu label="Runs on" open={machinesOpen()} anchor={() => machineBtn} onClose={() => setMachinesOpen(false)} placement="bottom" width={220}>
                            <button role="menuitemradio" aria-checked={on() === undefined} class="menu-item" onClick={() => pickMachine(undefined)}>
                                <span class="menu-check">
                                    <Show when={on() === undefined}>
                                        <Check size={14} />
                                    </Show>
                                </span>
                                <Laptop size={14} />
                                <span class="menu-item-name">{HERE}</span>
                                <Show when={offlineOn(undefined)}>
                                    <span class="menu-item-note">Offline</span>
                                </Show>
                            </button>
                            <Show when={servers()} fallback={<div class="menu-item" aria-disabled="true"><span class="menu-check" /><span class="menu-item-note">Loading…</span></div>}>
                                <For each={servers()}>
                                    {(m) => (
                                        <button role="menuitemradio" aria-checked={on() === m.name} class="menu-item" onClick={() => pickMachine(m.name)}>
                                            <span class="menu-check">
                                                <Show when={on() === m.name}>
                                                    <Check size={14} />
                                                </Show>
                                            </span>
                                            <Server size={14} />
                                            <span class="menu-item-name">{m.name}</span>
                                            <Show when={offlineOn(m.name)}>
                                                <span class="menu-item-note">Offline</span>
                                            </Show>
                                        </button>
                                    )}
                                </For>
                            </Show>
                        </Menu>
                    </Show>
                    <button class="bar-btn sg-folder" data-tip={folderTip()} aria-label={cwd() ? `Folder: ${folderTip()}` : "Choose a folder"} onClick={() => void pickFolder()}>
                        <Folder size={14} />
                        <span class={cwd() ? "bar-main" : "bar-dim"}>{cwd() ? cwd().replace(/\/+$/, "").split("/").pop() || cwd() : "Choose a folder"}</span>
                    </button>
                    <Show when={folds} fallback={
                        <label class="sg-worktree" data-tip="Start it on a new branch, in a worktree of its own">
                            New worktree
                            <Toggle checked={inWorktree()} onChange={pickWorktree} label="New worktree" />
                        </label>
                    }>
                        <button type="button" class="bar-btn sg-check" role="checkbox" aria-checked={inWorktree()} data-tip="Start it on a new branch, in a worktree of its own" onClick={() => pickWorktree(!inWorktree())}>
                            <span class="sg-box"><Show when={inWorktree()}><Check size={10} stroke-width={3} /></Show></span>
                            <span class="bar-main">New worktree</span>
                        </button>
                    </Show>
                </div>
            </fieldset>
            <footer class="sg-foot">
                <p class="sg-status" data-tone={starting() ? "busy" : message() ? "red" : undefined} role={!starting() && message() ? "alert" : "status"}>
                    <Switch>
                        <Match when={starting()}>
                            <Spinner size={16} /> Starting…
                        </Match>
                        <Match when={message()}>
                            {(m) => (
                                <>
                                    <CircleAlert size={13} />
                                    <span class="sg-status-text">{m()}</span>
                                </>
                            )}
                        </Match>
                        <Match when={blocked()}>
                            {(b) => (
                                <>
                                    <Show when={b() === LOADING_MODELS}>
                                        <Spinner size={16} />
                                    </Show>
                                    <span class="sg-status-text">{b()}</span>
                                </>
                            )}
                        </Match>
                    </Switch>
                </p>
                <button class="btn btn-sm btn-ghost" disabled={starting()} onClick={() => (p.place ? p.place.dismiss.run() : void setSuggestion(p.sessionId, s().id, "dismissed"))}>
                    {p.place?.dismiss.label ?? "Dismiss"}
                </button>
                <Show when={p.place?.ask}>{(ask) => <button class="btn btn-sm" disabled={starting()} onClick={() => ask()()}>Ask</button>}</Show>
                <button class="btn btn-sm btn-primary" disabled={starting() || Boolean(blocked())} onClick={() => void start()}>
                    {problem()?.retry && !starting() && !blocked() ? "Try again" : "Start"}
                </button>
            </footer>
        </section>
    );
}
