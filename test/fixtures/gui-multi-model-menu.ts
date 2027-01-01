import * as catalog from "../../gui/src/lib/model-catalog";
import { createComparison, compareLabel, PICK_MODELS } from "../../gui/src/lib/comparison";
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { createEffect, createSignal, onCleanup } from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import { menuIndex, menuTypeahead, mountMenu } from "../../gui/src/lib/menu";
import { effortBeside, effortKey, effortLevels, effortOf, effortOn, effortStep, takesEffort } from "../../gui/src/lib/effort";
import { limitBadge, limitFor, limitName, meterOf, nearLimit, planTitle, resolvedOn, windowShort } from "../../gui/src/lib/limits";
import { covers } from "../../src/server/plan-meter";
import { tokens } from "../../gui/src/lib/format";
import { planLimitKey } from "../../src/server/protocol";

import { pickerAccounts, sendsAccountPick } from "../../gui/src/lib/account-pick";


const cleanups: (() => void)[] = [];
function test(_name: string, run: () => void) {
    try { run(); } finally { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); }
}
const source = (name: string) => readFileSync(new URL(`../../gui/src/components/${name}.tsx`, import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "");

function picker(available = true, more: { groups?: any[]; providers?: any[]; machineProviders?: any[]; machineLimits?: Record<string, any>; limits?: Record<string, any> | (() => Record<string, any>); away?: string; /** A session on `current`, whose CLI served it as `served`. */ session?: { current: string; served?: string; accounts?: Record<string, string> } } = {}) {
    const root = node("root");
    const body = node("body");
    let active: any = body;
    let listener: ((e: any) => void) | undefined;
    const frames = new Map<number, () => void>();
    let frameId = 0;
    const oldRequest = globalThis.requestAnimationFrame;
    const oldCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: () => void) => { frames.set(++frameId, cb); return frameId; }) as any;
    globalThis.cancelAnimationFrame = (id) => { frames.delete(id); };
    cleanups.push(() => { globalThis.requestAnimationFrame = oldRequest; globalThis.cancelAnimationFrame = oldCancel; });
    const doc = {
        body,
        get activeElement() { return active === body || active.isConnected ? active : body; },
        addEventListener(_name: string, fn: any) { listener = fn; },
        removeEventListener(_name: string, fn: any) { if (listener === fn) listener = undefined; },
    };
    const matches = (n: Node, selector: string): boolean => selector.split(",").some((s) => {
        s = s.trim();
        if (s === ":disabled") return !!n.props.disabled;
        if (s === "[tabindex]") return n.props.tabIndex !== undefined;
        const role = s.match(/^\[role="(.*)"\]$/)?.[1];
        if (role) return n.props.role === role;
        if (s.startsWith(".")) return s.slice(1).split(".").every((c) => (n.props.class ?? "").split(" ").includes(c));
        return n.tag === s;
    });
    const adapt = (n: Node): any => {
        if ("focus" in n) return n;
        Object.defineProperties(n, {
            isConnected: { get: () => all(root).includes(n) },
            tabIndex: { get: () => n.props.tabIndex ?? (["input", "button", "select"].includes(n.tag) ? 0 : -1) },
            parentElement: { get: () => n.parent && adapt(n.parent) },
        });
        return Object.assign(n, {
            ownerDocument: doc,
            focus() { active = n; n.props.onFocus?.({ currentTarget: n, target: n }); },
            // detail 0: a keyboard activation, as the browser reports one.
            click() { if (!n.props.disabled) n.props.onClick?.({ detail: 0, currentTarget: n, target: n }); },
            scrollIntoView() {}, getClientRects: () => [{}],
            // mountMenu's click guard for aria-disabled rows; click() here calls the handler directly.
            addEventListener() {}, removeEventListener() {},
            matches: (s: string) => matches(n, s),
            getAttribute: (s: string) => n.props[s] === undefined ? null : String(n.props[s]),
            contains: (target: Node) => all(n).includes(target),
            closest: (s: string): any => matches(n, s) ? n : n.parent ? adapt(n.parent).closest(s) : null,
            querySelectorAll: (s: string) => all(n).slice(1).filter((el) => matches(el, s)).map(adapt),
            querySelector: (s: string) => all(n).slice(1).filter((el) => matches(el, s)).map(adapt)[0] ?? null,
        });
    };
    // Real Menu + controller and Solid reconciliation; only DOM/portal placement is adapted.
    const Menu = component(source("ui/Menu"), "Menu", {
        Popover(p: any) {
            const panel = node("dialog");
            renderer.insert(panel, () => p.open ? p.children : undefined);
            createEffect(() => {
                if (p.open) {
                    all(root).forEach(adapt);
                    onCleanup(mountMenu(adapt(panel), p.behavior));
                }
            });
            return panel;
        },
    });
    const [open, setOpen] = createSignal(false);
    const chosen: string[] = [];
    const warnings: string[] = [];
    const accountPicks: string[] = [];
    const models = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"].map((name) => ({ ref: `mock:${name}`, id: name, name, provider: "mock" }));
    const [listed, setListed] = createSignal(models);
    const modelsFor = () => [{ provider: "mock", providerName: "Mock", models: listed() }, ...(more.groups ?? [])];
    const comparison = createComparison(() => "home", modelsFor, (message) => warnings.push(message));
    const ModelPicker = component(source("ModelPicker"), "ModelPicker", {
        pickerSlot: {},
        Menu, menuIndex, menuTypeahead, ...catalog, comparison, compareLabel, PICK_MODELS, planLimitKey, meterOf, nearLimit, limitBadge, limitFor, limitName, windowShort, planTitle, covers, resolvedOn, servedFor: () => ({}), tokens, now: () => 0,
        // The effort of the model in use, under the list (none of these models takes one).
        takesEffort, effortLevels, effortOf, effortOn, effortStep, effortBeside, effortKey, setEffort: async () => true, setFastMode() {},
        // None of the window's own: what's offered is the session's machine's (modelsFor), whichever that is.
        app: { models: [], providers: more.providers ?? [], get limits() { return (typeof more.limits === "function" ? more.limits() : more.limits) ?? {}; } },
        refreshModelsFor() {}, connFor: () => "open", awayMachine: () => more.away,
        modelsFor,
        // Another machine's session has that machine's providers, never the window's own.
        providersFor: () => (more.away === undefined ? more.providers : more.machineProviders) ?? [],
        // And that machine's accounts' limits.
        limitsFor: () => (more.away === undefined ? (typeof more.limits === "function" ? more.limits() : more.limits) : more.machineLimits) ?? {},
        sendsAccountPick, pickerAccounts, setAccount: (provider: string, id: string) => accountPicks.push(`${provider}:${id}`),
        prefs: { favoriteModels: [], effortBefore: {} }, setPrefs() {}, handleFor: () => (more.session ? { view: { state: { servedModel: more.session.served, accounts: more.session.accounts ?? {} } } } : undefined), noModel: () => false, refreshModels() {},
        setModel: (ref: string) => chosen.push(ref), setAddAccountFor() {}, setSettingsTab() {}, toast: (msg: string) => warnings.push(msg),
        isMod: (e: any) => e.ctrlKey, mod: "Ctrl", withShortcut: (label: string, action: string) => (action === "chat:modelPicker" ? `${label} (Ctrl+/)` : label), ProviderIcon: () => node("icon"),
        ...Object.fromEntries(["Brain", "Check", "ChevronDown", "CircleAlert", "Layers", "Plus", "RefreshCw", "Search", "Settings2", "Star", "UserRound", "Zap", "Spinner"].map((name) => [name, () => node("icon")])),
    });
    cleanups.push(renderer.render(() => ModelPicker({ get open() { return open(); }, setOpen, currentRef: more.session?.current ?? models[0]!.ref, ...(more.session ? { sessionId: "s" } : {}), compare: { available, why: "Requires a Git project" } }), root));
    const find = (predicate: (n: Node) => boolean) => adapt(all(root).find(predicate)!);
    const trigger = find((n) => n.tag === "button" && n.props["aria-haspopup"] === "dialog");
    const key = (key: string, extra: Record<string, any> = {}) => {
        // Nodes rendered since the picker opened (a heading, the accounts list) get their DOM methods too.
        all(root).forEach(adapt);
        const target = doc.activeElement;
        const e = { key, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
        listener?.(e);
        // Model the browser's default button activation after the production key handler.
        if (!e.defaultPrevented && target.tag === "button" && ["Enter", " "].includes(key)) target.click();
        return e;
    };
    trigger.focus(); trigger.click();
    for (const [id, cb] of frames) { frames.delete(id); cb(); }
    return { root, doc, trigger, key, open, comparePicks: comparison.picks,
        omit: (id: string) => setListed(models.filter((m) => m.id !== id)),
        problem: () => comparison.problem({ available: true }), chosen, warnings, accountPicks, find,
        tabs: () => all(root).filter((n) => n.props.role === "tab").map(adapt),
        accountButton: () => find((n) => n.tag === "button" && (n.props.class ?? "").split(" ").includes("mp-account")),
        accountButtons: () => all(root).filter((n) => n.tag === "button" && (n.props.class ?? "").split(" ").includes("mp-account")).length,
        accountItems: () => all(root).filter((n) => n.tag === "button" && (n.props.class ?? "").split(" ").includes("mp-acct-it")).map(adapt),
        search: () => find((n) => n.props.role === "combobox"),
        toggle: () => find((n) => n.props.role === "switch"),
        options: () => all(root).filter((n) => n.props.role === "option").map(adapt),
    };
}

test("Compare keyboard toggles keep the Menu open and restore the same trigger on Escape", () => {
    const f = picker();
    expect(f.doc.activeElement).toBe(f.search());
    f.key("Tab", { shiftKey: true });
    expect(f.doc.activeElement).toBe(f.toggle());
    f.key(" ");
    expect(f.comparePicks()).toEqual(["mock:Alpha"]);
    expect(f.doc.activeElement).toBe(f.toggle());
    expect(f.open()).toBe(true);
    expect(text(f.trigger)).toContain("Pick 2–4 models");
    expect(f.options()[0].props["aria-selected"]).toBe(true);
    expect(f.find((n) => n.props.role === "listbox").props["aria-multiselectable"]).toBe(true);
    f.key("Tab");
    expect(f.doc.activeElement).toBe(f.search());
    f.key("ArrowDown"); f.key("Enter");
    expect(f.comparePicks()).toEqual(["mock:Alpha", "mock:Bravo"]);
    expect(f.doc.activeElement).toBe(f.search());
    expect(text(f.trigger)).toContain("2 models");
    const option = f.options()[1];
    option.focus(); f.key(" ");
    expect(f.comparePicks()).toEqual(["mock:Alpha"]);
    expect(f.doc.activeElement).toBe(option);
    f.key("Enter");
    expect(f.comparePicks()).toEqual(["mock:Alpha", "mock:Bravo"]);
    f.key("3", { ctrlKey: true }); f.key("4", { ctrlKey: true }); f.key("5", { ctrlKey: true });
    expect(f.comparePicks()).toHaveLength(4);
    expect(f.warnings).toEqual(["Up to 4 models at once"]);
    expect(f.chosen).toEqual([]);
    expect(f.open()).toBe(true);
    f.key("Escape");
    expect(f.open()).toBe(false);
    expect(f.doc.activeElement).toBe(f.trigger);
    expect(f.trigger.isConnected).toBe(true);
});

test("turning Compare off restores single-select behavior without replacing the trigger", () => {
    const f = picker();
    f.toggle().focus(); f.key("Enter"); f.key("Enter");
    expect(f.comparePicks()).toBeUndefined();
    expect(f.open()).toBe(true);
    expect(f.doc.activeElement).toBe(f.toggle());
    f.search().focus(); f.key("ArrowDown"); f.key("Enter");
    expect(f.chosen).toEqual(["mock:Bravo"]);
    expect(f.open()).toBe(false);
    expect(f.doc.activeElement).toBe(f.trigger);
});

test("unavailable Compare is disabled and excluded from keyboard focus", () => {
    const f = picker(false);
    expect(f.toggle().props.disabled).toBe(true);
    f.key("Tab", { shiftKey: true });
    expect(f.doc.activeElement).not.toBe(f.toggle());
    f.toggle().click();
    expect(f.comparePicks()).toBeUndefined();
    expect(text(f.root)).toContain("Requires a Git project");
});

test("a missing selection can be removed without losing other models or sending silently", () => {
    const f = picker();
    f.toggle().click();
    f.options()[1].click();
    f.options()[2].click();
    expect(f.comparePicks()).toEqual(["mock:Alpha", "mock:Bravo", "mock:Charlie"]);
    f.omit("Bravo");
    expect(f.problem()).toContain("Bravo");
    expect(f.comparePicks()).toHaveLength(3);
    f.find((n) => n.tag === "button" && text(n).includes("Remove Bravo")).click();
    expect(f.comparePicks()).toEqual(["mock:Alpha", "mock:Charlie"]);
    expect(f.problem()).toBeUndefined();
});

test("the model chip's tooltip and accessible name say whose model it is", () => {
    const f = picker();
    f.key("Escape");
    // Claude Code's Opus and the Anthropic API's read the same on the chip; the provider tells them apart.
    expect(f.trigger.props.title).toBe("Alpha · Mock (Ctrl+/)");
    // The accessible name is the chip's own text plus the provider the hidden icon stands for.
    expect(f.trigger.props["aria-label"]).toBeUndefined();
    expect(text(f.trigger)).toBe("Alpha, Mock");
});

test("provider filters show one provider's models, by name alone; search finds every provider's, under its name", () => {
    const big = { ref: "api:big", id: "big-model-1", name: "Big", provider: "api", contextWindow: 200_000, pricing: { input: 3, output: 15 } };
    const tiny = { ref: "api:tiny", id: "tiny", name: "Tiny", provider: "api", pricing: { input: 0.004, output: 0 }, pricingEstimated: true };
    const f = picker(true, { groups: [{ provider: "api", providerName: "API", models: [big, tiny] }] });
    expect(f.tabs().map(text)).toEqual(["Favorites", "Mock", "API"]);
    expect(f.tabs()[1].props["aria-selected"]).toBe(true);
    expect(f.options()).toHaveLength(5);
    f.tabs()[2].click();
    // Its name only: no id, context window or price under it.
    expect(f.options().map(text)).toEqual(["BigCtrl1", "TinyCtrl2"]);
    // ← in the empty search box goes back a filter.
    f.search().focus(); f.key("ArrowLeft");
    expect(f.tabs()[1].props["aria-selected"]).toBe(true);
    f.search().props.onInput({ currentTarget: { value: "b" } });
    const groups = all(f.root).filter((n) => n.props.role === "group");
    expect(groups.map((g) => g.props["aria-label"])).toEqual(["Mock", "API"]);
    expect(f.options().map((o) => o.props.id.endsWith("-0") || o.props.id.endsWith("-1"))).toEqual([true, true]);
    f.key("ArrowDown"); f.key("Enter");
    expect(f.chosen).toEqual(["api:big"]);
});

test("a subscription's account is a button in its heading, opening its accounts: the session's one checked, a reached plan marked", () => {
    const cli = { ref: "cli:fast", id: "fast", name: "Fast", provider: "cli" };
    const accounts = [{ id: "default", name: "Work", email: "w@example.com" }, { id: "p", name: "Personal", plan: "max" }];
    const f = picker(true, {
        groups: [{ provider: "cli", providerName: "CLI", models: [cli] }],
        providers: [{ id: "cli", name: "CLI", agentCli: { accounts, defaultAccount: "default" } }],
        limits: { [planLimitKey("cli", "p")]: { provider: "cli", accountId: "p", windows: [{ label: "5-hour", usedPercent: 100, reached: true }], at: 0 } },
    });
    f.tabs()[2].click();
    const button = f.accountButton();
    expect(text(button)).toBe("Work");
    expect(button.props["aria-expanded"]).toBe(false);
    expect(f.accountItems()).toEqual([]);
    // From the keyboard, it opens on the session's account.
    button.focus(); f.key("Enter");
    expect(button.props["aria-expanded"]).toBe(true);
    const items = f.accountItems;
    expect(items().map(text)).toEqual(["Work", "PersonalLimit reached", "Add account"]);
    expect(items().map((r) => r.props["aria-checked"])).toEqual([true, false, undefined]);
    expect(items()[1].props.title).toBe("CLI Max · Personal. Limit reached");
    expect(f.doc.activeElement).toBe(items()[0]);
    // Arrows move through the list; they don't switch accounts: only activating one does.
    f.key("ArrowDown");
    expect(f.doc.activeElement).toBe(items()[1]);
    expect(f.accountPicks).toEqual([]);
    // Escape closes the list, not the picker, back on its button.
    f.key("Escape");
    expect(f.accountItems()).toEqual([]);
    expect(f.open()).toBe(true);
    expect(f.doc.activeElement).toBe(button);
    f.key("ArrowDown");
    f.key("ArrowDown"); f.key("Enter");
    expect(f.accountPicks).toEqual(["cli:p"]);
    expect(f.accountItems()).toEqual([]);
    expect(f.doc.activeElement).toBe(button);
});

test("an account's badge follows its limit while the picker is open: allowed at 100% is its share, rejected is reached", () => {
    const cli = { ref: "cli:fast", id: "fast", name: "Fast", provider: "cli" };
    const accounts = [{ id: "default", name: "Work" }, { id: "p", name: "Personal" }];
    const at = (usedPercent: number, reached: boolean) => ({ [planLimitKey("cli", "p")]: { provider: "cli", accountId: "p", windows: [{ id: "five_hour", label: "5-hour", usedPercent, reached }], at: 0 } });
    const [limits, setLimits] = createSignal<Record<string, any>>(at(100, false));
    const f = picker(true, { groups: [{ provider: "cli", providerName: "CLI", models: [cli] }], providers: [{ id: "cli", name: "CLI", agentCli: { accounts, defaultAccount: "default" } }], limits });
    f.tabs()[2].click();
    f.accountButton().focus(); f.key("Enter");
    expect(f.accountItems().map(text)).toEqual(["Work", "Personal100% used", "Add account"]);
    setLimits(at(97, true));
    expect(f.accountItems().map(text)).toEqual(["Work", "PersonalLimit reached", "Add account"]);
    setLimits(at(100, false));
    expect(f.accountItems().map(text)).toEqual(["Work", "Personal100% used", "Add account"]);
});

test("a model whose model limit is reached (Fable's) is marked as an account at its limit is; the plan's other models aren't", () => {
    const fable = { ref: "cli:fable", id: "fable", name: "Fable", provider: "cli" };
    const opus = { ref: "cli:opus", id: "opus", name: "Opus", provider: "cli" };
    const accounts = [{ id: "default", name: "Default", plan: "ultra" }];
    const week = Date.now() + 86_400_000;
    const f = picker(true, {
        groups: [{ provider: "cli", providerName: "CLI", models: [fable, opus] }],
        providers: [{ id: "cli", name: "CLI", agentCli: { accounts, defaultAccount: "default" } }],
        limits: { [planLimitKey("cli", "default")]: { provider: "cli", accountId: "default", reached: false, at: Date.now(), windows: [{ id: "w", label: "Weekly", usedPercent: 40, resetsAt: week }, { id: "f", label: "Weekly Fable", usedPercent: 100, reached: true, resetsAt: week, scope: "fable" }] } },
    });
    f.tabs()[2].click();
    const rows = all(f.root).filter((n) => n.tag === "button" && (n.props.class ?? "").split(" ").includes("mp-item-main"));
    const marks = rows.map((r) => all(r).filter((n) => (n.props.class ?? "").split(" ").includes("tag")).map(text).join(""));
    expect(rows.map(text).map((t) => t.replace(/Ctrl\d/, ""))).toEqual(["Fablelimit", "Opus"]);
    expect(marks).toEqual(["limit", ""]);
    // The account isn't at a limit: no badge for it.
    expect(text(f.accountButton())).toBe("Default");
});

test("an alias row: the session's by the model its CLI served; another not served yet may be under the limit", () => {
    const dflt = { ref: "cli:default", id: "default", name: "Default (recommended)", provider: "cli" };
    const fable = { ref: "cli:fable", id: "fable", name: "Fable", provider: "cli" };
    const week = Date.now() + 86_400_000;
    const opts = (served?: string) => ({
        groups: [{ provider: "cli", providerName: "CLI", models: [dflt, fable] }],
        providers: [{ id: "cli", name: "CLI", agentCli: { accounts: [{ id: "default", name: "Default" }], defaultAccount: "default" } }],
        limits: { [planLimitKey("cli", "default")]: { provider: "cli", accountId: "default", reached: false, at: Date.now(), windows: [{ id: "f", label: "Weekly Fable", usedPercent: 100, reached: true, resetsAt: week, scope: "fable" }] } },
        session: { current: "cli:default", served },
    });
    const marks = (f: ReturnType<typeof picker>) => all(f.root).filter((n) => n.tag === "button" && (n.props.class ?? "").split(" ").includes("mp-item-main")).map((r) => all(r).find((n) => (n.props.class ?? "").split(" ").includes("tag"))?.props.title ?? "");
    // Served as Opus: Default isn't under it.
    const opus = picker(true, opts("claude-opus-5"));
    opus.tabs()[2].click();
    expect(marks(opus)).toEqual(["", expect.stringMatching(/^Fable limit reached, resets /)]);
    // Not served yet: it may be.
    const unknown = picker(true, opts());
    unknown.tabs()[2].click();
    expect(marks(unknown)).toEqual([expect.stringMatching(/^May be under the Fable limit, reached, resets /), expect.stringMatching(/^Fable limit reached/)]);
});

test("the plan at its limit: rows say so where the account's badge isn't shown (search), not under it", () => {
    const opus = { ref: "cli:opus", id: "opus", name: "Opus", provider: "cli" };
    const week = Date.now() + 86_400_000;
    const f = picker(true, {
        groups: [{ provider: "cli", providerName: "CLI", models: [opus] }],
        providers: [{ id: "cli", name: "CLI", agentCli: { accounts: [{ id: "default", name: "Default" }, { id: "w", name: "Work" }], defaultAccount: "default" } }],
        limits: { [planLimitKey("cli", "default")]: { provider: "cli", accountId: "default", reached: true, at: Date.now(), windows: [{ id: "seven_day", label: "Weekly", usedPercent: 100, reached: true, resetsAt: week }] } },
    });
    const mark = () => all(f.root).filter((n) => n.tag === "button" && (n.props.class ?? "").split(" ").includes("mp-item-main") && text(n).startsWith("Opus")).map((r) => all(r).find((n) => (n.props.class ?? "").split(" ").includes("tag"))?.props.title ?? "");
    f.tabs()[2].click();
    // Its provider's list: the account's badge says it.
    expect(text(f.accountButton())).toBe("Defaultlimit");
    expect(mark()).toEqual([""]);
    // Searched: no badge in view, so the row does.
    f.search().props.onInput({ currentTarget: { value: "opus" } });
    expect(mark()).toEqual([expect.stringMatching(/^Weekly limit reached, resets /)]);
});

test("a named instance shows the session's account on its CLI and keeps its own model", () => {
    const provider = "codex@studio";
    const cli = { ref: provider + ":fast", id: "fast", name: "Fast", provider };
    const accounts = [{ id: "default", name: "Default" }, { id: "p", name: "Personal" }];
    const f = picker(true, {
        session: { current: cli.ref, accounts: { codex: "p" } },
        groups: [{ provider, providerName: "Studio", models: [cli] }],
        providers: [{ id: "codex", name: "Codex", agentCli: { accounts, defaultAccount: "default" } }],
    });
    f.tabs()[2].click();
    expect(f.accountButtons()).toBe(1);
    expect(text(f.accountButton())).toBe("Personal");
    f.accountButton().focus(); f.key("Enter");
    f.accountItems()[0].click();
    expect(f.accountPicks).toEqual(["codex@studio:default"]);
});

test("another machine's session opened here is offered that machine's accounts, not this computer's, limits or Add account", () => {
    const cli = { ref: "cli:fast", id: "fast", name: "Fast", provider: "cli" };
    const accounts = [{ id: "default", name: "Work" }, { id: "p", name: "Personal" }];
    const mine = [{ id: "cli", name: "CLI", agentCli: { accounts, defaultAccount: "default" } }];
    const groups = [{ provider: "cli", providerName: "CLI", models: [cli] }];
    // Only this computer's are known: none are offered.
    const none = picker(true, { groups, providers: mine, away: "box" });
    none.tabs()[2].click();
    expect(none.accountButtons()).toBe(0);
    // Box's own: listed, with nothing of this computer's limits (its "p" isn't box's) and no Add account.
    const boxes = [{ id: "cli", name: "CLI", agentCli: { accounts: [{ id: "default", name: "Box" }, { id: "p", name: "Second on box" }], defaultAccount: "default" } }];
    const f = picker(true, { groups, providers: mine, machineProviders: boxes, away: "box", limits: { [planLimitKey("cli", "p")]: { provider: "cli", accountId: "p", windows: [{ label: "5-hour", usedPercent: 100, reached: true }], at: 0 } } });
    f.tabs()[2].click();
    const button = f.accountButton();
    expect(text(button)).toBe("Box");
    button.focus(); f.key("Enter");
    expect(f.accountItems().map(text)).toEqual(["Box", "Second on box"]);
    // Box's own limits are its accounts': one reached there is marked.
    const full = picker(true, { groups, providers: mine, machineProviders: boxes, away: "box", machineLimits: { [planLimitKey("cli", "p")]: { provider: "cli", accountId: "p", windows: [{ label: "5-hour", usedPercent: 100, reached: true }], at: 0 } } });
    full.tabs()[2].click();
    full.accountButton().focus(); full.key("Enter");
    expect(full.accountItems().map(text)).toEqual(["Box", "Second on boxLimit reached"]);
});
