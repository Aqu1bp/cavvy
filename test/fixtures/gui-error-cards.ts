// Render the real error cards, the toasts over them and provider rows with Solid reactivity; the store and services are adapters.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { createStore } from "../../gui/node_modules/solid-js/store/dist/store.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import * as errorText from "../../gui/src/lib/error-text";
import { coversComposer, windowLayout, type WindowLayout } from "../../gui/src/lib/layout";

const read = (file: string) => readFileSync(new URL(`../../gui/src/components/${file}.tsx`, import.meta.url), "utf8");
const strip = (source: string) => source.replace(/^import [\s\S]*?;\n/gm, "").replace(/^export /gm, "");
const has = (n: Node, cls: string) => !!n.props.class?.split(" ").includes(cls) || !!n.props.classList?.[cls];
const byClass = (root: Node, cls: string) => all(root).filter((n) => has(n, cls));
const buttons = (root: Node) => all(root).filter((n) => n.tag === "button");
const button = (root: Node, label: string) => buttons(root).find((n) => n.props["aria-label"] === label || text(n).trim() === label);
const icon = () => null;
/** solid-js/web's Portal, which the test renderer lacks: the toasts render where they're written. */
const inPlace = (p: { children: unknown }) => p.children;
const settle = () => Bun.sleep(0);

/** A stand-in for state/app's toast store: just what the components read and call. */
function store() {
    const [toasts, setToasts] = createStore<any[]>([]);
    let id = 0;
    const calls = { dismissed: [] as number[], ran: [] as [number, number][], toasts: [] as [string, string][], copied: [] as string[] };
    return {
        toasts, calls,
        add: (message: string, level = "error", extra: Record<string, any> = {}) => { setToasts((t) => [...t, { id: ++id, level, message, count: 1, ...extra }]); return id; },
        bump: (at: number) => setToasts((t) => t.id === at, "count", (c: number) => c + 1),
        deps: {
            toasts,
            dismissToast: (at: number) => { calls.dismissed.push(at); setToasts((t) => t.filter((x) => x.id !== at)); },
            runToastChoice: async (at: number, index: number) => { calls.ran.push([at, index]); },
            pauseToast: () => {},
            toast: (message: string, level = "info") => { calls.toasts.push([message, level]); },
            copyText: async (value: string) => { calls.copied.push(value); return true; },
        },
    };
}

/** A session window with room for everything, its terminal and inspector closed (lib/layout.ts windowLayout). */
const roomy = {
    win: { w: 1360, h: 880 }, rail: true, railOpen: false, railWidth: 260, panel: false, review: false, split: false,
    reviewBase: 720, inspectorWidth: 360, terminalShown: false, terminalPreferred: 260, terminalMax: false, dock: 140,
};

/** ErrorCards.tsx loaded once: its places share which of them shows. */
function cardsModule(s: ReturnType<typeof store>, settings: () => string | undefined = () => undefined, shellLayout: () => WindowLayout = () => windowLayout(roomy), dialogOpen: () => boolean = () => false) {
    const ToastItem = component(strip(read("Toasts")), "ToastItem", { ...s.deps, X: icon });
    const ErrorCards = component(strip(read("ErrorCards")), "ErrorCards", { ...s.deps, ...errorText, settingsTab: settings, shellLayout, coversComposer, dialogOpen, ToastItem, renderer: { ...solid, ...renderer, Portal: inPlace }, CircleAlert: icon, Copy: icon, X: icon });
    return (place: string) => mountWith(ErrorCards, place);
}

function mount(place: string, s: ReturnType<typeof store>) {
    return cardsModule(s)(place);
}

function mountWith(ErrorCards: (p: { place: string }) => any, place: string) {
    const root = node("root");
    const dispose = renderer.render(() => ErrorCards({ place }), root);
    return { root, dispose, cards: () => byClass(root, "error-card"), region: () => byClass(root, "error-cards")[0]! };
}

test("errors show as cards with the whole message, and confirmations as pills over them, in the same place", () => {
    const s = store();
    s.add("Session settled", "success");
    s.add("Codex isn't signed in. Run `codex login` in a terminal (OpenAI's own sign-in), then try again.");
    const cards = mount("composer", s);
    try {
        // The pills: only the confirmation, in a polite region of its own.
        const pills = byClass(cards.root, "toasts")[0]!;
        expect(pills.props).toMatchObject({ role: "status", "aria-live": "polite" });
        expect(text(pills)).toContain("Session settled");
        expect(text(pills)).not.toContain("signed in");
        // The card: an assertive alert region, the title and its fix, the command as code.
        expect(cards.region().props).toMatchObject({ role: "alert", "aria-live": "assertive" });
        expect(cards.cards()).toHaveLength(1);
        expect(text(byClass(cards.root, "error-card-title")[0]!)).toBe("Codex isn't signed in");
        expect(text(byClass(cards.root, "error-card-detail")[0]!)).toBe("Run codex login in a terminal (OpenAI's own sign-in), then try again.");
        expect(all(cards.root).filter((n) => n.tag === "code").map(text)).toEqual(["codex login"]);
        expect(text(cards.region())).not.toContain("Session settled");
    } finally {
        cards.dispose();
    }
});

test("two cards at most, newest first, then how many more", () => {
    const s = store();
    const ids = ["First failure", "Second failure", "Third failure", "Fourth failure"].map((m) => s.add(m));
    const cards = mount("composer", s);
    try {
        expect(cards.cards().map(text).map((t) => t.split("Copy error")[0])).toEqual(["Fourth failure", "Third failure"]);
        expect(text(byClass(cards.root, "error-more")[0]!)).toBe("2 more");
        s.deps.dismissToast(ids[3]!);
        expect(cards.cards().map((c) => text(byClass(c, "error-card-title")[0]!))).toEqual(["Third failure", "Second failure"]);
        expect(text(byClass(cards.root, "error-more")[0]!)).toBe("1 more");
        s.deps.dismissToast(ids[2]!);
        expect(byClass(cards.root, "error-more")).toHaveLength(0);
        s.deps.dismissToast(ids[1]!);
        s.deps.dismissToast(ids[0]!);
        expect(cards.cards()).toHaveLength(0);
        expect(cards.region().props.classList).toEqual({ empty: true });
    } finally {
        cards.dispose();
    }
});

test("a repeat bumps the count and nudges the card again each time, instead of stacking", () => {
    const s = store();
    const id = s.add("Couldn't reach Anthropic");
    const cards = mount("composer", s);
    try {
        const card = cards.cards()[0]!;
        expect(card.props["data-nudge"]).toBeUndefined();
        expect(byClass(cards.root, "error-count")).toHaveLength(0);
        s.bump(id);
        expect(cards.cards()).toHaveLength(1);
        expect(cards.cards()[0]).toBe(card);
        expect(text(byClass(cards.root, "error-count")[0]!)).toBe("2×");
        const first = card.props["data-nudge"];
        expect(first).toBeDefined();
        s.bump(id);
        expect(text(byClass(cards.root, "error-count")[0]!)).toBe("3×");
        expect(card.props["data-nudge"]).not.toBe(first);
    } finally {
        cards.dispose();
    }
});

test("the toast's actions are the card's buttons, the first primary, then Copy error and dismiss", async () => {
    const s = store();
    const id = s.add("Session deleted: Not connected", "error", { action: { label: "Undo", run() {} }, additionalActions: [{ label: "Details", run() {} }] });
    const cards = mount("composer", s);
    try {
        const labels = buttons(cards.root).map((b) => b.props["aria-label"] ?? text(b).trim());
        expect(labels).toEqual(["Undo", "Details", "Copy error", "Dismiss"]);
        expect(has(button(cards.root, "Undo")!, "btn-primary")).toBe(true);
        expect(has(button(cards.root, "Details")!, "btn-ghost")).toBe(true);
        button(cards.root, "Details")!.props.onClick();
        expect(s.calls.ran).toEqual([[id, 1]]);
        await button(cards.root, "Copy error")!.props.onClick();
        expect(s.calls.copied).toEqual(["Session deleted: Not connected"]);
        expect(s.calls.toasts).toEqual([["Copied error", "success"]]);
        button(cards.root, "Dismiss")!.props.onClick();
        expect(s.calls.dismissed).toEqual([id]);
        expect(cards.cards()).toHaveLength(0);
    } finally {
        cards.dispose();
    }
});

test("one place shows the errors: Settings while it's open, else the composer, else the window", () => {
    const s = store();
    s.add("Archive failed");
    const [settings, setSettings] = solid.createSignal<string | undefined>();
    const place = cardsModule(s, settings);
    const windowCards = place("window");
    try {
        expect(windowCards.cards()).toHaveLength(1);
        const composer = place("composer");
        expect(windowCards.cards()).toHaveLength(0);
        expect(composer.cards()).toHaveLength(1);
        // Settings covers the composer (still mounted under it); with no Settings host, the window's.
        setSettings("providers");
        expect(composer.cards()).toHaveLength(0);
        expect(windowCards.cards()).toHaveLength(1);
        const page = place("settings");
        expect(page.cards()).toHaveLength(1);
        expect(windowCards.cards()).toHaveLength(0);
        setSettings(undefined);
        expect(composer.cards()).toHaveLength(1);
        expect(page.cards()).toHaveLength(0);
        page.dispose();
        composer.dispose();
        expect(windowCards.cards()).toHaveLength(1);
    } finally {
        windowCards.dispose();
    }
});

test("the composer covered (a maximized terminal, a short diff reader): the window's shows the errors until it's uncovered", () => {
    const s = store();
    s.add("Not connected");
    const [opts, setOpts] = solid.createSignal(roomy);
    const place = cardsModule(s, () => undefined, () => windowLayout(opts()));
    const windowCards = place("window");
    const composer = place("composer");
    const showsAt = () => [composer.cards().length, windowCards.cards().length];
    try {
        expect(showsAt()).toEqual([1, 0]);
        setOpts({ ...roomy, terminalShown: true, terminalMax: true });
        expect(showsAt()).toEqual([0, 1]);
        setOpts({ ...roomy, terminalShown: true });
        expect(showsAt()).toEqual([1, 0]);
        // 720×480 with the terminal: the diff reader is short, so it comes down over the composer's dock.
        const small = { ...roomy, win: { w: 720, h: 480 }, terminalShown: true };
        setOpts({ ...small, review: true });
        expect(showsAt()).toEqual([0, 1]);
        setOpts(small);
        expect(showsAt()).toEqual([1, 0]);
    } finally {
        composer.dispose();
        windowCards.dispose();
    }
});

test("a dialog open: the window's shows the errors (over it), in a session and in Settings, until it closes", () => {
    const s = store();
    s.add("Port in use");
    const [dialog, setDialog] = solid.createSignal(false);
    const [settings, setSettings] = solid.createSignal<string>();
    const place = cardsModule(s, settings, undefined, dialog);
    const at = [place("composer"), place("settings"), place("window")];
    const showsAt = () => at.map((p) => p.cards().length);
    try {
        expect(showsAt()).toEqual([1, 0, 0]);
        setDialog(true);
        expect(showsAt()).toEqual([0, 0, 1]);
        setSettings("general");
        expect(showsAt()).toEqual([0, 0, 1]);
        setDialog(false);
        expect(showsAt()).toEqual([0, 1, 0]);
    } finally {
        for (const p of at) p.dispose();
    }
});

test("floating inspectors keep error actions stable as cards change the measured dock height", () => {
    for (const review of [false, true]) {
        const s = store();
        const id = s.add("Retry failed", "error", { action: { label: "Retry", run() {} } });
        const [opts, setOpts] = solid.createSignal({ ...roomy, win: { w: 720, h: 600 }, panel: !review, review, dock: 300 });
        const place = cardsModule(s, () => undefined, () => windowLayout(opts()));
        const windowCards = place("window");
        const composer = place("composer");
        try {
            expect(windowLayout(opts()).inspector.short).toBe(true);
            const card = windowCards.cards()[0];
            expect(card).toBeDefined();
            // ResizeObserver sees the composer shrink after its cards leave.
            setOpts((o) => ({ ...o, dock: 140 }));
            expect(windowLayout(opts()).inspector.short).toBe(false);
            expect(composer.cards()).toHaveLength(0);
            expect(windowCards.cards()[0]).toBe(card);
            button(windowCards.root, "Retry")!.props.onClick();
            expect(s.calls.ran).toEqual([[id, 0]]);
            setOpts((o) => ({ ...o, panel: false, review: false }));
            expect(composer.cards()).toHaveLength(1);
            expect(windowCards.cards()).toHaveLength(0);
        } finally { composer.dispose(); windowCards.dispose(); }
    }
});

// ---- A provider's row: its own failure shows on it, not as a card ----

function providerRow(info: Record<string, any>, handler: (method: string, params: any) => Promise<any>) {
    const keys = readFileSync(new URL("../../gui/src/state/provider-keys.ts", import.meta.url), "utf8");
    const source = strip(keys) + "\n" + strip(read("Settings"));
    const calls: string[] = [];
    const reported: unknown[] = [];
    const toasts: [string, string][] = [];
    const copied: string[] = [];
    // Every imported name gets a stand-in; the ones the row uses are real or recorded.
    const imported = [...read("Settings").matchAll(/^import (?:type )?\{([^}]*)\}/gm)].flatMap((m) => m[1]!.split(",").map((n) => n.trim().replace(/^type /, "").split(" as ").pop()!).filter(Boolean));
    const stubs = Object.fromEntries(imported.filter((n) => !(n in solid) && !["providerBusy", "providerKey", "removeProvider"].includes(n)).map((n) => [n, icon]));
    const s = store();
    const MessageText = component(strip(read("ErrorCards")), "MessageText", { ...s.deps, ...errorText, settingsTab: () => undefined, CircleAlert: icon, Copy: icon, X: icon });
    const link = { call: (method: string, params: any) => { calls.push(method); return handler(method, params); } };
    const ProviderRow = component(source, "ProviderRow", {
        ...stubs, ...errorText, MessageText,
        app: { providers: [], models: [] }, prefs: {}, settingsTab: () => undefined, mod: "⌘",
        rpc: link,
        // The window's own machine (state/providers-at.ts): the row calls it there.
        useProvidersAt: () => ({ link, list: () => [], refresh: async () => {}, changed: async () => {} }),
        reportError: (e: unknown) => reported.push(e),
        toast: (m: string, level = "info") => toasts.push([m, level]),
        copyText: async (v: string) => { copied.push(v); return true; },
        refreshProviders: async () => {}, refreshModels: async () => {}, refreshSettings: async () => {},
        // As state/actions.ts has it: the RPC's failure goes to the caller's `failed`, a success to a toast.
        connectCli: async (pr: any, failed: (e: unknown) => void = (e) => reported.push(e)) => {
            let r: any;
            try {
                calls.push("providers.connectCli");
                r = await handler("providers.connectCli", { provider: pr.id });
            } catch (e) {
                failed(e);
                return false;
            }
            toasts.push([`Using your ${pr.agentCli?.plan ?? pr.name}`, "success"]);
            if (r.warning) toasts.push([r.warning, "warn"]);
            return true;
        },
        Accounts: (p: any) => { const n = node("accounts"); n.props.onConnect = p.onConnect; return n; },
        ConfirmDialog: () => null, Spinner: () => node("spinner"),
    });
    const root = node("root");
    const [pr, setPr] = solid.createSignal<any>({ id: "codex", name: "Codex", configured: false, agentCli: { plan: "ChatGPT plan", accounts: [] }, ...info });
    const dispose = renderer.render(() => ProviderRow({ get pr() { return pr(); } }), root);
    return { root, dispose, calls, reported, toasts, copied, setPr, row: () => byClass(root, "prov")[0]! };
}

class RpcError extends Error {
    constructor(message: string, readonly code?: string) { super(message); }
}

test("a CLI row that can't connect says why on the row, copies the command, and checks again", async () => {
    let signedIn = false;
    const r = providerRow({}, async (method) => {
        if (method !== "providers.connectCli") throw new Error(`Unexpected ${method}`);
        if (!signedIn) throw new RpcError("Codex isn't signed in. Run `codex login` in a terminal (OpenAI's own sign-in), then try again.", "not_signed_in");
        return { description: "Signed in with ChatGPT" };
    });
    try {
        expect(has(r.row(), "err")).toBe(false);
        await all(r.root).find((n) => n.tag === "accounts")!.props.onConnect();
        await settle();
        // On the row, not as a card.
        expect(r.reported).toEqual([]);
        expect(has(r.row(), "err")).toBe(true);
        expect(r.row().props["data-flash"]).toBe("a");
        expect(text(byClass(r.root, "tag")[0]!)).toBe("Not signed in");
        const message = all(r.root).find((n) => has(n, "prov-err-msg"))!;
        expect(message.props.role).toBe("alert");
        expect(all(message).filter((n) => n.tag === "code").map(text)).toEqual(["codex login"]);
        await button(r.root, "Copy command")!.props.onClick();
        expect(r.copied).toEqual(["codex login"]);
        expect(r.toasts).toEqual([["Copied codex login", "success"]]);
        // Checking again, still not signed in: the row flashes again.
        button(r.root, "Check again")!.props.onClick();
        const check = buttons(r.root).find((b) => text(b).startsWith("Check"))!;
        expect(text(check)).toBe("Checking…");
        expect(check.props.disabled).toBe(true);
        await settle();
        expect(r.row().props["data-flash"]).toBe("b");
        expect(r.calls).toEqual(["providers.connectCli", "providers.connectCli"]);
        // Signed in now: the row's back to normal.
        signedIn = true;
        button(r.root, "Check again")!.props.onClick();
        await settle();
        await settle();
        expect(has(r.row(), "err")).toBe(false);
        expect(byClass(r.root, "prov-err-line")).toHaveLength(0);
        expect(r.toasts.at(-1)).toEqual(["Using your ChatGPT plan", "success"]);
        expect(r.reported).toEqual([]);
    } finally {
        r.dispose();
    }
});

test("a key that isn't saved says so on its row; the row clears once the provider is set up", async () => {
    const r = providerRow({ id: "openai", name: "OpenAI", requiresKey: true, agentCli: undefined }, async () => {
        throw new RpcError("OpenAI rejected the key (401 invalid). Nothing was saved.");
    });
    try {
        button(r.root, "Add key")!.props.onClick();
        all(r.root).find((n) => n.tag === "input")!.props.onInput({ currentTarget: { value: "sk-bad" } });
        await button(r.root, "Save")!.props.onClick();
        await settle();
        expect(r.reported).toEqual([]);
        expect(has(r.row(), "err")).toBe(true);
        expect(text(all(r.root).find((n) => has(n, "prow-name"))!)).toContain("Key not saved");
        expect(text(all(r.root).find((n) => has(n, "prow-problem"))!)).toBe("OpenAI rejected the key (401 invalid). Nothing was saved.");
        // No command in it: nothing to copy.
        expect(button(r.root, "Copy command")).toBeUndefined();
        r.setPr({ id: "openai", name: "OpenAI", requiresKey: true, configured: true, masked: "sk-…a91f" });
        expect(has(r.row(), "err")).toBe(false);
    } finally {
        r.dispose();
    }
});

test("a provider key save ignores repeats and cannot close or clear a later edit", async () => {
    const gate = Promise.withResolvers<void>();
    const sent: any[] = [];
    const r = providerRow({ id: "sample", name: "Sample", requiresKey: true, agentCli: undefined }, async (_method, params) => {
        sent.push(params);
        await gate.promise;
        return { masked: "demo…1234", warning: "Try a model" };
    });
    try {
        button(r.root, "Add key")!.props.onClick();
        const field = () => all(r.root).find((n) => n.tag === "input")!;
        const save = button(r.root, "Save")!;
        field().props.onInput({ currentTarget: { value: "sample-one" } });
        save.props.onClick();
        all(r.root).find((n) => n.tag === "form")!.props.onSubmit({ preventDefault() {} });
        expect(sent).toEqual([{ provider: "sample", key: "sample-one" }]);
        expect(field().props.readOnly).toBe(true);
        expect(button(r.root, "Cancel")!.props.disabled).toBe(true);
        // The last input event might have already been sent.
        field().props.onInput({ currentTarget: { value: "sample-two" } });
        gate.resolve();
        await settle();
        expect(field().props.value).toBe("sample-two");
        expect(r.toasts).toEqual([["Saved the Sample key demo…1234", "success"], ["Try a model", "warn"]]);
        button(r.root, "Save")!.props.onClick();
        await settle();
        expect(sent[1]).toEqual({ provider: "sample", key: "sample-two" });
        expect(button(r.root, "Add key")).toBeDefined();
    } finally { gate.resolve(); r.dispose(); }
});

test("a refused key is reported if the user left the row during the save", async () => {
    const gate = Promise.withResolvers<void>();
    const r = providerRow({ id: "sample", name: "Sample", requiresKey: true, agentCli: undefined }, () => gate.promise);
    button(r.root, "Add key")!.props.onClick();
    all(r.root).find((n) => n.tag === "input")!.props.onInput({ currentTarget: { value: "sample" } });
    button(r.root, "Save")!.props.onClick();
    r.dispose();
    const refusal = new Error("Rejected by the provider");
    gate.reject(refusal);
    await settle();
    expect(r.reported).toEqual([refusal]);
});
