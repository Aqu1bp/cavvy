import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import { planLimitKey, type AccountInfo } from "../../src/server/protocol";
import { limitAlternatives, limitFor, limitName, meterOf, nearLimit, planTitle, resolvedOn, windowLine } from "../../src/words/limits";
import { contextView } from "../../gui/src/lib/context";
import { cliOf, sessionAccount } from "../../gui/src/lib/account-pick";
import { cost, tokens } from "../../src/words/format";

const source = (path: string) => readFileSync(new URL(`../../gui/src/${path}`, import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "");
const accounts: AccountInfo[] = ["default", "work"].map((id) => ({ id, name: id === "default" ? "Default" : "Work", folder: `/fake/${id}`, managed: id !== "default", signedIn: true }));
const timestamp = Date.now();
function mount(options: { plan?: number; reached?: boolean; unknown?: boolean; home?: boolean; current?: string; singleAccount?: boolean; autoCompact?: boolean; credits?: boolean; away?: string; machineProviders?: any[]; machineLimits?: Record<string, any> } = {}) {
    const root = node("root");
    const calls: any[] = [];
    const errors: unknown[] = [];
    const notices: string[] = [];
    const pending = Promise.withResolvers<AccountInfo[]>();
    const [open, setOpen] = solid.createSignal(false);
    const [activeId, setActiveId] = solid.createSignal("session");
    const [catalog, setCatalog] = solid.createSignal(options.singleAccount ? accounts.filter(a => a.id === options.current) : accounts);
    const [state, setState] = solid.createSignal<any>({ model: { provider: "cli", providerName: "CLI", contextWindow: options.unknown ? undefined : 200_000 }, contextTokens: 50_000, tokensIn: 1000, tokensOut: 200, cost: 1.25, busy: false, accounts: { cli: options.current ?? "default" } });
    const [limits, setLimits] = solid.createSignal<any>(options.plan === undefined && !options.reached ? {} : {
        [planLimitKey("cli", options.current ?? "default")]: { provider: "cli", accountId: options.current ?? "default", at: timestamp, reached: options.reached, credits: options.credits, windows: options.plan === undefined ? [] : [{ label: "5-hour", usedPercent: options.plan, resetsAt: timestamp + 3600000 }, { label: "Weekly", usedPercent: 15, resetsAt: timestamp + 86400000 }] },
    });
    const listeners = new Map<string, Function>();
    const doc: any = { activeElement: undefined, addEventListener: (key: string, fn: Function) => listeners.set(key, fn), removeEventListener: (key: string) => listeners.delete(key) };
    const domRenderer = { ...solid, ...renderer, Portal: (p: any) => p.children, createElement: (tag: string) => {
        const n: any = node(tag);
        n.contains = (other: Node) => all(n).includes(other);
        n.focus = () => { doc.activeElement = n; n.props.onFocus?.(); };
        return n;
    } };
    const Popover = component(source("components/ui/Popover.tsx"), "Popover", { settingsTab: () => undefined, usePane: () => ({ parked: () => false }), sp: (n: number) => n, document: doc, window: { addEventListener() {}, removeEventListener() {} }, requestAnimationFrame() {}, renderer: domRenderer });
    const Ring = component(source("components/ui/bits.tsx"), "Ring", {});
    let settingsTab: string | undefined;
    const Meter = component(source("components/ComposerMeter.tsx"), "ComposerMeter", {
        app: { settings: { autoCompact: options.autoCompact ?? false }, providers: [{ id: "cli", name: "CLI", agentCli: { plan: "Pro", defaultAccount: "work", get accounts() { return catalog(); } } }], get limits() { return limits(); }, get activeId() { return activeId(); } },
        handleFor: () => ({ view: { get state() { return state(); } } }), contextCardOpen: open, setContextCardOpen: setOpen, keysHere: (pane: { focused: () => boolean }) => pane.focused(), usePane: () => ({ focused: () => true, parked: () => false, split: () => false, rightmost: () => true, share: () => 1, wasFocused: () => true }),
        rpc: { call: (...args: any[]) => { calls.push(args); return args[0] === "accounts.list" ? pending.promise : Promise.resolve(); } },
        now: () => timestamp, cliOf, sessionAccount, planLimitKey, limitAlternatives, limitFor, limitName, meterOf, nearLimit, planTitle, resolvedOn, servedFor: () => ({}), windowLine, contextView, cost, tokens,
        // Another machine's session has that machine's providers and limits, asked over the connection to it.
        providersFor: () => (options.away === undefined ? [{ id: "cli", name: "CLI", agentCli: { plan: "Pro", defaultAccount: "work", get accounts() { return catalog(); } } }] : options.machineProviders ?? []),
        limitsFor: () => (options.away === undefined ? limits() : options.machineLimits ?? {}),
        rpcFor: () => ({ call: (...args: any[]) => { calls.push(options.away === undefined ? args : ["there", ...args]); return args[0] === "accounts.list" ? pending.promise : Promise.resolve(); } }),
        awayMachine: () => options.away, reportError: (error: unknown) => errors.push(error), toast: (message: string) => notices.push(message), setSettingsTab: (tab: string) => { settingsTab = tab; },
        document: doc, Popover, Ring, Gauge: () => null, Shrink: () => null, renderer: domRenderer, sp: (n: number) => n,
    });
    const dispose = renderer.render(() => Meter({ sessionId: options.home ? undefined : "session", provider: "cli" }), root);
    const wire = () => all(root).forEach((n: any) => {
        n.contains = (other: Node) => all(n).includes(other);
        n.focus = () => { doc.activeElement = n; n.props.onFocus?.(); };
    });
    wire();
    const trigger = () => all(root).find(n => n.props["aria-haspopup"] === "dialog")!;
    // A row of the card by its word (Usage has the session's figures after it).
    const button = (label: string) => all(root).find(n => n.tag === "button" && text(n).startsWith(label))!;
    const show = () => { setOpen(true); wire(); };
    const escape = () => listeners.get("keydown")!({ key: "Escape", stopPropagation() {} });
    /** How the words under the composer are toned: normal, warning or danger. */
    const tone = () => /\btone-(\w+)/.exec(trigger().props.class)?.[1];
    /** How far the card's bar is filled. */
    const filled = () => all(root).find(n => n.tag === "i" && n.parent?.props.class?.startsWith("bar "))?.props.style.width;
    return { setActiveId, root, calls, errors, notices, pending, setCatalog, setState, state, setLimits, trigger, button, show, open, setOpen, escape, tone, filled, wire, doc, dispose, settingsTab: () => settingsTab };
}

test("API context-only control, compaction, spend, busy state, and usage navigation", () => {
    const m = mount();
    try {
        expect(all(m.root).filter(n => n.tag === "button")).toHaveLength(1);
        expect(m.trigger().props["aria-label"]).toBe("Context: 25% used");
        // In words, under the composer.
        expect(text(m.trigger())).toBe("25% context");
        m.show();
        // The card grows out of the words: what to do on top, then what the context holds beside the words themselves.
        expect(text(m.root)).toContain("Context50k / 200kCompact now");
        expect(text(m.root)).not.toContain("Limit reached");
        // The card is the context alone: what the session has used is Settings → Usage's.
        expect(text(m.root)).not.toContain(" in, ");
        expect(all(m.root).filter(n => n.tag === "button" && text(n).startsWith("Usage"))).toHaveLength(0);
        // Unavailable, not disabled, while a reply runs: its tooltip still says why, and a click does nothing.
        m.setState({ ...m.state(), busy: true });
        expect(m.button("Compact now").props["aria-disabled"]).toBe(true);
        expect(m.button("Compact now").props.title).toBe("Available when the reply finishes");
        m.button("Compact now").props.onClick();
        expect(m.calls).toEqual([]);
        // Busy only with an idle compaction: the user's own takes over from it.
        m.setState({ ...m.state(), busy: true, activity: { label: "Compacting while idle", since: 0, idle: true } });
        expect(m.button("Compact now").props["aria-disabled"]).toBeUndefined();
        m.setState({ ...m.state(), busy: false, activity: undefined });
        m.button("Compact now").props.onClick();
        expect(m.calls).toEqual([["session.compact", { id: "session" }]]);
        expect(m.open()).toBe(false);
    } finally { m.dispose(); }
});

test("plan usage short of a limit leaves the words to the context (the rail's footer shows it)", () => {
    for (const plan of [85, 95]) {
        const m = mount({ plan });
        try {
            expect(m.tone()).toBe("normal");
            expect(m.trigger().props["aria-label"]).toBe("Context: 25% used");
            m.show();
            expect(text(m.root)).not.toContain("5-hour");
        } finally { m.dispose(); }
    }
});

test("Using credits appears beside context only for the affected account, until reset", () => {
    const m = mount({ plan: 100, credits: true });
    try {
        const status = () => all(m.root).find(n => n.props.role === "status");
        expect(text(status()!)).toBe("Using credits");
        expect(status()!.props["data-tone"]).toBe("amber");
        expect(text(m.trigger())).toBe("25% context");
        m.setState({ ...m.state(), accounts: { cli: "work" } });
        expect(status()).toBeUndefined();
        m.setState({ ...m.state(), accounts: { cli: "default" } });
        expect(text(status()!)).toBe("Using credits");
        m.setLimits({ [planLimitKey("cli")]: { provider: "cli", at: timestamp, credits: true, windows: [{ label: "5-hour", usedPercent: 100, resetsAt: timestamp - 1 }] } });
        expect(status()).toBeUndefined();
        expect(text(m.trigger())).toBe("25% context");
    } finally { m.dispose(); }
});

test("the words are the context; their tone follows the context alone", () => {
    const m = mount({ plan: 80 });
    try {
        expect(all(m.root).filter(n => n.tag === "button")).toHaveLength(1);
        expect(m.tone()).toBe("normal");
        m.show();
        expect(all(m.root).filter(n => n.props?.class === "ctx-name").map(text)).toEqual(["Context"]);
        m.setState({ ...m.state(), contextTokens: 150000 });
        expect(m.tone()).toBe("warning");
        m.setState({ ...m.state(), contextTokens: 180000 });
        expect(m.tone()).toBe("danger");
        expect(text(m.trigger())).toBe("90% context");
        expect(m.filled()).toBe("90%");
    } finally { m.dispose(); }
});

for (const reached of [false, true]) test(`unknown size stays empty and neutral${reached ? ", a reached limit too" : ""}; shared /context signal opens the same card`, () => {
    const m = mount({ unknown: true, reached, plan: reached ? 100 : undefined });
    try {
        // The words are the context's alone: a reached limit is the conversation's card, the rail's foot and Usage's.
        expect(m.tone()).toBe("normal");
        // No share to say yet: the word alone.
        expect(text(m.trigger())).toBe("Context");
        expect(m.trigger().props["aria-label"]).toBe("Context: size unknown");
        m.show();
        expect(text(m.root)).toContain("After the first reply");
        expect(all(m.root).filter(n => n.props.role === "dialog")).toHaveLength(1);
        expect(m.trigger().props["aria-controls"]).toBe(all(m.root).find(n => n.props.role === "dialog")!.props.id);
    } finally { m.dispose(); }
});

for (const away of [undefined, "box"]) test(`a reached limit isn't the card's${away ? " (another machine's session)" : ""}: no limit, plan, resets or accounts in it`, async () => {
    const m = mount({ reached: true, credits: false, plan: 100, away, machineLimits: { [planLimitKey("cli", "default")]: { at: timestamp, reached: true, windows: [{ label: "5-hour", usedPercent: 100 }] } } });
    try {
        m.show();
        m.setCatalog(accounts);
        m.pending.resolve(accounts);
        await Bun.sleep(0);
        expect(all(m.root).find(n => n.props.role === "dialog")!.props["aria-label"]).toBe("Context");
        expect(text(m.root)).toContain("Context");
        for (const gone of ["Limit reached", "limit reached", "Resets", "CLI · ", "Checking accounts", "Use "]) expect(text(m.root)).not.toContain(gone);
        // Nothing asked of the accounts: switching is the limit card's and the model picker's.
        expect(m.calls).toEqual([]);
        expect(all(m.root).filter(n => n.tag === "button").map(text)).toEqual([text(m.trigger()), "Compact now"]);
    } finally { m.dispose(); }
});

test("with no session yet, Compact now waits for one", () => {
    const m = mount({ home: true, plan: 50, current: "work" });
    try {
        m.show();
        expect(m.button("Compact now").props["aria-disabled"]).toBe(true);
    } finally { m.dispose(); }
});

test("a click or ArrowDown opens it, not hover or focus; another click, Escape or focus elsewhere closes it", () => {
    const m = mount();
    try {
        // Hovering or tabbing onto the words opens nothing.
        expect(m.trigger().props.onMouseEnter).toBeUndefined();
        expect(m.trigger().props.onFocus).toBeUndefined();
        m.trigger().props.onKeyDown({ key: "ArrowDown", preventDefault() {} }); m.wire();
        expect(m.open()).toBe(true);
        expect(m.doc.activeElement.props.role).toBe("dialog");
        m.escape();
        expect(m.open()).toBe(false);
        expect(m.doc.activeElement).toBe(m.trigger());
        m.trigger().props.onClick(); m.wire();
        expect(m.open()).toBe(true);
        m.trigger().props.onClick();
        expect(m.open()).toBe(false);
        m.trigger().props.onClick(); m.wire();
        const panel = () => all(m.root).find(n => n.props.role === "dialog")!;
        // Focus moving inside the card, or back to the words, keeps it; anywhere else closes it.
        panel().props.onFocusOut({ relatedTarget: m.button("Compact now") });
        panel().props.onFocusOut({ relatedTarget: m.trigger() });
        expect(m.open()).toBe(true);
        panel().props.onFocusOut({ relatedTarget: {} });
        expect(m.open()).toBe(false);
    } finally { m.dispose(); }
});


test("another session picked (by a key, which clicks nothing outside it) closes the card", () => {
    const m = mount();
    try {
        m.show();
        expect(m.open()).toBe(true);
        m.setActiveId("another");
        expect(m.open()).toBe(false);
    } finally { m.dispose(); }
});

test("context is measured to where it compacts, and the numbers say where that comes from", () => {
    const m = mount({ autoCompact: true });
    try {
        m.show();
        const numbers = () => all(m.root).find(n => n.tag === "span" && n.props.title !== undefined && text(n).includes(" / "))!;
        expect(numbers().props.title).toBe("CLI decides when to compact. The model holds 200k.");
        m.setState({ ...m.state(), compactAt: 100_000 });
        expect(text(m.root)).toContain("Context50k / 100k");
        expect(m.trigger().props["aria-label"]).toBe("Context: 50% used");
        expect(numbers().props.title).toBe("CLI compacts at 100k. The model holds 200k.");
        // A setting past the model's window: the window wins.
        m.setState({ ...m.state(), compactAt: 500_000 });
        expect(text(m.root)).toContain("50k / 200k");
    } finally { m.dispose(); }
});
