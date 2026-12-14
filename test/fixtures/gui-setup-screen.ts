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

function fixture(o: { providers: any[]; accounts?: Record<string, AccountInfo>; sessions?: number; homeCwd?: string; suggested?: SuggestedProject[]; mode?: "models" | "project" }) {
    const [app, setApp] = createStore<any>({ providers: o.providers, models: [], sessions: Array.from({ length: o.sessions ?? 0 }, (_, i) => ({ id: String(i) })), archived: [], projects: [], homeCwd: o.homeCwd, hello: { homeDir: "/Users/me" } });
    const calls: { method: string; params: any }[] = [];
    const accounts = { ...o.accounts };
    let fail: Record<string, Error> = {};
    const patch = (id: string, p: Record<string, unknown>) => setApp("providers", (x: any) => x.id === id, p);
    const connect = (id: string) => {
        patch(id, { configured: true });
        setApp("models", (m: any[]) => [...m, { provider: id, models: [{ id: `${id}:default` }] }]);
    };
    const rpc = {
        call: async (method: string, params: any) => {
            calls.push({ method, params });
            if (fail[method]) throw fail[method];
            if (method === "accounts.list") return accounts[params.provider] ? [accounts[params.provider]] : [];
            if (method === "providers.connectCli") return connect(params.provider), { description: "" };
            if (method === "providers.setKey") return setApp("providers", (p: any[]) => [...p, { id: "anthropic", name: "Anthropic API", kind: "anthropic", configured: true, requiresKey: true, masked: "sk-ant-…f00d" }]), connect("anthropic"), { provider: "anthropic", masked: "sk-ant-…f00d" };
            if (method === "projects.suggested") return o.suggested ?? [];
            return null;
        },
    };
    const logins: unknown[][] = [];
    const opened: string[] = [];
    const tabs: string[] = [];
    const projects: unknown[][] = [];
    let chosen: string | undefined;
    const noop = async () => {};
    const state = component(source("state/setup.ts"), "({ clis, cliProviders, checkCli, ready, wanted, setWanted, signIn, signInAct, onCliSignIn, install, connectWanted, addKey })", {
        createStore, app, rpc, refreshProviders: noop, refreshModels: noop, refreshSettings: noop,
        terminalActions: { loginAccount: (...args: unknown[]) => void logins.push(args) },
    });
    const Toggle = component(`function Toggle(p) { return <button class="switch" role="switch" aria-checked={p.checked} aria-label={p.label} disabled={p.disabled} onClick={() => p.onChange(!p.checked)} />; }`, "Toggle", {});
    const Spinner = component(`function Spinner() { return <i class="spinner" />; }`, "Spinner", {});
    const Logo = component(`function Logo() { return <i class="logo" />; }`, "Logo", {});
    const none = () => null;
    const [mode, setMode] = solid.createSignal<"models" | "project">(o.mode ?? "models");
    let done = 0;
    let kept = false;
    const Setup = component(source("components/Setup.tsx"), "Setup", {
        ...state, app, rpc, noModel: () => app.models.every((g: any) => !g.models.length), reportError: () => undefined,
        chooseProject: async () => chosen, openProject: async (...args: unknown[]) => void projects.push(args),
        setSettingsTab: (t: string) => void tabs.push(t), setSetupOpen: (v: boolean) => void (kept = v),
        ago: () => "2d", tildify: (p: string, home?: string) => (home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p), now: () => 0,
        openExternal: (url: string) => void opened.push(url),
        ProviderIcon: none, CopyButton: none, Check: none, ExternalLink: none, Folder: none, FolderOpen: none, KeyRound: none, Logo, Spinner, Toggle,
        // The page itself: nothing to scroll or to hand the keyboard to here.
        onMount: () => undefined, queueMicrotask: () => undefined,
    });
    const root = node("root");
    const dispose = renderer.render(() => Setup({ get mode() { return mode(); }, onModels: () => void done++ }), root);
    const nodes = () => all(root);
    const row = (name: string) => nodes().find((n) => n.props.class?.split(" ").includes("setup-row") && n.props["aria-label"] === name)!;
    const within = (n: Node) => all(n);
    const button = (label: string, inside: Node = root) => within(inside).find((n) => n.tag === "button" && (n.props["aria-label"] === label || text(n).trim() === label))!;
    const toggle = (name: string) => within(row(name)).find((n) => n.props.role === "switch");
    const of = (method: string) => calls.filter((c) => c.method === method).map((c) => c.params);
    return {
        root, nodes, row, button, toggle, of, calls, logins, opened, tabs, projects, state, app, patch, accounts, setMode, dispose,
        text: () => text(root), title: () => text(nodes().find((n) => n.tag === "h1")!), done: () => done, kept: () => kept,
        heard: (ev: Omit<CliSignIn, "provider">, id = "codex") => state.onCliSignIn({ provider: id, ...ev }),
        failing: (errors: Record<string, Error>) => { fail = errors; },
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
        expect(f.toggle("Claude Code")!.props["aria-checked"]).toBe(true);
        expect(text(f.row("Codex"))).toBe("CodexNot signed inSign in");
        expect(f.toggle("Codex")).toBeUndefined();
        // Usable without a sign-in: offered, not assumed.
        expect(text(f.row("OpenCode"))).toBe("OpenCodeFree modelsSign in");
        expect(f.toggle("OpenCode")!.props["aria-checked"]).toBe(false);
        expect(text(f.row("Grok Build"))).toBe("Grok BuildNot installedInstall");
        // No installer Cavvy can run: its own page.
        expect(text(f.row("Antigravity"))).toBe("AntigravityNot installedGet it ");
        f.button("Get Antigravity: opens its page").props.onClick();
        expect(f.opened).toEqual(["https://antigravity.example/install"]);
        // Two steps in this window: no folder yet either.
        expect(f.nodes().find((n) => n.props.class === "setup-steps")!.props["aria-label"]).toBe("Step 1 of 2");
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
        expect(f.toggle("Codex")!.props["aria-checked"]).toBe(false);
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
        expect(f.toggle("Claude Code")!.props["aria-checked"]).toBe(false);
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
        expect(text(f.row("Codex"))).toBe("CodexOpening your browser…Cancel");
        f.heard({ view: { step: "browser", url: "https://auth.example/authorize" } });
        expect(text(f.row("Codex"))).toBe("CodexFinish in your browserCancelOpen again");
        f.button("Open again", f.row("Codex")).props.onClick();
        expect(f.opened).toEqual(["https://auth.example/authorize"]);
        // It gave up: what it said, and starting over.
        f.heard({ view: { step: "browser", ended: true, error: "Login failed: 403" } });
        expect(text(f.row("Codex"))).toBe("CodexLogin failed: 403CancelTry again");
        f.button("Try again", f.row("Codex")).props.onClick();
        f.button("Cancel", f.row("Codex")).props.onClick();
        await settle();
        expect(f.of("providers.signInAct")).toEqual([{ provider: "codex", action: { action: "retry" } }, { provider: "codex", action: { action: "later" } }]);
        f.heard({ end: "later" });
        expect(text(f.row("Codex"))).toBe("CodexNot signed inSign in");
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
        expect(f.row("Codex") && all(f.row("Codex")).some((n) => n.props["aria-label"] === "On")).toBe(true);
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
        expect(text(f.row("Codex"))).toBe("CodexWXYZ-1234CancelOpen page ");
        f.heard({ view: { step: "code", code: "WXYZ-1234", expired: true } });
        expect(text(f.row("Codex"))).toBe("CodexThat code expiredCancelNew code");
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
        expect(text(f.row("Grok Build"))).toBe("Grok Buildcurl: (6) Could not resolve hostTry again");
        f.button("Install Grok Build").props.onClick();
        await settle();
        expect(f.of("providers.install")).toHaveLength(2);
        f.patch("grok", { agentCli: { ...CLIS()[3]!.agentCli, installed: true } });
        await settle();
        expect(f.of("accounts.list").at(-1)).toEqual({ provider: "grok", refresh: true });
        expect(text(f.row("Grok Build"))).toBe("Grok BuildNot signed inSign in");
    } finally { f.dispose(); }
});

test("a pasted API key is saved from its row: a wrong one says why, a good one shows and lets the user go on", async () => {
    const f = fixture({ providers: CLIS(), accounts: { codex: account({ signedIn: false }) } });
    try {
        await settle();
        const field = () => f.nodes().find((n) => n.tag === "input" && n.props["aria-label"] === "API key")!;
        const form = () => f.nodes().find((n) => n.tag === "form" && n.props.class?.includes("setup-key"))!;
        // Nothing to add yet.
        expect(f.button("Add", form())).toBeUndefined();
        f.failing({ "providers.setKey": new Error("Anthropic API rejected the key. Nothing was saved.") });
        field().props.onInput({ currentTarget: { value: "sk-ant-bad" } });
        form().props.onSubmit({ preventDefault() {} });
        await settle();
        expect(text(form())).toContain("Anthropic API rejected the key. Nothing was saved.");
        expect(f.button("Continue").props.disabled).toBe(true);
        f.failing({});
        field().props.onInput({ currentTarget: { value: "sk-ant-good" } });
        form().props.onSubmit({ preventDefault() {} });
        await settle();
        expect(f.of("providers.setKey")).toEqual([{ key: "sk-ant-bad" }, { key: "sk-ant-good" }]);
        expect(text(f.row("Anthropic API"))).toBe("Anthropic APIsk-ant-…f00d");
        expect(text(form())).not.toContain("rejected");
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
        expect(f.nodes().some((n) => n.props.class === "logo")).toBe(false);
        expect(f.nodes().some((n) => n.props.class === "setup-steps")).toBe(false);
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
        expect(f.title()).toBe("Open a project");
        const rows = () => f.nodes().filter((n) => n.tag === "button" && n.props.class?.includes("setup-folder"));
        expect(rows().map((r) => text(r))).toEqual(["shop~/code/shop2d", "blog~/code/blog2d", "Choose another folder…"]);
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
        // Come to on its own (a model was there already): one step, not the second of two.
        expect(f.nodes().some((n) => n.props.class === "setup-steps")).toBe(false);
    } finally { f.dispose(); }
    const empty = fixture({ providers: CLIS(), mode: "project" });
    try {
        await settle();
        expect(empty.nodes().filter((n) => n.tag === "button").map((r) => text(r))).toEqual(["Choose a folder…"]);
        expect(empty.text()).not.toContain("Folders you've used");
        expect(empty.kept()).toBe(false);
    } finally { empty.dispose(); }
});

test("after the models step, the project step is the second of two", async () => {
    const f = fixture({ providers: CLIS(), accounts: ACCOUNTS() });
    try {
        await settle();
        // The models step keeps itself up (Home.tsx) until the user goes on: a first model connected isn't the end of it.
        expect(f.kept()).toBe(true);
        f.setMode("project");
        await settle();
        expect(f.nodes().find((n) => n.props.class === "setup-steps")!.props["aria-label"]).toBe("Step 2 of 2");
    } finally { f.dispose(); }
});
