import { createEffect, createMemo, createSignal, createUniqueId, For, on, Show } from "solid-js";
import { ArrowLeft, Check, ChevronDown, ChevronLeft, ChevronRight, Infinity as InfinityIcon, Layers, Plus, RefreshCw, Search, Settings2, Star, Zap } from "lucide-solid";
import { planLimitKey, type AccountInfo, type EffortLevel, type ModelSummary, type PlanLimits, type ProviderInfo, type ProviderModels } from "@shared/protocol";
import { app, awayMachine, noModel } from "../state/app";
import { handleFor } from "../state/handles";
import { limitsFor, modelsFor, providersFor, servedFor } from "../state/machines";
import { refreshModels, refreshModelsFor } from "../state/events";
import { toast } from "../state/toasts";
import { setEffort, setModel, setFastMode, setAccount } from "../state/actions";
import { prefs, setPrefs } from "../state/prefs";
import { comparePicks, setAddAccountFor, setComparePicks, setSettingsTab } from "../state/ui";
import { isMod, mod } from "../lib/platform";
import { menuIndex, menuTypeahead } from "../lib/menu";
import { Menu } from "./ui/Menu";
import { ProviderIcon } from "./ui/ProviderIcon";
import { withShortcut } from "../state/keybindings";
import { effortAt, effortBeside, effortKey, effortLevels, effortOf, effortOn, effortStep, takesEffort, type Effort } from "../lib/effort";
import { cliOf, offeredAccounts, sendsAccountPick, sessionAccount } from "../lib/account-pick";
import { limitBadge, limitFor, limitName, meterOf, nearLimit, planTitle, resolvedOn, windowShort, type NearLimit } from "@words/limits";
import { covers } from "../../../src/backends/plan-meter";
import { now } from "../lib/clock";
import { pickerSlot } from "../lib/picker-slot";
import "../styles/model-picker.css";

export function fuzzy(q: string, s: string): boolean {
    q = q.toLowerCase();
    s = s.toLowerCase();
    if (s.includes(q)) return true;
    let i = 0;
    for (const ch of s) if (ch === q[i]) i++;
    return i === q.length;
}

export function shortModel(m?: ModelSummary | { name?: string; id: string }): string {
    if (!m) return "No model";
    return (m.name ?? m.id).replace(/^claude-/i, "Claude ");
}

/** What a parenthesis holds when it's an id ("claude-opus-5-5", "openai/gpt-6"), not words ("recommended"). */
const ID_LIKE = /^[\w.:/@-]*[\d/-][\w.:/@-]*$/;

/**
 * A model's name as the picker shows it, without ids. Claude Code names an alias with what it resolves
 * to, "Opus 5.5 (claude-opus-5-5)": that's "Opus 5.5". A model with no name goes by its id. Search
 * still matches the full name and the id.
 */
export function modelName(m: { name?: string; id: string }): string {
    const full = m.name || m.id;
    const paren = full.match(/^(.*\S)\s+\(([^()\s]+)\)$/);
    return paren && ID_LIKE.test(paren[2]!) ? paren[1]! : full;
}

/** What a saved model that can't be found is called: its provider was removed or turned off. Never its id. */
const UNAVAILABLE_MODEL = "Unavailable model";

/**
 * A saved model's ref ("provider:model") as the user knows it, from the listed models: its name and its provider's, the
 * model id alone for one its provider doesn't list (typed by hand), or `unavailable` when its provider isn't there.
 */
export function refLabel(ref: string, models: readonly ProviderModels[]): { name: string; provider?: string; unavailable?: true } {
    const at = ref.indexOf(":");
    const provider = at > 0 ? ref.slice(0, at) : "";
    const g = models.find((x) => x.provider === provider);
    const m = g?.models.find((x) => x.ref === ref);
    if (m) return { name: modelName(m), provider: g!.providerName };
    if (g) return { name: ref.slice(at + 1), provider: g.providerName };
    return { name: UNAVAILABLE_MODEL, unavailable: true };
}

/** The model a session (or the next one) uses: what the server says, else the listed model with that ref. */
function resolve(current: ModelSummary | undefined, ref: string | undefined, models: ProviderModels[]): ModelSummary | undefined {
    return current ?? models.flatMap((g) => g.models).find((m) => m.ref === ref);
}

const FAVORITES = "favorites";


type Row = { m: ModelSummary; i: number; line: string };
/** A run of rows under one heading: the provider's (or Favorites) in a list, each provider's in search results. */
type Section = { key: string; name: string; provider?: string; rows: Row[] };

/** The CLIs report plans in lower case ("max", "plus"). */
const planLabel = (plan?: string) => (plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : undefined);
/** An account's tooltip: who it is, its plan, and what's wrong with it, if anything. */
const accountDetail = (a: Partial<AccountInfo>) => [a.email, planLabel(a.plan), a.invalid ? "Unavailable" : a.signedIn === false ? "Not signed in" : undefined].filter(Boolean).join(" · ");

/** The line under a model's name: whose it is, in Favorites, where models of every provider are listed together. */
function modelLine(m: ModelSummary, opts: { provider?: string }): string {
    return opts.provider ?? "";
}

/** A menu from a button in the composer: just above it in a session, below it on Home, where the composer sits higher. */
export interface ComposerMenu {
    open: boolean;
    setOpen: (v: boolean) => void;
    placement?: "top" | "bottom";
}

/** Home only: picking several models for one prompt, or why that isn't possible here. */
export interface CompareOption {
    available: boolean;
    why?: string;
}

/**
 * A model picked for something that isn't a session or Home (a suggested task's card): from machine `machine`'s lists
 * (awayMachine's names; undefined: the window's own), which the target gives (`refresh` asks for them, as when the
 * picker opens with none). What's picked goes to `model` and `effort`, not to any session. Its default account; no fast mode.
 */
export interface PickTarget {
    machine: string | undefined;
    model: (ref: string) => void;
    effort: (level: EffortLevel) => void;
    models: () => ProviderModels[];
    providers: () => ProviderInfo[];
    limits: () => Record<string, PlanLimits>;
    served: () => Record<string, string>;
    loading: () => boolean;
    refresh: (again?: boolean) => Promise<void>;
}

const MAX_COMPARE = 4;
const COMPARE_ON = "Each model gets a new worktree. Uncommitted changes aren't carried over.";
const COMPARE_OFF = "Send one prompt to 2–4 models, each in its own worktree";

const FAST_TIP = "Faster replies, higher usage";
const FAST_BUSY = "Change after this reply";

/**
 * The model, and how hard it thinks, in one control: "Opus 5.5 xhigh". Its popover opens on what's changed most:
 * the effort, as a slider, under the model's name (with fast mode's bolt beside it, where the model has it). The
 * name opens the models in the popover's place: search, one provider's list or the favourites, a subscription's
 * account. A model with neither effort nor fast mode opens straight on the models. `effort`, `fast`: the session's,
 * or the next one's. `busy`: a reply is under way, when speed can't change.
 */
// For what loads after the window (lib/picker-slot.ts).
pickerSlot.ModelPicker = ModelPicker;

export function ModelPicker(p: ComposerMenu & { /** The session it's for: its machine's models are offered. */ sessionId?: string; /** A side chat's: the model picked is for it alone, not the one new sessions start with. */ ownOnly?: boolean; /** Not a session's: picked for this. */ pickTarget?: PickTarget; current?: ModelSummary; currentRef?: string; compare?: CompareOption; effort?: EffortLevel; fast?: boolean; busy?: boolean }) {
    let anchor: HTMLButtonElement | undefined;
    let sliderEl: HTMLDivElement | undefined;
    let modelRow: HTMLButtonElement | undefined;
    /** What the popover shows: the effort of the model in use, or the models. */
    const [view, setView] = createSignal<"effort" | "models">("models");
    let input: HTMLInputElement | undefined;
    let list: HTMLDivElement | undefined;
    let filtersEl: HTMLDivElement | undefined;
    let acctEl: HTMLElement | undefined;
    const listId = createUniqueId();
    const typeahead = menuTypeahead();
    const [q, setQ] = createSignal("");
    const [sel, setSel] = createSignal(0);
    const [filter, setFilter] = createSignal<string>(FAVORITES);
    /** The provider filters' fades: "more-l", "more-r", where more pills are scrolled out of sight. */
    const [edges, setEdges] = createSignal("");
    /** The heading's list of accounts is open. */
    const [acctOpen, setAcctOpen] = createSignal(false);
    // The saved model, when nothing is connected, is no model: the chip doesn't name what can't run.
    // Nothing connected on this computer says nothing of another machine's (Home or a session there).
    /** The machine whose models are offered: the pick target's, or the session's (Home's). */
    const machineOn = () => (p.pickTarget ? p.pickTarget.machine : awayMachine(p.sessionId));
    const currentRef = () => p.current?.ref ?? (noModel() && machineOn() === undefined ? undefined : p.currentRef);
    const isCurrent = (ref: string) => ref === currentRef();
    // The machine's that the session is on (one of another machine's, opened in this window, has its own).
    const models = () => (p.pickTarget ? p.pickTarget.models() : modelsFor(p.sessionId));
    const providers = () => (p.pickTarget ? p.pickTarget.providers() : providersFor(p.sessionId));
    const currentModel = createMemo(() => resolve(p.current, currentRef(), models()));
    const currentProvider = () => currentModel()?.provider ?? currentRef()?.split(":")[0];

    // The accounts of the machine the session is on: another machine's session opened here has that machine's.
    const away = () => machineOn() !== undefined;
    const accountInfo = (provider = currentProvider()) => (provider ? providers().find((p) => p.id === cliOf(provider))?.agentCli : undefined);
    /** The session whose model, effort, speed and account it sets: the one it's for, else the one shown (none on Home). */
    // A pick target has no session: nothing here is sent to one, and its accounts are the machine's defaults.
    const target = () => (p.pickTarget ? undefined : (p.sessionId ?? app.activeId));
    const selectedAccount = (provider = currentProvider()) => target() ? sessionAccount(handleFor(target()!)?.view.state.accounts, provider) ?? "default" : accountInfo(provider)?.defaultAccount ?? "default";
    /** Every account the machine has for it. */
    const allAccounts = (provider = currentProvider()) => accountInfo(provider)?.accounts ?? [{ id: "default", name: "Default" }];
    /** The ones to offer (lib/account-pick.ts): not one that isn't signed in on this machine. */
    const accountChoices = (provider = currentProvider()) => offeredAccounts<Partial<AccountInfo> & { id: string; name: string }>(allAccounts(provider), selectedAccount(provider));
    const missingAccount = (provider = currentProvider()) => !allAccounts(provider).some((a) => a.id === selectedAccount(provider));
    const showAccounts = (provider = currentProvider()) => !p.pickTarget && !!accountInfo(provider) && (accountChoices(provider).length > 1 || missingAccount(provider));
    const accountName = (provider = currentProvider()) => accountChoices(provider).find((a) => a.id === selectedAccount(provider))?.name ?? "Removed account";

    // ---- Effort and speed, of the model in use ----
    const reasoning = () => takesEffort(currentModel());
    const fastOk = () => !p.pickTarget && Boolean(currentModel()?.supportsFastMode);
    const fastOn = () => fastOk() && Boolean(p.fast);
    const levels = () => effortLevels(currentModel());
    // Shown at once while the server takes it, so stepping through the levels doesn't lag behind the keys.
    const [pickedEffort, setShownEffort] = createSignal(p.effort);
    const effort = () => effortOn(currentModel(), pickedEffort());
    createEffect(on(() => p.effort, (e) => setShownEffort(() => e)));
    let effortPicks = 0;
    const pickEffort = (id: EffortLevel) => {
        if (id === effort()) return;
        if (id === "persistent") setPrefs("effortBefore", kept(), effort());
        setShownEffort(() => id);
        if (p.pickTarget) return p.pickTarget.effort(id);
        const n = ++effortPicks;
        // Refused (disconnected, say): back to the level in force, so picking it again sends again.
        void setEffort(id, target()).then((ok) => {
            if (!ok && n === effortPicks) setShownEffort(() => p.effort);
        });
    };
    /** Whose level persistent's ∞ goes back to: the session's, new ones', or the task's being picked for. */
    const kept = () => (p.pickTarget ? "pick" : target() ?? "new");
    const back = () => effortStep(currentModel(), effort(), prefs.effortBefore[kept()]);
    /** There's something to set besides the model itself: the popover opens on that. */
    const hasEffortView = () => (reasoning() || fastOk()) && !multi();
    /** To the models, in the popover's place; `seed`: what was typed to get there, into the search. */
    const toModels = (seed = "") => {
        setView("models");
        setQ(seed);
        setSel(seed ? 0 : Math.max(0, rows().findIndex((r) => r.m.ref === currentRef())));
        requestAnimationFrame(() => {
            input?.focus();
            list?.querySelector(".mp-item.sel")?.scrollIntoView({ block: "nearest" });
            filtersEl?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
            measureFilters();
        });
    };
    const toEffort = () => {
        setView("effort");
        requestAnimationFrame(() => (sliderEl?.isConnected ? sliderEl : modelRow)?.focus());
    };
    /** The level on the chip, as it's named everywhere it's set: "xhigh". None chosen: the provider's own, unsaid. */
    const effortWord = () => (reasoning() ? effortOf(effort())?.id : undefined);

    // Providers with something to pick, or an error worth seeing.
    const groups = createMemo(() =>
        models()
            .map((g) => ({ ...g, models: g.models.filter((m) => !m.deprecated || m.ref === currentRef()) }))
            .filter((g) => g.models.length || g.status === "error"),
    );
    // A provider that's gone (an instance removed) by the name the session has for it, never its id.
    const providerName = (id: string) => models().find((g) => g.provider === id)?.providerName ?? (p.current?.provider === id ? p.current.providerName : undefined) ?? UNAVAILABLE_MODEL;
    /** The model can't run (its provider was removed or turned off): the chip says so rather than naming it. */
    const unavailable = () => Boolean(p.current?.unavailable) || (!p.current && Boolean(currentRef()) && models().length > 0 && !currentModel() && Boolean(refLabel(currentRef()!, models()).unavailable));
    /** The model and whose it is: Claude Code's Opus and the Anthropic API's both read "Opus 5.5" on the chip. */
    const chipName = () => {
        if (unavailable()) return p.current?.providerName ? `${UNAVAILABLE_MODEL} · ${p.current.providerName}` : UNAVAILABLE_MODEL;
        const name = currentModel()?.name ?? (currentRef() ? refLabel(currentRef()!, models()).name : "Model");
        const provider = currentProvider();
        return provider ? `${name} · ${providerName(provider)}` : name;
    };
    /** On the chip, the name alone: what an alias resolves to, "(claude-opus-5-5)", is in the list and the tooltip. */
    const chipModel = () => {
        if (unavailable()) return UNAVAILABLE_MODEL;
        const m = currentModel();
        if (m) return modelName(m).replace(/^claude[- ]/i, "");
        return currentRef() ? refLabel(currentRef()!, models()).name : "No model";
    };
    const favorites = createMemo(() => {
        const all = new Map(groups().flatMap((g) => g.models.map((m) => [m.ref, m] as const)));
        return prefs.favoriteModels.map((ref) => all.get(ref)).filter((m): m is ModelSummary => Boolean(m));
    });
    const group = () => groups().find((g) => g.provider === filter());
    /** One provider's models, or the favorites; searching looks through every provider's, under its name. */
    const sections = createMemo((): Section[] => {
        let i = 0;
        const row = (m: ModelSummary, mixed = false): Row => ({ m, i: i++, line: modelLine(m, { provider: mixed ? providerName(m.provider) : undefined }) });
        if (q()) {
            return groups()
                .map((g) => ({ g, models: g.models.filter((m) => fuzzy(q(), `${g.providerName} ${m.name} ${m.id}`)) }))
                .filter((x) => x.models.length)
                .map(({ g, models }) => ({ key: g.provider, name: g.providerName, provider: g.provider, rows: models.map((m) => row(m)) }));
        }
        if (filter() === FAVORITES) return [{ key: FAVORITES, name: "Favorites", rows: favorites().map((m) => row(m, true)) }];
        return [{ key: filter(), name: group()?.providerName ?? providerName(filter()), provider: filter(), rows: (group()?.models ?? []).map((m) => row(m)) }];
    });
    const rows = createMemo(() => sections().flatMap((s) => s.rows));
    const label = () => (q() ? "Results" : (sections()[0]?.name ?? ""));
    const isFav = (ref: string) => prefs.favoriteModels.includes(ref);
    const toggleFav = (ref: string) => setPrefs("favoriteModels", (list) => (list.includes(ref) ? list.filter((r) => r !== ref) : [...list, ref]));
    // Several models: rows toggle, and the default model stays as it is.
    const multi = () => Boolean(p.compare?.available && comparePicks());
    const picks = () => comparePicks() ?? [];
    const picked = (ref: string) => multi() && picks().includes(ref);
    const togglePick = (ref: string) => {
        if (picks().includes(ref)) return setComparePicks(picks().filter((r) => r !== ref));
        if (picks().length >= MAX_COMPARE) return toast(`Up to ${MAX_COMPARE} models at once`, "warn");
        setComparePicks([...picks(), ref]);
    };
    const toggleCompare = () => setComparePicks(multi() ? undefined : currentRef() && !unavailable() ? [currentRef()!] : []);
    // A provider removed or turned off: its models leave the picks too, rather than staying as names that can't run.
    createEffect(on(models, (ms) => {
        const c = comparePicks();
        const kept = c && ms.length ? c.filter((r) => !refLabel(r, ms).unavailable) : c;
        if (kept && kept.length !== c!.length) setComparePicks(kept);
    }, { defer: true }));

    // The provider whose heading has its accounts: a CLI provider, in its own list.
    const acctProvider = () => (!p.pickTarget && !q() && filter() !== FAVORITES && accountInfo(filter()) && accountInfo(filter())!.multiAccount !== false ? filter() : undefined);
    /** A plan nearing or at its limit: its fullest window's percentage, from 80%; 100 once reached. */
    // The limits of the session's machine's accounts: another machine's "Default" isn't this computer's. A named
    // instance has none of its own: it may bill elsewhere, so only its CLI's accounts say theirs, not its models.
    const limitOf = (provider: string, id: string) => (p.pickTarget ? p.pickTarget.limits() : limitsFor(p.sessionId))[planLimitKey(provider, id)];
    const accountLimit = (provider: string, id: string) => {
        return nearLimit(meterOf(limitOf(cliOf(provider), id), now()));
    };
    const accountTip = (provider: string, a: Partial<AccountInfo> & { id: string }) => {
        const m = meterOf(limitOf(cliOf(provider), a.id), now());
        const limits = m?.reached ? `Limit reached${m.resets ? `, resets ${m.resets}` : ""}` : m?.windows.map(windowShort).filter(Boolean).join(", ");
        // Named as every surface names a plan (planTitle), then its email and whether it can be used.
        const title = planTitle(providers().find((x) => x.id === cliOf(provider)), a.id).title;
        return [[title, accountDetail({ ...a, plan: undefined })].filter(Boolean).join(" · "), limits].filter(Boolean).join(". ") || undefined;
    };
    const pickAccount = (provider: string, a: { id: string }) => {
        const needed = Boolean(target() && handleFor(target()!)?.view.state.accountNeeded === cliOf(provider));
        if (sendsAccountPick(a.id, selectedAccount(provider), { missing: missingAccount(provider), needed })) void setAccount(provider, a.id, target());
    };
    const addAccount = (provider: string) => {
        p.setOpen(false);
        setAddAccountFor(cliOf(provider));
        setSettingsTab("providers");
    };

    const measureFilters = () => {
        const f = filtersEl;
        if (!f) return;
        setEdges(`${f.scrollLeft > 2 ? "more-l" : ""} ${f.scrollLeft + f.clientWidth < f.scrollWidth - 2 ? "more-r" : ""}`);
    };
    /** The chosen filter, scrolled into the row's view. */
    const revealFilter = () =>
        requestAnimationFrame(() => {
            filtersEl?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
            measureFilters();
        });
    /** Opens or closes the heading's list of accounts; from the keyboard, focus goes into it (to the session's one) or back to its button. */
    const openAccounts = (open: boolean, focus: boolean) => {
        setAcctOpen(open);
        if (!focus) return;
        const to = open ? (acctEl?.querySelector('.mp-acct-it[aria-checked="true"]') ?? acctEl?.querySelector(".mp-acct-it")) : acctEl?.querySelector(".mp-account");
        (to as HTMLElement | null | undefined)?.focus();
    };

    createEffect(
        on(
            () => p.open,
            (open) => {
                setAcctOpen(false);
                if (!open) return;
                setView(hasEffortView() ? "effort" : "models");
                setQ("");
                // Start where the current model lives.
                const provider = currentProvider();
                setFilter(provider && groups().some((g) => g.provider === provider) ? provider : favorites().length || !groups().length ? FAVORITES : groups()[0]!.provider);
                setSel(Math.max(0, rows().findIndex((r) => r.m.ref === currentRef())));
                // None yet (their first asking failed, say): asked for again, from the session's machine.
                // A pick target on another machine: its models are asked for now, the first time they're wanted.
                if (!models().length) void refresh();
                requestAnimationFrame(() => {
                    if (!p.open) return;
                    list?.querySelector(".mp-item.sel")?.scrollIntoView({ block: "nearest" });
                    filtersEl?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
                    measureFilters();
                });
            },
        ),
    );
    // A new list starts at its top. Set here, not in an effect on q and the filter: opening the picker moves
    // the filter to the current model's provider, and that must not undo its highlight on the current model.
    const show = (provider: string) => {
        setQ("");
        setFilter(provider);
        setSel(0);
        revealFilter();
    };
    // The row's fades follow the tabs when they change.
    createEffect(on(() => (p.open && view() === "models" ? groups().map((g) => g.providerName).join("\0") : undefined), (names) => names !== undefined && requestAnimationFrame(measureFilters), { defer: true }));
    const filterIds = () => [FAVORITES, ...groups().map((g) => g.provider)];
    // Another list's heading starts with its accounts closed.
    createEffect(on(acctProvider, () => setAcctOpen(false), { defer: true }));

    const choose = (m: ModelSummary) => {
        if (multi()) return togglePick(m.ref);
        p.setOpen(false);
        if (p.pickTarget) p.pickTarget.model(m.ref);
        else void setModel(m.ref, target(), !p.ownOnly);
    };
    const refresh = (again = false) => (p.pickTarget ? p.pickTarget.refresh(again) : refreshModelsFor(p.sessionId, again));
    const loading = () => (p.pickTarget ? p.pickTarget.loading() : app.modelsLoading);
    /** The trigger's tooltip ends with the composer's shortcut, which opens a session's (Home's) picker, not a pick target's. */
    const keyed = (text: string) => (p.pickTarget ? text : withShortcut(text, "chat:modelPicker"));
    const onKey = (e: KeyboardEvent) => {
        if (isMod(e) && /^[1-9]$/.test(e.key)) {
            const r = rows()[Number(e.key) - 1];
            e.preventDefault();
            if (r) choose(r.m);
            return;
        }
        const target = e.target as HTMLElement;
        if (view() === "effort") {
            // The slider: ← → step and pick, Home and End jump, 1–n pick one; Enter is done. (The panel takes the keys
            // before the slider sees them, as it keeps focus inside: it moves it here.)
            if (target === sliderEl) {
                if (e.key === "Enter") return void (e.preventDefault(), p.setOpen(false));
                const i = effortKey(e, levels().findIndex((l) => l.id === effort()), levels().length);
                if (i !== undefined) return void (e.preventDefault(), pickEffort(levels()[i]!.id));
            }
            // ↑ ↓ between the model's row and the slider; → on the row, or typing anywhere, goes to the models.
            if (e.key === "ArrowUp" || e.key === "ArrowDown") return void (e.preventDefault(), (target === sliderEl ? modelRow : sliderEl ?? modelRow)?.focus());
            if (e.key === "ArrowRight" && target === modelRow) return void (e.preventDefault(), toModels());
            if (e.key.length === 1 && e.key !== " " && !/^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) return void (e.preventDefault(), toModels(e.key));
            return;
        }
        const tab = target.closest<HTMLElement>('[role="tab"]');
        if (tab && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
            e.preventDefault();
            const tabs = [...tab.parentElement!.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
            const key = e.key === "ArrowLeft" ? "ArrowUp" : e.key === "ArrowRight" ? "ArrowDown" : e.key;
            const next = tabs[menuIndex(tabs.length, tabs.indexOf(tab as HTMLButtonElement), key)];
            next?.focus();
            next?.click();
            return;
        }
        // The accounts list: ↑ and ↓ move through it, and open it from its button.
        const moves = ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key);
        if (moves && target.closest(".mp-acct-menu")) {
            e.preventDefault();
            const items = [...(acctEl?.querySelectorAll<HTMLElement>(".mp-acct-it") ?? [])];
            items[menuIndex(items.length, items.indexOf(target), e.key)]?.focus();
            return;
        }
        if ((e.key === "ArrowDown" || e.key === "ArrowUp") && target.closest(".mp-account")) {
            e.preventDefault();
            openAccounts(true, true);
            return;
        }
        // ← and → in an empty search box move through the provider filters.
        if (target === input && !q() && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
            e.preventDefault();
            const ids = filterIds();
            show(ids[menuIndex(ids.length, ids.indexOf(filter()), e.key === "ArrowLeft" ? "ArrowUp" : "ArrowDown")] ?? FAVORITES);
            return;
        }
        if (target !== input && !target.closest(".mp-list")) return;
        const picks = () => [...(list?.querySelectorAll<HTMLButtonElement>(".mp-item-main") ?? [])];
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
            e.preventDefault();
            const next = menuIndex(rows().length, sel(), e.key);
            if (next < 0) return;
            setSel(next);
            if (target !== input) picks()[next]?.focus();
            list?.querySelector(".mp-item.sel")?.scrollIntoView({ block: "nearest" });
        } else if (e.key === "Enter" && target === input) {
            e.preventDefault();
            const r = rows()[sel()];
            if (r) choose(r.m);
        } else if (target !== input && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            const next = typeahead(rows().map((r) => r.m.name), sel(), e.key);
            if (next >= 0) {
                setSel(next);
                picks()[next]?.focus();
            }
        }
    };
    /** What the list says when it has nothing to show, and the one thing to do about it. */
    const empty = (): { text: string; icon?: "loading" | "error" | "star" | "search"; action?: { label: string; run: () => void } } => {
        const providers = { label: "Set up providers", run: () => (p.setOpen(false), setSettingsTab("providers")) };
        if (p.pickTarget ? loading() && !models().length : app.modelsLoading && !app.models.length) return { text: "Loading models…", icon: "loading" };
        if (q()) return { text: `No models match “${q()}”.`, icon: "search" };
        if (!groups().length) return { text: "No providers yet.", action: providers };
        if (filter() === FAVORITES) return { text: "Star a model to keep it here.", icon: "star" };
        if (group()?.status === "error") return { text: group()?.error ?? "Couldn't load models.", icon: "error", action: { label: "Try again", run: () => void refresh(true) } };
        return { text: "No models." };
    };

    /**
     * What stops a model on its account's plan, when its row has to say it: a model's limit (Fable's) that covers it
     * (the session's own model by the one its CLI served, as the composer; an alias not served yet may be under it),
     * or the plan's own where the account's badge isn't in view (search, Favorites).
     */
    const modelLimit = (m: ModelSummary) => {
        if (!accountInfo(m.provider)) return undefined;
        const meter = meterOf(limitOf(m.provider, selectedAccount(m.provider)), now());
        const account = selectedAccount(m.provider);
        const served = (p.sessionId && isCurrent(m.ref) ? handleFor(p.sessionId)?.view.state.servedModel : undefined) ?? resolvedOn(m, account, p.pickTarget ? p.pickTarget.served() : servedFor(p.sessionId));
        const model = { id: m.id, resolved: served };
        const stop = limitFor(meter, model);
        if (!stop || (!stop.window?.scope && acctProvider() === m.provider)) return undefined;
        const name = stop.window ? `${limitName(stop.window)} limit` : "Limit";
        const sure = !stop.window?.scope || covers(stop.window.scope, model, stop.window.models) === true;
        return `${sure ? `${name} reached` : `May be under the ${name}, reached`}${stop.resets ? `, resets ${stop.resets}` : ""}`;
    };
    const rowView = (r: Row) => {
        const name = modelName(r.m);
        const stopped = () => modelLimit(r.m);
        const i = r.i;
        const on = () => (multi() ? picked(r.m.ref) : isCurrent(r.m.ref));
        return (
            <div class={`mp-item ${i === sel() ? "sel" : ""}`} data-checked={on() || undefined} onMouseMove={() => sel() !== i && setSel(i)}>
                <button
                    class="mp-item-main"
                    id={`${listId}-${i}`}
                    onFocus={() => setSel(i)}
                    role="option"
                    aria-selected={on()}
                    aria-keyshortcuts={i < 9 ? `${mod === "⌘" ? "Meta" : "Control"}+${i + 1}` : undefined}
                    title={[name, r.line].filter(Boolean).join(" · ")}
                    onClick={() => choose(r.m)}
                >
                    {/* A check on the model in use; comparing, a box on each picked one. */}
                    <Show
                        when={multi()}
                        fallback={
                            <span class="menu-check" aria-hidden="true">
                                <Show when={isCurrent(r.m.ref)}>
                                    <Check size={14} />
                                </Show>
                            </span>
                        }
                    >
                        <span class="srow-pick" data-on={picked(r.m.ref) || undefined} aria-hidden="true">
                            <Show when={picked(r.m.ref)}>
                                <Check size={11} stroke-width={3} />
                            </Show>
                        </span>
                    </Show>
                    {/* Whose it is, where the list mixes providers: Favorites and a search. */}
                    <Show when={filter() === FAVORITES || q()}>
                        <ProviderIcon id={r.m.provider} name={providerName(r.m.provider)} size={14} />
                    </Show>
                    <span class="mp-item-name">{name}</span>
                    {/* Its model limit reached: marked as an account at its limit is. */}
                    <Show when={stopped()}>
                        {(title) => <span class="tag" data-tone="amber" title={title()}>limit</span>}
                    </Show>
                    <Show when={i < 9}>
                        <span class="kbd-group" aria-hidden="true">
                            <kbd class="kbd">{mod === "⌘" ? "⌘" : "Ctrl"}</kbd>
                            <kbd class="kbd">{i + 1}</kbd>
                        </span>
                    </Show>
                </button>
                <button onFocus={() => setSel(i)} class="mp-star" aria-pressed={isFav(r.m.ref)} title={isFav(r.m.ref) ? "Remove from Favorites" : "Add to Favorites"} aria-label={isFav(r.m.ref) ? `Remove ${name} from Favorites` : `Add ${name} to Favorites`} onClick={() => toggleFav(r.m.ref)}>
                    <Star size={13} fill={isFav(r.m.ref) ? "currentColor" : "none"} />
                </button>
            </div>
        );
    };

    /**
     * A subscription's account, in its heading: the session's one, opening a short list of them to switch to or add
     * one. Items, not radios: picking one switches the session's account (and restarts its CLI), so it waits for a
     * click or Enter.
     */
    const accounts = (provider: string) => {
        const label = `${providerName(provider)} account`;
        const current = () => accountChoices(provider).find((a) => a.id === selectedAccount(provider));
        // Read through the accessor in the JSX, so an open picker follows the account's limit as it changes.
        const level = (n: () => NearLimit, long: boolean) => <span class="tag" data-tone={n().reached ? "red" : "amber"}>{limitBadge(n(), long)}</span>;
        return (
            <span class="mp-acct" ref={(el) => (acctEl = el)} onFocusOut={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setAcctOpen(false)}>
                <button
                    class="mp-account"
                    data-missing={current() ? undefined : ""}
                    aria-haspopup="menu"
                    aria-expanded={acctOpen()}
                    aria-label={`${label}: ${current()?.name ?? "removed"}`}
                    title={current() && accountTip(provider, current()!)}
                    onClick={(e) => openAccounts(!acctOpen(), e.detail === 0)}
                >
                    <span class="truncate">{current()?.name ?? "Choose account"}</span>
                    <Show when={current() && accountLimit(provider, current()!.id)}>{(l) => level(l, false)}</Show>
                    <ChevronDown size={12} />
                </button>
                <Show when={acctOpen()}>
                    <div class="menu mp-acct-menu" role="menu" aria-label={label}>
                        <For each={accountChoices(provider)}>
                            {(a) => {
                                const on = () => a.id === selectedAccount(provider);
                                return (
                                    <button
                                        class="menu-item mp-acct-it"
                                        role="menuitemradio"
                                        aria-checked={on()}
                                        title={accountTip(provider, a)}
                                        onClick={() => {
                                            pickAccount(provider, a);
                                            openAccounts(false, true);
                                        }}
                                    >
                                        <span class="menu-check">
                                            <Show when={on()}>
                                                <Check size={14} />
                                            </Show>
                                        </span>
                                        <span class="menu-item-name">{a.name}</span>
                                        <Show when={accountLimit(provider, a.id)}>{(l) => <span class="menu-item-note">{level(l, true)}</span>}</Show>
                                    </button>
                                );
                            }}
                        </For>
                        {/* Settings adds to this computer: not offered for another machine's session. */}
                        <Show when={!away()}>
                            <div class="menu-sep" role="separator" />
                            <button class="menu-item mp-acct-it" role="menuitem" onClick={() => addAccount(provider)}>
                                <Plus size={14} />
                                <span class="menu-item-name">Add account</span>
                            </button>
                        </Show>
                    </div>
                </Show>
            </span>
        );
    };

    /** Searching, each provider's matches under its name. */
    const heading = (s: Section) => <div class="menu-label">{s.name}</div>;

    return (
        <>
            {/* Keep the trigger mounted when Compare changes so Menu can restore focus. */}
            <button ref={anchor} class={`bar-btn model ${multi() ? "on" : ""}`} aria-haspopup="dialog" aria-expanded={p.open} onClick={() => p.setOpen(!p.open)} title={multi() ? picks().map((r) => refLabel(r, models()).name).join(", ") || "Pick 2 to 4 models" : keyed([chipName(), showAccounts() ? accountName() : undefined, reasoning() && effortOf(effort()) ? `${effortOf(effort())!.label} effort` : undefined, fastOn() ? "fast mode" : undefined].filter(Boolean).join(" · "))}>
                <Show when={multi()} fallback={
                    <>
                        {/* Fast mode: its bolt first, ahead of the provider's mark and the name. */}
                        <Show when={fastOn()}>
                            <Zap size={12} class="bar-fast" fill="currentColor" aria-hidden="true" />
                        </Show>
                        <Show when={!unavailable() && currentProvider()}>{(id) => <ProviderIcon id={id()} name={providerName(id())} size={14} />}</Show>
                        <span class="bar-main">{chipModel()}</span>
                        {/* How hard it thinks, after its name, a step quieter: "Opus 5.5 xhigh". */}
                        <Show when={effortWord()}>{(w) => <span class="bar-dim">{w()}<span class="sr-only"> effort</span></span>}</Show>
                        <Show when={fastOn()}>
                            <span class="sr-only">, fast mode on</span>
                        </Show>
                        {/* The icon is hidden from assistive tech, so the provider is named for it here. */}
                        <Show when={!unavailable() && currentProvider()}>{(id) => <span class="sr-only">, {providerName(id())}</span>}</Show>
                        {/* The account isn't named here (the tooltip does), except when it's gone: nothing runs until another is picked. */}
                        <Show when={showAccounts() && missingAccount()}><span class="bar-warn pick-acct">· Removed account</span></Show>
                    </>
                }>
                    <Layers size={14} />
                    <span class="bar-main">{picks().length >= 2 ? `${picks().length} models` : "Pick 2–4 models"}</span>
                </Show>
                <ChevronDown size={13} class="bar-chev" />
            </button>
            <Menu
                label="Choose a model"
                kind="dialog"
                initialFocus={() => {
                    if (view() === "effort") return sliderEl?.isConnected ? sliderEl : modelRow;
                    // The session's account was removed (#410): it opens on that CLI's accounts, to pick another.
                    const provider = currentProvider();
                    if (!provider || acctProvider() !== provider || !missingAccount(provider) || !acctEl) return input;
                    openAccounts(true, false);
                    return acctEl.querySelector<HTMLElement>(".mp-acct-it") ?? input;
                }}
                onKeyDown={onKey}
                // Escape closes the accounts list first, back to its button; then the models, back to the effort they were opened from.
                onEscape={() => (acctOpen() ? (openAccounts(false, true), true) : view() === "models" && hasEffortView() ? (toEffort(), true) : false)}
                open={p.open}
                anchor={() => anchor}
                onClose={() => p.setOpen(false)}
                placement={p.placement ?? "top"}
                align="start"
                offset={8}
                width={348}
                maxHeight={480}
                minHeight={view() === "effort" ? 0 : 200}
                // The models: one height (model-picker.css .mp-fixed), whatever the tab, the search or how many rows; the
                // rows scroll in it. The effort view keeps its own size.
                class={view() === "models" ? `menu mp mp-fixed${p.compare ? " mp-has-foot" : ""}` : "menu mp"}
                exit
            >
                <Show when={view() === "effort"}>
                    {/* The model in use and how hard it thinks; its name opens the models. Fast mode's bolt beside it. */}
                    <div class="mp-effort">
                        <div class="mp-row">
                            <button ref={modelRow} class="mp-current" title="Change model" aria-label={`${chipName()}. Change model`} onClick={() => toModels()}>
                                <Show when={currentProvider()}>{(id) => <ProviderIcon id={id()} name={providerName(id())} size={15} />}</Show>
                                <span class="mp-current-name">{chipModel()}</span>
                                <Show when={reasoning() && effortBeside(chipModel(), effort())}>{(w) => <span class="bar-dim">{w()}</span>}</Show>
                                <ChevronRight size={13} class="mp-current-chev" />
                            </button>
                            <Show when={fastOk()}>
                                <button class="mp-fast" aria-pressed={fastOn()} aria-label="Fast mode" aria-disabled={p.busy || undefined} title={p.busy ? FAST_BUSY : FAST_TIP} onClick={() => !p.busy && void setFastMode(!p.fast, target())}>
                                    <Zap size={14} fill={fastOn() ? "currentColor" : "none"} />
                                    Fast
                                </button>
                            </Show>
                        </div>
                        <Show when={reasoning()}>
                            <EffortSlider ref={(el) => (sliderEl = el)} levels={levels()} value={effort()} back={back()} onChange={pickEffort} />
                        </Show>
                    </div>
                </Show>
                <Show when={view() === "models"}>
                {/* A click anywhere else in the picker closes the accounts list. */}
                <div class="mp-models" onPointerDown={(e) => acctOpen() && !acctEl?.contains(e.target as Node) && setAcctOpen(false)}>
                    <div class="mp-search">
                        {/* Back to the effort, where the picker opened on it. */}
                        <Show when={hasEffortView()} fallback={<Search size={14} class="mp-search-icon" />}>
                            <button class="icon-btn icon-btn-sm" title="Back" aria-label="Back to effort" onClick={toEffort}>
                                <ArrowLeft size={14} />
                            </button>
                        </Show>
                        <input ref={input} role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-activedescendant={rows()[sel()] ? `${listId}-${sel()}` : undefined} value={q()} onInput={(e) => (setQ(e.currentTarget.value), setSel(0))} placeholder="Search models…" aria-label="Search models" spellcheck={false} />
                        {/* While the lists come in, the button rests (dimmed); the list itself says it's loading when it's empty. */}
                        <button class="icon-btn icon-btn-sm" title={loading() ? "Refreshing…" : "Refresh model lists"} aria-label="Refresh model lists" onClick={() => void refresh(true)} disabled={loading()}>
                            <RefreshCw size={13} />
                        </button>
                        <button class="icon-btn icon-btn-sm" title="Providers…" aria-label="Set up providers" onClick={() => (p.setOpen(false), setSettingsTab("providers"))}>
                            <Settings2 size={14} />
                        </button>
                    </div>
                    {/* Whose models are listed: Favorites or one provider's, by its mark, in one row that scrolls sideways
                        (a swipe, a wheel, or the arrow at an edge with more past it). Searching, every provider's are. */}
                    <Show when={!q() && groups().length}>
                        <div class="mp-tabs">
                            <div
                                class={`mp-tablist ${edges()}`}
                                ref={filtersEl}
                                role="tablist"
                                aria-label="Providers"
                                onScroll={measureFilters}
                                onWheel={(e) => {
                                    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
                                    e.currentTarget.scrollLeft += e.deltaY;
                                    e.preventDefault();
                                }}
                            >
                                <button class="mp-tab" role="tab" aria-selected={filter() === FAVORITES} title="Favorites" onClick={(e) => (show(FAVORITES), e.detail && input?.focus())}>
                                    <Star size={14} fill={filter() === FAVORITES ? "currentColor" : "none"} />
                                    <span class="sr-only">Favorites</span>
                                </button>
                                <For each={groups()}>
                                    {(g) => (
                                        <button
                                            class="mp-tab"
                                            role="tab"
                                            aria-selected={filter() === g.provider}
                                            aria-label={g.provider === currentProvider() ? `${g.providerName}, current model` : undefined}
                                            title={g.status === "error" ? (g.error ?? "Couldn't list its models") : g.status === "cached" ? "Saved list: no answer" : g.providerName}
                                            onClick={(e) => (show(g.provider), e.detail && input?.focus())}
                                        >
                                            <ProviderIcon id={g.provider} name={g.providerName} size={14} />
                                            <span class="sr-only">{g.providerName}</span>
                                            <Show when={g.status === "error" && filter() !== g.provider}>
                                                <span class="mp-tab-dot" />
                                            </Show>
                                        </button>
                                    )}
                                </For>
                            </div>
                            <For each={[-1, 1] as const}>
                                {(dir) => (
                                    <Show when={edges().includes(dir < 0 ? "more-l" : "more-r")}>
                                        <button
                                            class={`icon-btn icon-btn-sm mp-more ${dir < 0 ? "l" : "r"}`}
                                            tabIndex={-1}
                                            aria-label={dir < 0 ? "Earlier providers" : "More providers"}
                                            onClick={() => filtersEl?.scrollBy({ left: dir * Math.max(80, filtersEl.clientWidth - 60), behavior: "smooth" })}
                                        >
                                            {dir < 0 ? <ChevronLeft size={13} /> : <ChevronRight size={13} />}
                                        </button>
                                    </Show>
                                )}
                            </For>
                        </div>
                        {/* Whose models these are, and the provider's account at its end where it's a subscription with accounts. */}
                        <div class="mp-caption">
                            <span class="mp-caption-name">{filter() === FAVORITES ? "Favorites" : group()?.providerName}</span>
                            {/* Rebuilt only when the list changes, so the accounts list (and focus in it) survives an update. */}
                            <Show when={acctProvider()} keyed>
                                {(id) => accounts(id)}
                            </Show>
                        </div>
                    </Show>
                    <Show when={acctProvider() && missingAccount(acctProvider())}>
                        <p class="mp-note mp-note-warn">This session's account was removed. Choose another.</p>
                    </Show>
                    <div class="mp-list" ref={list} id={listId} role="listbox" aria-label={label()} aria-multiselectable={multi()}>
                        <Show
                            when={rows().length}
                            fallback={
                                <div class="mp-empty" role="status">
                                    <p>{empty().text}</p>
                                    <Show when={empty().action}>
                                        {(a) => (
                                            <button class="btn btn-sm" onClick={() => a().run()}>
                                                {a().label}
                                            </button>
                                        )}
                                    </Show>
                                </div>
                            }
                        >
                            {/* A saved list, when the provider didn't answer this time. */}
                            <Show when={!q() && filter() !== FAVORITES && group()?.status === "cached"}>
                                <p class="mp-note">Saved list. Refresh to update.</p>
                            </Show>
                            <Show when={q()} fallback={<For each={rows()}>{rowView}</For>}>
                                <For each={sections()}>
                                    {(s) => (
                                        <div class="mp-group" role="group" aria-label={s.name}>
                                            {heading(s)}
                                            <For each={s.rows}>{rowView}</For>
                                        </div>
                                    )}
                                </For>
                            </Show>
                        </Show>
                    </div>
                    <Show when={p.compare}>
                        {(c) => (
                            <div class="mp-foot">
                                <div class="mp-compare">
                                    <span class="mp-compare-label" title={!c().available ? c().why : multi() ? COMPARE_ON : COMPARE_OFF}>
                                        Compare models
                                        <Show when={multi()}>
                                            <span class="bar-dim">{picks().length} picked</span>
                                        </Show>
                                    </span>
                                    <button class="switch" role="switch" aria-checked={multi()} aria-label="Compare models" disabled={!c().available} onClick={toggleCompare}>
                                        <span class="switch-knob" />
                                    </button>
                                </div>
                                <Show when={multi()}>
                                    <p class="mp-note">{COMPARE_ON}</p>
                                </Show>
                                <Show when={!c().available && c().why}>
                                    <p class="mp-note">{c().why}</p>
                                </Show>
                            </div>
                        )}
                    </Show>
                </div>
                </Show>
            </Menu>
        </>
    );
}

/**
 * Effort as a slider, from Quick to Thorough: a knob that stops at a dot per level the model takes, the track filled
 * up to it, each level's name under its dot. Click or drag along it, or use the arrows, Home/End and 1–n (the picker's onKey); hovering
 * a level's dot marks it, to show where a click would put the knob. It applies as it moves.
 * Persistent, on a model that has it, is a last stop set apart from the levels: an ∞ the track runs on to, which is the
 * knob while it's on. Pressing it again goes `back`.
 */
function EffortSlider(p: { levels: Effort[]; value?: EffortLevel; back?: EffortLevel; onChange: (id: EffortLevel) => void; ref?: (el: HTMLDivElement) => void }) {
    let el: HTMLDivElement | undefined;
    const [down, setDown] = createSignal(false);
    const [hover, setHover] = createSignal(-1);
    const at = () => p.levels.findIndex((e) => e.id === p.value);
    const tip = () => p.levels.at(-1)?.tip;
    /** The levels, without persistent after them. */
    const steps = () => (tip() ? p.levels.slice(0, -1) : p.levels);
    const on = () => p.value === "persistent";
    /** How much of the track the levels take. */
    const span = () => (tip() ? 0.86 : 1);
    // Where a stop is along the track, 0 to 100%.
    const place = (i: number) => `${(i < steps().length ? (Math.max(i, 0) / (steps().length - 1 || 1)) * span() : 1) * 100}%`;
    const go = (i: number) => {
        const l = p.levels[i];
        if (l && l.id !== p.value) p.onChange(l.id);
    };
    // The stops run the track's whole width, the first at its left edge and the last at its right.
    const under = (e: PointerEvent) => {
        const r = el!.getBoundingClientRect();
        return tip() && e.clientX > r.left + r.width * 0.93 ? steps().length : effortAt(e.clientX, r.left, r.width * span(), steps().length, 0);
    };
    /** Pressed on the ∞ while it's on, and not dragged off it: letting go turns it off. */
    let again = false;
    const up = () => setDown(false);
    return (
        <div class="effort" data-unset={at() < 0 || undefined} data-inf={tip() ? (on() ? "on" : "off") : undefined}>
            <div
                ref={(e) => {
                    el = e;
                    p.ref?.(e);
                }}
                class="effort-track"
                data-drag={down() || undefined}
                role="slider"
                tabIndex={0}
                aria-label="Reasoning effort"
                aria-valuemin={at() < 0 ? 0 : 1}
                aria-valuemax={p.levels.length}
                aria-valuenow={at() + 1}
                aria-valuetext={p.levels[at()]?.label ?? "Default"}
                onPointerDown={(e) => {
                    // Only the primary button picks; a right- or middle-click leaves the level alone.
                    if (e.button !== 0) return;
                    e.preventDefault();
                    // Focused by the pointer: no focus ring, as a click would leave.
                    el!.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
                    try {
                        el!.setPointerCapture(e.pointerId);
                    } catch {
                        // Synthetic events have no pointer to capture.
                    }
                    setDown(true);
                    again = on() && under(e) === at();
                    go(under(e));
                }}
                onPointerMove={(e) => {
                    const i = under(e);
                    if (!down()) return setHover(i);
                    if (i !== at()) again = false;
                    go(i);
                }}
                onPointerLeave={() => setHover(-1)}
                onPointerUp={() => {
                    up();
                    if (again) p.onChange(p.back!);
                    again = false;
                }}
                onPointerCancel={up}
            >
                <span class="effort-fill" style={{ width: place(at()) }} aria-hidden="true" />
                <For each={steps()}>
                    {(l, i) => <span class="effort-stop" data-on={i() <= at() || undefined} data-hov={(i() === hover() && i() !== at() && !down()) || undefined} title={l.label} style={{ left: place(i()) }} aria-hidden="true" />}
                </For>
                <span class="effort-thumb" hidden={at() < 0} style={{ left: place(at()) }} aria-hidden="true" />
                <Show when={tip()}><span class="effort-inf" title={`Persistent: ${tip()}`} aria-hidden="true"><InfinityIcon size={15} /></span></Show>
            </div>
            {/* Each level's name under its stop: a click there picks it, as a click on the track does. */}
            <div class="effort-labels" aria-hidden="true">
                <Show when={!on()} fallback={tip()}>
                    <For each={steps()}>
                        {(l, i) => (
                            <button class="effort-label" tabIndex={-1} data-on={i() === at() || undefined} style={{ left: place(i()) }} onClick={() => go(i())}>
                                {l.label}
                            </button>
                        )}
                    </For>
                </Show>
            </div>
        </div>
    );
}
