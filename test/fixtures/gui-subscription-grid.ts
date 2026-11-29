// Render the real subscription grid (Settings → Providers with servers) with Solid reactivity; only services and DOM are adapters.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import * as store from "../../gui/node_modules/solid-js/store/dist/store.js";
import { all, component, node, renderer, text } from "../helpers/gui-render";

const source = readFileSync(new URL("../../gui/src/components/SubscriptionGrid.tsx", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "")
    .replace("export default function", "function");

const defaultAccount = { id: "default", name: "Default", folder: "/fake/default", managed: false };
const signedIn = { ...defaultAccount, signedIn: true };

/** A provider as one machine lists it. */
function provider(id: string, name: string, over: Record<string, any> = {}, cli: Record<string, any> = {}) {
    return { id, name, kind: "agent", configured: false, requiresKey: false, agentCli: { plan: `${name} plan`, accounts: [defaultAccount], defaultAccount: "default", installed: false, install: `Install ${name} (https://example.test/${id})`, ...cli }, ...over };
}

/** The user's computer has both on and installed; the server `box` has what `there` says. */
async function fixture(there: ReturnType<typeof provider>[]) {
    const home = [
        provider("claude-code", "Claude Code", { configured: true }, { installed: true, accounts: [signedIn] }),
        // This computer's build has Antigravity's installer; the server may be an older one that doesn't flag it.
        provider("antigravity", "Antigravity", { configured: true, keyUrl: "https://example.test/antigravity" }, { installed: true, installable: true, accounts: [signedIn] }),
    ];
    const opened: string[] = [];
    const installs: any[] = [];
    const root = node("root");
    const Grid = component(source, "SubscriptionGrid", {
        createStore: store.createStore, reconcile: store.reconcile,
        app: { providers: home },
        linkFor: async () => ({ call: async (method: string) => (method === "providers.list" ? there : []) }),
        refreshProviders: async () => {}, reportError: (e: unknown) => { throw e; },
        rpc: { call: async () => undefined },
        connectCli: async () => true,
        addAccountFor: () => undefined,
        terminalActions: { installCli: (...args: any[]) => installs.push(args), loginAccount() {}, loginOnHome() {} },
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
    return { root, button, opened, installs, dispose };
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
