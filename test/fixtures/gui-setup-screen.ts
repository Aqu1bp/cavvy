// Setting up (gui/src/components/Setup.tsx with its state, gui/src/state/setup.ts), rendered with Solid's own
// reactivity; only the server, the terminal and the DOM are stand-ins. What a new user sees for each way a CLI can
// stand on their computer, what each button asks of the server, and what Continue turns on.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { createStore } from "../../gui/node_modules/solid-js/store/dist/store.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import type { AccountInfo, CliSignIn, SuggestedProject } from "../../src/server/protocol";

const source = (file: string) => readFileSync(new URL(`../../gui/src/${file}`, import.meta.url), "utf8").replace(/^(import|export \{) .*;\r?\n/gm, "").replace(/^export (default )?/gm, "");
const settle = async () => { for (let i = 0; i < 6; i++) await Bun.sleep(0); };

type Cli = { installed?: boolean; signInHere?: boolean; installable?: boolean; installing?: boolean; installError?: string };
const provider = (id: string, name: string, cli: Cli = {}, more: Record<string, unknown> = {}) => ({
    id, name, kind: "cli", configured: false, requiresKey: false, ...more,
    agentCli: { installed: true, signIn: `${id} login`, install: `Install ${name}`, plan: `${name} plan`, defaultAccount: "default", ...(cli.signInHere === false ? {} : { signInHere: true }), ...cli },
});
const account = (o: Partial<AccountInfo> = {}): AccountInfo => ({ id: "default", name: "Default", folder: "", managed: false, ...o });

function fixture(o: { providers: any[]; accounts?: Record<string, AccountInfo>; sessions?: number; homeCwd?: string; suggested?: SuggestedProject[]; mode?: "models" | "project"; modelsLoaded?: boolean; electron?: boolean }) {
    const [app, setApp] = createStore<any>({ conn: "open", providers: o.providers, modelsLoaded: o.modelsLoaded ?? true, models: o.mode === "project" ? [{ provider: "x", models: [{ id: "x" }] }] : [], sessions: Array.from({ length: o.sessions ?? 0 }, (_, i) => ({ id: String(i) })), archived: [], projects: [], homeCwd: o.homeCwd, hello: { homeDir: "/Users/me" } });
    const calls: { method: string; params: any }[] = [];
    const accounts = { ...o.accounts };
    let fail: Record<string, Error> = {};
    const held: Record<string, Promise<void>> = {};
    const patch = (id: string, p: Record<string, unknown>) => setApp("providers", (x: any) => x.id === id, p);
    const connect = (id: string) => {
        patch(id, { configured: true });
        setApp("models", (m: any[]) => [...m, { provider: id, models: [{ id: `${id}:default` }] }]);
    };
    const rpc = {
        call: async (method: string, params: any) => {
            calls.push({ method, params });
            await held[`${method} ${params?.provider}`];
            const error = fail[method] ?? fail[`${method} ${params.provider}`];
            if (error) throw error;
            if (method === "accounts.list") return accounts[params.provider] ? [accounts[params.provider]] : [];
            if (method === "providers.connectCli") return connect(params.provider), { description: "", ...(accounts[params.provider]?.apiKey ? { warning: "Billed to that key, not a subscription." } : {}) };
            if (method === "providers.setKey") return setApp("providers", (p: any[]) => [...p, { id: "anthropic", name: "Anthropic API", kind: "anthropic", configured: true, requiresKey: true, masked: "sk-ant-…f00d" }]), connect("anthropic"), { provider: "anthropic", masked: "sk-ant-…f00d", ...(params.key === "sk-ant-warned" ? { warning: "$ANTHROPIC_API_KEY is set and takes precedence over the saved key." } : {}) };
            if (method === "projects.suggested") return o.suggested ?? [];
            return null;
        },
    };
    const logins: unknown[][] = [];
    const toasts: unknown[][] = [];
    const timers: (() => void)[] = [];
    const menus: unknown[] = [];
    const opened: string[] = [];
    const tabs: string[] = [];
    const projects: unknown[][] = [];
    /** What hands the keyboard on (queueMicrotask in the page), run when asked to. */
    const focusing: (() => void)[] = [];
    let chosen: string | undefined;
    const noop = async () => {};
    const terminalActions: any = { loginAccount: (...args: unknown[]) => void logins.push(args) };
    const state = component(source("state/provider-keys.ts") + "\n" + source("state/connect.ts") + "\n" + source("state/setup.ts"), "({ clis, cliProviders, accountOf, checkCli, ready, wanted, setWanted, signIn, signInAct, onCliSignIn, install, connectWanted, setupKey, loginEnded, tilesUp })", {
        windowProviders: { link: rpc, changed: noop }, reportError: (e: unknown) => { throw e; },
        createStore, app, rpc, noModel: () => app.modelsLoaded && app.models.every((g: any) => !g.models.length), toast: (...args: unknown[]) => void toasts.push(args), setTimeout: (f: () => void) => (timers.push(f), timers.length), clearTimeout: (n?: number) => void (n && (timers[n - 1] = () => undefined)), refreshProviders: noop, refreshModels: noop, refreshSettings: noop,
        terminalActions,
    });
    const none = () => null;
    const [setupOpen, setSetupOpen] = solid.createSignal(false);
    let done = 0;
    let remembered = 0;
    let welcomed = false;
    let sky: { agents: { id: string; level: number }[]; later: boolean } | undefined;
    const Setup = component(source("components/Setup.tsx"), "Setup", {
        ...state, terminalActions, app, rpc, noModel: () => app.modelsLoaded && app.models.every((g: any) => !g.models.length), setupOpen, isElectron: o.electron ?? false, serversUi: async () => ({ openMachines: (at: unknown) => void menus.push(at) }), reportError: () => undefined,
        homeMenus: async () => ({ openClone: (open: (path: string) => unknown) => void open("/Users/me/code/cloned") }), openNoProject: async () => void projects.push(["none"]), chooseProject: async () => chosen, openProject: async (...args: unknown[]) => void projects.push(args), keepFirstFolder: () => void remembered++,
        setSettingsTab: (t: string) => void tabs.push(t), setSetupOpen: (v: boolean) => (v || done++, setSetupOpen(v)), setWelcome: (v: boolean) => void (welcomed = v),
        activeTheme: () => "dark", prefs: { motion: "instant" }, SetupSky: (p: typeof sky) => ((sky = p), null),
        ago: () => "2d", tildify: (p: string, home?: string) => (home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p), now: () => 0,
        openExternal: (url: string) => void opened.push(url),
        ProviderIcon: none, CopyButton: none, Check: none, ExternalLink: none, Folder: none, FolderDown: none, FolderOpen: none, KeyRound: none, ArrowRight: none, SquarePen: none,
        // The page itself: nothing to scroll or to hand the keyboard to here.
        onMount: () => undefined, queueMicrotask: (f: () => void) => void focusing.push(f),
    });
    const root = node("root");
    const dispose = renderer.render(() => Setup({}), root);
    const nodes = () => all(root);
    const row = (name: string) => nodes().find((n) => n.props.class?.split(" ").includes("setup-tile") && n.props["aria-label"] === name)!;
    const within = (n: Node) => all(n);
    const button = (label: string, inside: Node = root) => within(inside).find((n) => n.tag === "button" && (n.props["aria-label"] === label || text(n).trim() === label))!;
    const toggle = (name: string) => within(row(name)).find((n) => n.tag === "button" && n.props["aria-pressed"] !== undefined);
    const of = (method: string) => calls.filter((c) => c.method === method).map((c) => c.params);
    return {
        root, nodes, row, button, toggle, of, calls, logins, terminalActions, opened, tabs, projects, state, app, patch, accounts, setApp, toasts, timers, menus, dispose,
        text: () => text(root), title: () => text(nodes().find((n) => n.tag === "h1")!), done: () => done, kept: () => setupOpen(), welcomed: () => welcomed, level: (id: string) => sky?.agents.find((a) => a.id === id)?.level, later: () => sky?.later,
        heard: (ev: Omit<CliSignIn, "provider">, id = "codex") => state.onCliSignIn({ provider: id, ...ev }),
        failing: (errors: Record<string, Error>) => { fail = errors; },
        /** Calls of `key` wait until what this returns is called. */
        hold: (key: string) => { let go!: () => void; held[key] = new Promise((r) => (go = r)); return go; },
        remembered: () => remembered,
        /** The button that takes the keyboard. */
        focused: () => {
            let at: string | undefined;
            for (const n of nodes()) if (n.tag === "button") Object.assign(n, { focus: () => void (at = text(n)) });
            for (const run of focusing.splice(0)) run();
            return at;
        },
        choose: (path?: string) => { chosen = path; },
    };
}

const CLIS = () => [
    provider("claude-code", "Claude Code"),
    provider("codex", "Codex"),
    provider("opencode", "OpenCode", { signInHere: false }),
    provider("grok", "Grok Build", { installed: false, installable: true }),
    provider("antigravity", "Antigravity", { installed: false }, { keyUrl: "https://antigravity.example/install" }),
];
const ACCOUNTS = () => ({
    "claude-code": account({ signedIn: true, plan: "max", email: "me@example.com" }),
    codex: account({ signedIn: false }),
    opencode: account({ signedIn: true, free: true }),
});

test("first run: a welcome, and each CLI's row says how it stands, asked of the CLI itself", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        expect(f.title()).toBe("Welcome to Cavvy");
        // Only the installed ones are asked, once each.
        expect(f.of("accounts.list")).toEqual([{ provider: "claude-code", refresh: true }, { provider: "codex", refresh: true }, { provider: "opencode", refresh: true }]);
        expect(text(f.row("Claude Code"))).toContain("Checking…");
        await settle();
        // Found signed in: its plan and account, and on unless the user says otherwise.
        expect(text(f.row("Claude Code"))).toBe("Claude CodeMax · me@example.com");
        expect(f.toggle("Claude Code")!.props["aria-pressed"]).toBe(true);
        expect(text(f.row("Codex"))).toBe("Sign inCodexNot signed in");
        expect(f.toggle("Codex")).toBeUndefined();
        // Usable without a sign-in: offered, not assumed.
        expect(text(f.row("OpenCode"))).toBe("Sign inOpenCodeFree models");
        expect(f.toggle("OpenCode")!.props["aria-pressed"]).toBe(false);
        expect(text(f.row("Grok Build"))).toBe("InstallGrok BuildNot installed");
        // No installer Cavvy can run: its own page.
        expect(text(f.row("Antigravity"))).toBe("Get itAntigravityNot installed");
        f.button("Get Antigravity: opens its page").props.onClick();
        expect(f.opened).toEqual(["https://antigravity.example/install"]);
        // It fills the window, under a sky with a trail for each that's to be used.
        expect(f.welcomed()).toBe(true);
        expect([f.level("claude-code"), f.level("codex"), f.level("opencode"), f.level("grok")]).toEqual([1, 0, 0, 0]);
        f.button("More providers").props.onClick();
        expect(f.tabs).toEqual(["providers"]);
    } finally { f.dispose(); }
});

test("Continue turns on what was found signed in, in the order listed, and nothing else", async () => {
    const f = fixture({ providers: CLIS(), accounts: { ...ACCOUNTS(), codex: account({ signedIn: true, plan: "plus" }) } });
    try {
        await settle();
        const go = () => f.button("Continue");
        expect(go().props.disabled).toBe(false);
        // The user would rather not use one of them.
        f.toggle("Codex")!.props.onClick();
        expect(f.toggle("Codex")!.props["aria-pressed"]).toBe(false);
        f.toggle("Codex")!.props.onClick();
        go().props.onClick();
        await settle();
        expect(f.of("providers.connectCli")).toEqual([{ provider: "claude-code" }, { provider: "codex" }]);
        expect(f.done()).toBe(1);
    } finally { f.dispose(); }
});

test("with nothing to turn on, Continue waits; a free CLI counts once the user asks for it", async () => {
    const f = fixture({ providers: CLIS(), accounts: { codex: account({ signedIn: false }), opencode: account({ signedIn: true, free: true }) } });
    try {
        await settle();
        expect(f.button("Continue").props.disabled).toBe(true);
        f.button("Continue").props.onClick();
        await settle();
        expect(f.of("providers.connectCli")).toEqual([]);
        f.toggle("OpenCode")!.props.onClick();
        expect(f.button("Continue").props.disabled).toBe(false);
        f.button("Continue").props.onClick();
        await settle();
        expect(f.of("providers.connectCli")).toEqual([{ provider: "opencode" }]);
        expect(f.done()).toBe(1);
    } finally { f.dispose(); }
});

test("a CLI that can't be turned on says why on its row, and the screen stays", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        f.failing({ "providers.connectCli": new Error("Claude Code isn't signed in.") });
        f.button("Continue").props.onClick();
        await settle();
        expect(f.done()).toBe(0);
        expect(text(f.row("Claude Code"))).toContain("Claude Code isn't signed in.");
        // Asked again how it stands, and no longer on by itself.
        expect(f.of("accounts.list").filter((p) => p.provider === "claude-code")).toHaveLength(2);
        expect(f.toggle("Claude Code")!.props["aria-pressed"]).toBe(false);
        expect(f.button("Continue").props.disabled).toBe(true);
    } finally { f.dispose(); }
});

test("Sign in runs the CLI's own sign-in on its row: the wait for the browser, a way out, and the CLI's words when it fails", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        f.button("Sign in to Codex").props.onClick();
        await settle();
        expect(f.of("providers.signIn")).toEqual([{ provider: "codex" }]);
        expect(f.logins).toEqual([]);
        expect(text(f.row("Codex"))).toBe("CodexOpening your browser…");
        f.heard({ view: { step: "browser", busy: true } });
        expect(text(f.row("Codex"))).toBe("CancelCodexOpening your browser…");
        // On its way: its trail has begun.
        expect(f.level("codex")).toBe(0.3);
        f.heard({ view: { step: "browser", url: "https://auth.example/authorize" } });
        expect(text(f.row("Codex"))).toBe("CancelCodexFinish in your browser ");
        f.button("Finish in your browser", f.row("Codex")).props.onClick();
        expect(f.opened).toEqual(["https://auth.example/authorize"]);
        // It gave up: what it said, and starting over.
        f.heard({ view: { step: "browser", ended: true, error: "Login failed: 403" } });
        expect(text(f.row("Codex"))).toBe("Try againCodexLogin failed: 403");
        f.button("Sign in to Codex again").props.onClick();
        f.heard({ view: { step: "browser", url: "https://auth.example/authorize" } });
        f.button("Cancel", f.row("Codex")).props.onClick();
        await settle();
        expect(f.of("providers.signInAct")).toEqual([{ provider: "codex", action: { action: "retry" } }, { provider: "codex", action: { action: "later" } }]);
        f.heard({ end: "later" });
        expect(text(f.row("Codex"))).toBe("Sign inCodexNot signed in");
    } finally { f.dispose(); }
});

test("a sign-in that ends signed in leaves its CLI on, and the screen where it was", async () => {
    const f = fixture({ providers: CLIS(), accounts: { codex: account({ signedIn: false }) } });
    try {
        await settle();
        expect(f.button("Continue").props.disabled).toBe(true);
        f.button("Sign in to Codex").props.onClick();
        f.heard({ view: { step: "browser", url: "https://auth.example/authorize" } });
        // The server turned it on as the sign-in ended, and says so.
        f.accounts.codex = account({ signedIn: true, plan: "plus", email: "me@example.com" });
        f.patch("codex", { configured: true });
        f.heard({ end: "in" });
        await settle();
        expect(text(f.row("Codex"))).toBe("CodexPlus · me@example.com");
        expect(f.level("codex")).toBe(1);
        expect(f.done()).toBe(0);
        // Signed in, but it couldn't be turned on: the row says why, and Continue can still try.
        f.patch("codex", { configured: false });
        f.heard({ end: "in", error: "Codex couldn't list its models." });
        await settle();
        expect(text(f.row("Codex"))).toContain("Codex couldn't list its models.");
    } finally { f.dispose(); }
});

test("a code to enter or to paste back is shown and taken on the row", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        f.button("Sign in to Codex").props.onClick();
        f.heard({ view: { step: "code", code: "WXYZ-1234", url: "https://auth.example/device" } });
        expect(text(f.row("Codex"))).toBe("CancelCodexWXYZ-1234Open page ");
        f.heard({ view: { step: "code", code: "WXYZ-1234", expired: true } });
        expect(text(f.row("Codex"))).toBe("New codeCodexThat code expired");
        f.heard({ view: { step: "paste", url: "https://auth.example/paste", error: "Invalid code" } });
        expect(text(f.row("Codex"))).toContain("Invalid code");
        const field = all(f.row("Codex")).find((n) => n.tag === "input")!;
        field.props.onInput({ currentTarget: { value: " abc123 " } });
        all(f.row("Codex")).find((n) => n.tag === "form")!.props.onSubmit({ preventDefault() {} });
        await settle();
        expect(f.of("providers.signInAct")).toEqual([{ provider: "codex", action: { action: "submit", value: "abc123" } }]);
        // A step with nothing a row can show (a command to run by hand): the CLI's own sign-in, in a terminal.
        f.heard({ view: { step: "command", command: "codex login" } });
        await settle();
        expect(f.of("providers.signInAct").at(-1)).toEqual({ provider: "codex", action: { action: "later" } });
        expect(f.logins).toEqual([["codex", "default", "Codex"]]);
    } finally { f.dispose(); }
});

test("a CLI whose sign-in Cavvy can't run itself signs in in a terminal", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        f.button("Sign in to OpenCode").props.onClick();
        await settle();
        expect(f.logins).toEqual([["opencode", "default", "OpenCode"]]);
        expect(f.of("providers.signIn")).toEqual([]);
    } finally { f.dispose(); }
});

test("a second login checks again even while the first result is on its way", async () => {
    const f = fixture({ providers: CLIS(), accounts: { ...ACCOUNTS(), opencode: account({ signedIn: false }) } });
    await settle();
    const first = f.hold("accounts.list opencode");
    const old = f.terminalActions.loginEnded("opencode", "default");
    const second = f.hold("accounts.list opencode");
    try {
        const current = f.terminalActions.loginEnded("opencode", "default");
        f.accounts.opencode = account({ signedIn: true, email: "me@example.com" });
        second();
        expect(await current).toBe(true);
        f.accounts.opencode = account({ signedIn: false });
        first();
        expect(await old).toBe(false);
        await settle();
        expect(text(f.row("OpenCode"))).toContain("me@example.com");
    } finally { first(); second(); await old; f.dispose(); }
});

test("a changed default account cannot close another account's terminal", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    await settle();
    const release = f.hold("accounts.list opencode");
    try {
        const completed = f.terminalActions.loginEnded("opencode", "default");
        f.accounts.opencode = account({ id: "work", name: "Work", signedIn: true, email: "me@example.com" });
        f.patch("opencode", { agentCli: { installed: true, defaultAccount: "work" } });
        release();
        expect(await completed).toBe(false);
    } finally { release(); f.dispose(); }
});

test("a terminal sign-in that ends is asked about: its tile turns on, and stays off when it didn't work", async () => {
    const f = fixture({ providers: CLIS(), accounts: { ...ACCOUNTS(), opencode: account({ signedIn: false }) } });
    try {
        await settle();
        expect(text(f.row("OpenCode"))).toContain("Not signed in");
        expect(await f.terminalActions.loginEnded("opencode", "default")).toBe(false);
        expect(text(f.row("OpenCode"))).toContain("Not signed in");
        // Left on its free models: that's no sign-in, and its terminal says what happened.
        f.accounts.opencode = account({ signedIn: true, free: true });
        expect(await f.terminalActions.loginEnded("opencode", "default")).toBe(false);
        f.accounts.opencode = account({ signedIn: true, email: "me@example.com" });
        expect(await f.terminalActions.loginEnded("opencode", "default")).toBe(true);
        await settle();
        expect(text(f.row("OpenCode"))).toContain("me@example.com");
        expect(f.state.wanted(f.app.providers.find((p: any) => p.id === "opencode"))).toBe(true);
        // Another account's sign-in (Settings) isn't a tile's.
        expect(f.terminalActions.loginEnded("opencode", "work")).toBeUndefined();
    } finally { f.dispose(); }
    expect(f.terminalActions.loginEnded).toBeUndefined();
});

test("Install runs the CLI's installer from its row, then asks how it stands; a failure says why and can be tried again", async () => {
    const f = fixture({ providers: CLIS(), accounts: { grok: account({ signedIn: false }) } });
    try {
        await settle();
        f.button("Install Grok Build").props.onClick();
        expect(text(f.row("Grok Build"))).toBe("Grok BuildInstalling…");
        await settle();
        expect(f.of("providers.install")).toEqual([{ provider: "grok" }]);
        // The server says while it runs, and how it ended.
        f.patch("grok", { agentCli: { ...CLIS()[3]!.agentCli, installing: true } });
        expect(text(f.row("Grok Build"))).toBe("Grok BuildInstalling…");
        f.patch("grok", { agentCli: { ...CLIS()[3]!.agentCli, installError: "curl: (6) Could not resolve host" } });
        expect(text(f.row("Grok Build"))).toBe("Try againGrok Buildcurl: (6) Could not resolve host");
        f.button("Install Grok Build").props.onClick();
        await settle();
        expect(f.of("providers.install")).toHaveLength(2);
        f.patch("grok", { agentCli: { ...CLIS()[3]!.agentCli, installed: true } });
        await settle();
        expect(f.of("accounts.list").at(-1)).toEqual({ provider: "grok", refresh: true });
        expect(text(f.row("Grok Build"))).toBe("Sign inGrok BuildNot signed in");
    } finally { f.dispose(); }
});

test("a pasted API key is saved from its row: a wrong one says why, a good one shows and lets the user go on", async () => {
    const f = fixture({ providers: CLIS(), accounts: { codex: account({ signedIn: false }) } });
    try {
        await settle();
        const field = () => f.nodes().find((n) => n.tag === "input" && n.props["aria-label"] === "API key")!;
        const form = () => f.nodes().find((n) => n.tag === "form")!;
        f.button("Add an API key").props.onClick();
        // Nothing to add yet.
        expect(f.button("Add the key").props.disabled).toBe(true);
        // One that doesn't say whose it is: that's chosen in Settings.
        f.failing({ "providers.setKey": Object.assign(new Error("pick the provider"), { code: "ambiguous" }) });
        field().props.onInput({ currentTarget: { value: "abc" } });
        form().props.onSubmit({ preventDefault() {} });
        await settle();
        expect(text(f.row("API key"))).toContain("Couldn't tell whose key this is.");
        f.button("Choose its provider").props.onClick();
        expect(f.tabs).toEqual(["providers"]);
        f.failing({ "providers.setKey": new Error("Anthropic API rejected the key. Nothing was saved.") });
        field().props.onInput({ currentTarget: { value: "sk-ant-bad" } });
        form().props.onSubmit({ preventDefault() {} });
        await settle();
        expect(text(f.row("API key"))).toContain("Anthropic API rejected the key. Nothing was saved.");
        expect(f.button("Continue").props.disabled).toBe(true);
        f.failing({});
        field().props.onInput({ currentTarget: { value: "sk-ant-good" } });
        form().props.onSubmit({ preventDefault() {} });
        await settle();
        expect(f.of("providers.setKey")).toEqual([{ key: "abc" }, { key: "sk-ant-bad" }, { key: "sk-ant-good" }]);
        expect(text(f.row("Anthropic API"))).toBe("Anthropic APIsk-ant-…f00d");
        // The field closes, ready for another.
        expect(form()).toBeUndefined();
        // The screen stays for a second way in; Continue goes on with what there is.
        expect(f.done()).toBe(0);
        f.button("Continue").props.onClick();
        await settle();
        expect(f.done()).toBe(1);
        expect(f.of("providers.connectCli")).toEqual([]);
    } finally { f.dispose(); }
});

test("someone who has used Cavvy before is asked to connect a model, not welcomed; with a folder it's the only step", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS(), sessions: 2, homeCwd: "/Users/me/app" });
    try {
        await settle();
        expect(f.title()).toBe("Connect a model");
        // The sidebar stays, and there's no sky.
        expect(f.welcomed()).toBe(false);
        expect(f.later()).toBeUndefined();
    } finally { f.dispose(); }
});

test("the project step offers the folders the user's CLI history names, and any other folder", async () => {
    const suggested = [
        { path: "/Users/me/code/shop", name: "shop", at: 1, from: ["claude-code", "codex"] },
        { path: "/Users/me/code/blog", name: "blog", at: 0, from: ["codex"] },
    ];
    const f = fixture({ providers: CLIS(), suggested, mode: "project" });
    try {
        // Drawn once the folders are known.
        expect(f.nodes().some((n) => n.tag === "h1")).toBe(false);
        await settle();
        expect(f.title()).toBe("Choose where to start");
        const rows = () => f.nodes().filter((n) => n.tag === "button" && n.props.class?.includes("setup-folder"));
        expect(rows().map((r) => text(r))).toEqual(["shop~/code/shop2d", "blog~/code/blog2d", "Choose another folder…", "Clone from a Git URL…", "Start without a project"]);
        rows()[1]!.props.onClick();
        await settle();
        expect(f.projects).toEqual([["/Users/me/code/blog", true]]);
        // The folder dialog closed without one: nothing opens.
        rows()[2]!.props.onClick();
        await settle();
        expect(f.projects).toHaveLength(1);
        f.choose("/Users/me/elsewhere");
        rows()[2]!.props.onClick();
        await settle();
        expect(f.projects.at(-1)).toEqual(["/Users/me/elsewhere", true]);
        // A finished clone goes on as a chosen folder does.
        rows()[3]!.props.onClick();
        await settle();
        expect(f.projects.at(-1)).toEqual(["/Users/me/code/cloned", true]);
        rows()[4]!.props.onClick();
        await settle();
        expect(f.projects.at(-1)).toEqual(["none"]);
        // Kept as the folder Cavvy opens in again, as any other chosen here.
        expect(f.remembered()).toBe(4);
        expect(f.focused()).toBe("shop~/code/shop2d");
        // Back to the agents.
        f.button("Back").props.onClick();
        expect(f.kept()).toBe(true);
    } finally { f.dispose(); }
    const empty = fixture({ providers: CLIS(), mode: "project" });
    try {
        await settle();
        expect(empty.nodes().filter((n) => n.tag === "button").map((r) => text(r))).toEqual(["Start without a project", "Choose a folder…", "Clone from a Git URL…", "Back"]);
        // Enter goes on without one.
        expect(empty.focused()).toBe("Start without a project");
        empty.button("Start without a project").props.onClick();
        await settle();
        expect(empty.projects).toEqual([["none"]]);
        expect(empty.text()).not.toContain("Recent in");
        expect(empty.kept()).toBe(false);
    } finally { empty.dispose(); }
});

test("the models step stays until the user goes on, and the project step is nearer morning", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        // The models step keeps itself up (Home.tsx) until the user goes on: a first model connected isn't the end of it.
        expect(f.kept()).toBe(true);
        f.button("Continue").props.onClick();
        await settle();
        expect(f.title()).toBe("Choose where to start");
        expect(f.later()).toBe(true);
    } finally { f.dispose(); }
});

test("one that's on already is no button: turning it off would delete its settings", async () => {
    const f = fixture({ providers: CLIS().map((p) => (p.id === "claude-code" ? { ...p, configured: true } : p)), accounts: ACCOUNTS() });
    try {
        await settle();
        expect(text(f.row("Claude Code"))).toBe("Claude CodeMax · me@example.com");
        expect(f.level("claude-code")).toBe(1);
        expect(all(f.row("Claude Code")).some((n) => n.tag === "button")).toBe(false);
    } finally { f.dispose(); }
});

test("until a CLI has answered, Continue doesn't turn it on by what was known of it before", async () => {
    const f = fixture({ providers: CLIS().map((p) => (p.id === "claude-code" ? { ...p, agentCli: { ...p.agentCli, accounts: [account({ signedIn: true })] } } : p)), accounts: ACCOUNTS() });
    try {
        expect(text(f.row("Claude Code"))).toContain("Checking…");
        expect(f.button("Continue").props.disabled).toBe(true);
        await settle();
        expect(f.button("Continue").props.disabled).toBe(false);
    } finally { f.dispose(); }
});

test("one signed in with an API key says it's billed to that, and waits to be asked for", async () => {
    const f = fixture({ providers: CLIS(), accounts: { codex: account({ signedIn: true, apiKey: true }) } });
    try {
        await settle();
        expect(text(f.row("Codex"))).toBe("CodexBilled to an API key");
        expect(f.toggle("Codex")!.props["aria-pressed"]).toBe(false);
        expect(f.button("Continue").props.disabled).toBe(true);
        f.toggle("Codex")!.props.onClick();
        expect(f.button("Continue").props.disabled).toBe(false);
        f.button("Continue").props.onClick();
        await settle();
        expect(f.toasts).toEqual([["Billed to that key, not a subscription.", "warn"]]);
    } finally { f.dispose(); }
});

test("Continue goes on once the first is on, and the others follow; one that can't be is said, and why on its tile", async () => {
    const f = fixture({ providers: [...CLIS().slice(0, 2), provider("grok", "Grok Build")], accounts: { ...ACCOUNTS(), codex: account({ signedIn: true, plan: "plus" }), grok: account({ signedIn: true }) } });
    try {
        await settle();
        f.failing({ "providers.connectCli codex": new Error("Codex isn't signed in.") });
        const [codex, grok] = [f.hold("providers.connectCli codex"), f.hold("providers.connectCli grok")];
        f.button("Continue").props.onClick();
        await settle();
        // Codex hasn't answered: the project step is up without it. All were asked for, in order, should the window go elsewhere now.
        expect(f.title()).toBe("Choose where to start");
        const all = [{ provider: "claude-code" }, { provider: "codex" }, { provider: "grok" }];
        expect(f.of("providers.connectCli")).toEqual(all);
        // Back meanwhile: those still to come can't be changed, and going on again doesn't ask for them twice.
        f.button("Back").props.onClick();
        await settle();
        expect(f.toggle("Codex")!.props.disabled).toBe(true);
        expect(f.toggle("Grok Build")!.props.disabled).toBe(true);
        f.button("Continue").props.onClick();
        await settle();
        expect(f.title()).toBe("Choose where to start");
        codex();
        grok();
        await settle();
        expect(f.of("providers.connectCli")).toEqual(all);
        expect(f.toasts).toEqual([["Couldn't connect Codex", "warn"]]);
        f.button("Back").props.onClick();
        await settle();
        expect(text(f.row("Codex"))).toContain("Codex isn't signed in.");
        expect(f.toggle("Codex")!.props["aria-pressed"]).toBe(false);
    } finally { f.dispose(); }
});

test("with the models not listed yet, Continue still waits for one to be on", async () => {
    const f = fixture({ providers: CLIS(), accounts: { ...ACCOUNTS(), codex: account({ signedIn: true, plan: "plus" }) }, modelsLoaded: false });
    try {
        await settle();
        f.failing({ "providers.connectCli": new Error("Claude Code isn't signed in.") });
        expect(await f.state.connectWanted()).toBe(false);
        expect(f.toasts).toEqual([]);
    } finally { f.dispose(); }
});

test("when the first can't be turned on the screen stays to say why, and going on again goes on without it", async () => {
    const f = fixture({ providers: CLIS(), accounts: { ...ACCOUNTS(), codex: account({ signedIn: true, plan: "plus" }) } });
    try {
        await settle();
        f.failing({ "providers.connectCli claude-code": new Error("Claude Code isn't signed in.") });
        f.button("Continue").props.onClick();
        await settle();
        expect(f.of("providers.connectCli")).toHaveLength(2);
        expect(f.done()).toBe(0);
        expect(text(f.row("Claude Code"))).toContain("Claude Code isn't signed in.");
        f.button("Continue").props.onClick();
        await settle();
        expect(f.of("providers.connectCli")).toHaveLength(2);
        expect(f.done()).toBe(1);
    } finally { f.dispose(); }
});

test("a starting account of the user's own is the one signed in, in a terminal", async () => {
    const work = account({ id: "work", name: "Work", signedIn: false });
    const [claude, codex] = CLIS();
    const f = fixture({ providers: [claude, { ...codex, configured: true, agentCli: { ...codex!.agentCli, defaultAccount: "work", accounts: [account({ signedIn: true }), work] } }], accounts: { codex: work } });
    try {
        await settle();
        f.button("Sign in to Codex").props.onClick();
        await settle();
        expect(f.logins).toEqual([["codex", "work", "Codex · Work"]]);
        expect(f.of("providers.signIn")).toEqual([]);
        expect(f.terminalActions.loginEnded("codex", "default")).toBeUndefined();
        f.accounts.codex = { ...work, signedIn: true };
        expect(await f.terminalActions.loginEnded("codex", "work")).toBe(true);
    } finally { f.dispose(); }
});

test("another account made the starting one in Settings meanwhile: the tile is about that one", async () => {
    const work = account({ id: "work", name: "Work", signedIn: false });
    const [claude, codex] = CLIS();
    const f = fixture({ providers: [claude, { ...codex, configured: true, agentCli: { ...codex!.agentCli, accounts: [account({ signedIn: true }), work] } }], accounts: { codex: account({ signedIn: true, plan: "plus" }) } });
    try {
        await settle();
        expect(text(f.row("Codex"))).toBe("CodexPlus");
        f.patch("codex", { agentCli: { ...codex!.agentCli, defaultAccount: "work", accounts: [account({ signedIn: true }), work] } });
        expect(text(f.row("Codex"))).toBe("Sign inCodexNot signed in");
    } finally { f.dispose(); }
});

test("going on lets go of a sign-in that gave up, and in time of one still open in the browser", async () => {
    const f = fixture({ providers: CLIS(), accounts: { ...ACCOUNTS(), antigravity: account({ signedIn: false }) } });
    try {
        await settle();
        f.heard({ view: { step: "browser", ended: true, error: "Login failed: 403" } });
        f.heard({ view: { step: "browser", url: "https://auth.example/authorize" } }, "grok");
        f.button("Continue").props.onClick();
        await settle();
        expect(f.title()).toBe("Choose where to start");
        expect(f.of("providers.signInAct")).toEqual([{ provider: "codex", action: { action: "later" } }]);
        f.heard({ end: "later" });
        f.timers.at(-1)!();
        await settle();
        expect(f.of("providers.signInAct").at(-1)).toEqual({ provider: "grok", action: { action: "later" } });
        expect(f.of("providers.signInAct")).toHaveLength(2);
    } finally { f.dispose(); }
});

test("a sign-in cut off with the connection is offered again", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        f.button("Sign in to Codex").props.onClick();
        f.heard({ view: { step: "browser", url: "https://auth.example/authorize" } });
        f.setApp("conn", "closed");
        f.setApp("conn", "open");
        expect(text(f.row("Codex"))).toBe("Sign inCodexNot signed in");
    } finally { f.dispose(); }
});

test("a key being saved can't be cancelled or typed over, and what the server warns of is said", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        f.button("Add an API key").props.onClick();
        const field = () => all(f.row("API key")).find((n) => n.tag === "input")!;
        const form = () => all(f.row("API key")).find((n) => n.tag === "form")!;
        field().props.onInput({ currentTarget: { value: "sk-ant-warned" } });
        form().props.onSubmit({ preventDefault() {} });
        expect(f.button("Cancel", f.row("API key")).props.disabled).toBe(true);
        expect(field().props.readOnly).toBe(true);
        form().props.onKeyDown({ key: "Escape", stopPropagation() {} });
        expect(form()).toBeDefined();
        await settle();
        expect(f.toasts).toEqual([["$ANTHROPIC_API_KEY is set and takes precedence over the saved key.", "warn"]]);
        expect(form()).toBeUndefined();
    } finally { f.dispose(); }
});

test("a model list that takes its time: what's connected says which step it is", async () => {
    const fresh = fixture({ providers: CLIS(), accounts: ACCOUNTS(), modelsLoaded: false });
    try {
        await settle();
        expect(fresh.title()).toBe("Welcome to Cavvy");
    } finally { fresh.dispose(); }
    const back = fixture({ providers: CLIS().map((p) => (p.id === "codex" ? { ...p, configured: true } : p)), modelsLoaded: false });
    try {
        await settle();
        expect(back.title()).toBe("Choose where to start");
    } finally { back.dispose(); }
    // The providers haven't answered either: the sky, and nothing on the sheet yet.
    const early = fixture({ providers: [], modelsLoaded: false });
    try {
        await settle();
        expect(early.welcomed()).toBe(true);
        expect(early.nodes().some((n) => n.tag === "h1")).toBe(false);
    } finally { early.dispose(); }
});

test("someone who works on a server can go there from either step", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS(), electron: true });
    try {
        await settle();
        const press = () => f.button("Use a server").props.onClick({ currentTarget: "the button" });
        press();
        await settle();
        f.button("Continue").props.onClick();
        await settle();
        expect(f.title()).toBe("Choose where to start");
        press();
        await settle();
        expect(f.menus).toEqual(["the button", "the button"]);
    } finally { f.dispose(); }
    const browser = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        expect(browser.button("Use a server")).toBeUndefined();
    } finally { browser.dispose(); }
});
