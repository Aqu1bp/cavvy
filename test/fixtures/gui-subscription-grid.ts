// Render the real subscription grid (Settings → Providers with servers) with Solid reactivity; only services and DOM are adapters.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import * as store from "../../gui/node_modules/solid-js/store/dist/store.js";
import { readPlanLimits } from "../../gui/src/lib/limits";
import { providerCredits } from "../../src/server/plan-credits";
import { planLimitKey } from "../../src/server/protocol";
import { all, component, node, renderer, text } from "../helpers/gui-render";

const state = (file: string) => readFileSync(new URL(`../../gui/src/state/${file}.ts`, import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
const source = state("provider-keys") + "\n" + state("connect") + "\n" + readFileSync(new URL("../../gui/src/components/SubscriptionGrid.tsx", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "")
    .replace("export default function", "function");

const defaultAccount = { id: "default", name: "Default", folder: "/fake/default", managed: false };
const signedIn = { ...defaultAccount, signedIn: true };

/** A provider as one machine lists it. */
function provider(id: string, name: string, over: Record<string, any> = {}, cli: Record<string, any> = {}) {
    return { id, name, kind: "agent", configured: false, requiresKey: false, agentCli: { plan: `${name} plan`, accounts: [defaultAccount], defaultAccount: "default", installed: false, install: `Install ${name} (https://example.test/${id})`, ...cli }, ...over };
}

/** The user's computer has both on and installed; the server `box` has what `there` says. */
async function fixture(there: ReturnType<typeof provider>[], connect?: () => Promise<unknown>) {
    const home = [
        provider("claude-code", "Claude Code", { configured: true }, { installed: true, accounts: [signedIn] }),
        // This computer's build has Antigravity's installer; the server may be an older one that doesn't flag it.
        provider("antigravity", "Antigravity", { configured: true, keyUrl: "https://example.test/antigravity" }, { installed: true, installable: true, accounts: [signedIn] }),
    ];
    const balance = (amount: string) => ({ provider: "codex", accountId: "default", at: 1000, windows: [], creditBalance: { amount, at: 1000 } });
    if (there.some((pr) => pr.id === "codex")) home.push(provider("codex", "Codex", { configured: true }, { installed: true, accounts: [signedIn] }));
    const opened: string[] = [];
    const installs: any[] = [];
    const warnings: string[] = [], errors: unknown[] = [], logins: unknown[] = [];
    let calls = 0;
    const rpc = { call: async () => undefined };
    const root = node("root");
    const Grid = component(source, "SubscriptionGrid", {
        createStore: store.createStore, reconcile: store.reconcile,
        app: { providers: home, limits: { [planLimitKey("codex")]: balance("12") } }, now: () => 1000, providerCredits, planLimitKey, readPlanLimits,
        linkFor: async () => ({ call: async (method: string) => {
            if (method === "providers.connectCli") {
                calls++;
                return connect?.();
            }
            return method === "providers.list" ? there : method === "limits.get" ? [balance("45")] : [];
        } }),
        refreshProviders: async () => {}, reportError: (e: unknown) => errors.push(e),
        rpc, windowProviders: { link: rpc, changed: async () => {} },
        toast: (message: string) => warnings.push(message),
        addAccountFor: () => undefined,
        terminalActions: { installCli: (...args: any[]) => installs.push(args), loginAccount: (...args: any[]) => logins.push(args), loginOnHome() {} },
        machine: undefined,
        window: { addEventListener() {}, removeEventListener() {} },
        ProviderIcon: () => null, Menu: () => null, Dialog: () => null, Spinner: () => node("spinner"),
        Ellipsis: () => null, ExternalLink: () => node("external-link"),
        openExternal: (url: string) => opened.push(url),
    });
    const dispose = renderer.render(() => Grid({ here: "My Mac", servers: ["box"], touched: () => 0, manage: () => null }), root);
    // The server's list is read over its connection after the grid is on screen.
    await Bun.sleep(20);
    const button = (label: string) => all(root).find((n) => n.tag === "button" && n.props["aria-label"] === label);
    return { root, button, opened, installs, warnings, errors, logins, calls: () => calls, dispose };
}

test("a server missing a CLI with no installer to run gets a link to its install page, not bare text", async () => {
    const f = await fixture([provider("claude-code", "Claude Code", { configured: true }, { installed: true, accounts: [signedIn] }), provider("antigravity", "Antigravity", { keyUrl: "https://example.test/antigravity" })]);
    try {
        const link = f.button("Install Antigravity on box: opens its install page")!;
        expect(link).toBeDefined();
        expect(text(link).trim()).toBe("Install");
        expect(link.props["data-tip"]).toBe("Install Antigravity (https://example.test/antigravity)");
        link.props.onClick();
        expect(f.opened).toEqual(["https://example.test/antigravity"]);
        // It opens a page: nothing is run in a terminal.
        expect(f.installs).toEqual([]);
        expect(text(f.root)).not.toContain("Not installed");
    } finally { f.dispose(); }
});

test("a server missing a CLI that can be installed from Settings still installs it in a terminal there", async () => {
    const f = await fixture([provider("claude-code", "Claude Code", { keyUrl: "https://example.test/claude-code" }, { installable: true }), provider("antigravity", "Antigravity", { keyUrl: "https://example.test/antigravity" })]);
    try {
        f.button("Install Claude Code on box")!.props.onClick();
        expect(f.installs).toEqual([["claude-code", "Install · Claude Code · box", "box"]]);
        expect(f.opened).toEqual([]);
    } finally { f.dispose(); }
});

test("with no install page either, it says Not installed and offers nothing to press", async () => {
    const f = await fixture([provider("claude-code", "Claude Code", { configured: true }, { installed: true, accounts: [signedIn] }), provider("antigravity", "Antigravity")]);
    try {
        expect(text(f.root)).toContain("Not installed");
        expect(f.button("Install Antigravity on box: opens its install page")).toBeUndefined();
        expect(f.button("Install Antigravity on box")).toBeUndefined();
    } finally { f.dispose(); }
});

test("each machine shows its own Codex balance", async () => {
    const f = await fixture([provider("codex", "Codex", { configured: true }, { installed: true, accounts: [signedIn] })]);
    try {
        const cells = all(f.root).filter((n) => n.props.role === "cell").map((n) => text(n).trim()).filter((t) => t.includes("credits"));
        expect(cells).toEqual(["12 credits", "45 credits"]);
    } finally { f.dispose(); }
});

test("a server connection survives another click and shows the key billing warning", async () => {
    const done = Promise.withResolvers<{ warning: string }>();
    const f = await fixture([provider("claude-code", "Claude Code", {}, { installed: true })], () => done.promise);
    try {
        const button = all(f.root).find((n) => n.tag === "button" && text(n) === "Turn on")!;
        button.props.onClick();
        expect(button.props.disabled).toBe(true);
        button.props.onClick();
        expect(f.calls()).toBe(1);
        done.resolve({ warning: "Billed to the key" });
        await Bun.sleep(0);
        expect(f.warnings).toEqual(["Billed to the key"]);
        expect(f.errors).toEqual([]);
        expect(button.props.disabled).toBe(false);
    } finally { f.dispose(); }
});

test("a late sign-out on a closed grid cannot open a terminal", async () => {
    for (const closed of [false, true]) {
        const done = Promise.withResolvers<never>();
        const f = await fixture([provider("claude-code", "Claude Code", {}, { installed: true })], () => done.promise);
        const button = all(f.root).find((n) => n.tag === "button" && text(n) === "Turn on")!;
        button.props.onClick();
        if (closed) f.dispose();
        const error = Object.assign(new Error("Signed out"), { code: "not_signed_in" });
        done.reject(error);
        await Bun.sleep(0);
        if (!closed) f.dispose();
        expect(f.logins).toEqual(closed ? [] : [["claude-code", "default", "Claude Code · box", "box"]]);
        expect(f.errors).toEqual(closed ? [error] : []);
    }
});

test("in a server window the computer and the server can connect the same provider independently", async () => {
    const changed = Promise.withResolvers<void>();
    const calls: (string | undefined)[] = [];
    const at = (server?: string) => ({
        server,
        link: { call: async () => { calls.push(server); return {}; } },
        changed: () => changed.promise,
    });
    const pr = provider("codex", "Codex", {}, { installed: true });
    const connect = component(state("provider-keys") + "\n" + state("connect"), "connectCli", { reportError: (e: unknown) => { throw e; }, toast() {} });
    const here = connect(at(), pr), computer = connect(at(""), pr);
    await Bun.sleep(0);
    await connect(at(), pr);
    await connect(at(""), pr);
    expect(calls).toEqual([undefined, ""]);
    changed.resolve();
    await Promise.all([here, computer]);
    await connect(at(), pr);
    expect(calls).toEqual([undefined, "", undefined]);
});
