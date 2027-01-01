import { baseCli } from "../src/backends/cli-id";
// Home (gui/src/components/Home.tsx, CliSessions.tsx, ComposerMeter.tsx, ServerConnect.tsx), rendered by Cavvy (no browser):
// the card of where it runs, the composer's prefixes under it, the cards before the first message, the sessions
// from this project's terminal to carry on here, and the limit Home shows in place of the context.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { CliSessionInfo, CliSourceInfo, PlanLimits } from "../src/server/protocol";
import { componentCode, elements, type Element } from "./gui-component-harness";
import { compareOption } from "../gui/src/lib/comparison";
import { cliListedBefore, listCli } from "../gui/src/state/home-ahead";
import { cliKey, terminalList } from "../gui/src/lib/cli-sessions";
import { ago, agoText } from "../gui/src/lib/format";
import { branchName, projectFolder, usualStart } from "../gui/src/lib/home-project";
import { limitAlternatives, limitBadge, limitFor, limitName, meterOf, nearLimit, planTitle, refModel, resolvedOn, servedKey, windowLine } from "../gui/src/lib/limits";

const node = (tag: any, props: Record<string, any> | null, ...children: any[]): any => (typeof tag === "function" ? tag({ ...(props ?? {}), children: children.length === 1 ? children[0] : children }) : { tag, props: props ?? {}, children });
// Keyed, its child gets the value; otherwise an accessor, as Solid's does.
const Show = (p: { when: unknown; keyed?: boolean; children: unknown; fallback?: unknown }) => (p.when ? (typeof p.children === "function" ? p.children(p.keyed ? p.when : () => p.when) : p.children) : p.fallback);
const For = (p: { each?: unknown[]; children: (x: unknown, i: () => number) => unknown; fallback?: unknown }) => (p.each?.length ? p.each.map((x, i) => p.children(x, () => i)) : p.fallback);
const tagged = (tag: string) => (p: Record<string, any>) => ({ tag, props: p, children: p.children === undefined ? [] : [p.children] });
const createSignal = (initial: unknown) => {
    let v = initial;
    return [() => v, (n: unknown) => void (v = typeof n === "function" ? (n as (x: unknown) => unknown)(v) : n)];
};
const text = (t: any): string => (Array.isArray(t) ? t.map(text).join("") : t && typeof t === "object" ? text(t.children) : t == null || t === false || t === true ? "" : String(t));
const byClass = (tree: unknown, tag: string, cls: string) => elements(tree, tag).filter((e) => String(e.props.class ?? "").split(" ").includes(cls));
const stub = () => undefined;

// ---- The terminal sessions ------------------------------------------------------------------------

const MIN = 60_000;
const session = (id: string, o: Partial<CliSessionInfo> = {}): CliSessionInfo => ({ source: "claude-code", id, title: `Session ${id}`, updatedAt: Date.now() - 10 * MIN, messages: 4, partial: false, recent: false, ...o });
const source = (o: Partial<CliSourceInfo> = {}): CliSourceInfo => ({ source: "claude-code", name: "Claude Code", enabled: true, more: 0, moreInCavvy: 0, ...o });

function cli(sessions: CliSessionInfo[], sources: CliSourceInfo[] = [source()], providers: { id: string; configured: boolean }[] = []) {
    const continued: string[] = [];
    const tabs: string[] = [];
    let refetched = 0;
    const CliSessions = componentCode("CliSessions", {
        cliKey, terminalList, createMemo: (f: () => unknown) => f, onCleanup() {},
        node, Show, For, createSignal, React: { Fragment: "Fragment" },
        createEffect: (f: () => void) => f(),
        createResource: () => [() => ({ sessions, sources }), { refetch: () => void refetched++ }],
        Dialog: tagged("Dialog"),
        ProviderIcon: tagged("ProviderIcon"),
        ChevronRight: "ChevronRight",
        app: { conn: "open", providers },
        rpc: {},
        continueCliSession: async (_cwd: string, s: CliSessionInfo) => (continued.push(s.id), true),
        setSettingsTab: (t: string) => void tabs.push(t),
        agoText,
        basename: (p: string) => p.split("/").pop(),
        now: () => Date.now(),
    });
    const tree = CliSessions({ cwd: "/work/cavvy" });
    const row = () => byClass(tree, "div", "home-row")[0];
    const opener = () => byClass(tree, "button", "home-cli-open")[0];
    const dialog = () => elements(tree, "Dialog")[0]!;
    const items = () => byClass(dialog(), "li", "cli-row");
    const act = (item: Element) => (byClass(item, "button", "cli-btn")[0] ?? byClass(item, "button", "link-btn")[0])!;
    return { tree, continued, tabs, refetched: () => refetched, row, opener, dialog, items, act, text: text(tree) };
}

test("a delayed Home preload cannot put an imported session back into the picker", async () => {
    const old = { sessions: [session("stale")], sources: [source()] };
    const early = Promise.withResolvers<typeof old>();
    const path = "/work/preload";
    const before = listCli({ call: () => early.promise } as never, path);
    const fresh = await listCli({ call: async () => ({ sessions: [], sources: [source()] }) } as never, path);
    early.resolve(old);
    await before;
    expect(cliListedBefore(path)).toBe(fresh);
});

test("two terminal providers can use the same id and have different settings", () => {
    const a = session("same");
    const b = session("same", { source: "codex", updatedAt: a.updatedAt });
    const list = terminalList({
        sources: [source({ more: 1 }), source({ source: "codex", name: "Codex", enabled: false, more: 3 })],
        sessions: [a, session("imported", { cavvyId: "here" }), b],
    });
    expect(list.sessions.map(cliKey)).toEqual(["claude-code:same", "codex:same"]);
    expect(list.foot).toBe("4 older sessions not shown");
    expect(list.enabled("codex", [])).toBeFalse();
    expect(list.enabled("codex", [{ id: "codex", configured: true }])).toBeTrue();
    expect(list.enabled("claude-code", [{ id: "claude-code", configured: false }])).toBeFalse();
});

test("Home's card has a row saying how many sessions there are to import, with their CLIs' marks; it opens the list", () => {
    const r = cli([
        session("old", { updatedAt: Date.now() - 3 * 1440 * MIN }),
        session("new", { updatedAt: Date.now() - 6 * MIN }),
        session("mid", { source: "codex", updatedAt: Date.now() - 2 * 60 * MIN }),
        session("here", { updatedAt: Date.now(), cavvyId: "s1" }),
    ], [source(), source({ source: "codex", name: "Codex" })]);
    expect(text(byClass(r.row(), "span", "home-label"))).toBe("From terminal");
    // The one already in Cavvy isn't counted; each CLI's mark once, the newest one's first.
    expect(text(byClass(r.opener(), "span", "select-value"))).toBe("3 sessions");
    expect(elements(r.opener(), "ProviderIcon").map((i) => i.props.id)).toEqual(["claude-code", "codex"]);
    expect(text(byClass(cli([session("a")]).opener(), "span", "select-value"))).toBe("1 session");
    expect(r.opener()!.props["aria-haspopup"]).toBe("dialog");
    expect(r.dialog().props.open).toBe(false);
    r.opener()!.props.onClick();
    // Opened, the list is asked for again.
    expect(r.refetched()).toBe(1);
});

test("with nothing to import the row is gone, even with sessions already in Cavvy", () => {
    const r = cli([session("here", { cavvyId: "s1" })]);
    expect(r.row()).toBeUndefined();
    // The dialog stays mounted (closed), so an open one survives the list reloading.
    expect(elements(r.tree, "Dialog").map((d) => d.props.open)).toEqual([false]);
    expect(cli([]).row()).toBeUndefined();
});

test("the list has every one to import, newest first, each with its mark, when and how long; none already in Cavvy", async () => {
    const r = cli(
        [
            session("a", { updatedAt: Date.now() - 30 * MIN }),
            session("b", { updatedAt: Date.now() - 6 * MIN, messages: 5, partial: true, recent: true }),
            session("c", { source: "codex", updatedAt: Date.now() - 2 * 60 * MIN, messages: 1 }),
            session("h", { cavvyId: "s9", title: "Already here" }),
        ],
        [source({ more: 1, moreInCavvy: 2 }), source({ source: "codex", name: "Codex", more: 3 })],
    );
    expect(r.dialog().props.title).toBe("Continue from your terminal");
    expect(r.dialog().props.subtitle).toBe("Claude Code and Codex sessions started in cavvy.");
    expect(text(r.dialog().children)).not.toContain("Already here");
    const [b, a, c] = r.items();
    expect([b, a, c].map((i) => text(byClass(i, "span", "cli-title")))).toEqual(["Session b", "Session a", "Session c"]);
    expect(elements(r.items(), "ProviderIcon").map((i) => i.props.id)).toEqual(["claude-code", "claude-code", "codex"]);
    // Whose it is, when and how long: the row's tooltip; a session still open in a terminal says so under its title.
    expect(b!.props.title).toBe("Claude Code · 6m ago · 5+ messages");
    expect(text(byClass(b, "span", "row-sub"))).toBe("Still open in a terminal");
    expect(byClass(b, "span", "row-sub")[0]!.props.title).toBe("Using both at once mixes them.");
    expect(c!.props.title).toBe("Codex · 2h ago · 1 message");
    expect(byClass(c, "span", "row-sub")).toHaveLength(0);
    // What isn't listed is said in the foot, beside Done.
    expect(byClass(r.dialog().props.footer, "span", "dlg-foot-note").map(text)).toEqual(["4 older sessions not shown"]);
    expect([b, a, c].map((i) => text(r.act(i!)))).toEqual(["Import", "Import", "Import"]);
    r.act(a!).props.onClick();
    await Bun.sleep(0);
    expect(r.continued).toEqual(["a"]);
});

test("the tooltip gives a calendar date for an older CLI session", () => {
    const updatedAt = Date.now() - 400 * 86_400_000;
    const list = cli([session("old", { updatedAt })], [source()]);
    expect(list.items()[0]!.props.title).toBe(`Claude Code · ${ago(updatedAt)} · 4 messages`);
});

test("one whose CLI is off goes to Settings → Providers; one turned on there while Home is up imports at once", async () => {
    const r = cli([session("a"), session("b", { source: "codex", updatedAt: Date.now() - 20 * MIN })], [source(), source({ source: "codex", name: "Codex", enabled: false })]);
    const [, b] = r.items();
    expect(text(r.act(b!))).toBe("Turn on in Settings");
    r.act(b!).props.onClick();
    expect(r.tabs).toEqual(["providers"]);
    expect(r.continued).toEqual([]);
    // The providers say it's on now, not the list from before.
    const on = cli([session("b", { source: "codex" })], [source({ source: "codex", name: "Codex", enabled: false })], [{ id: "codex", configured: true }]);
    on.act(on.items()[0]!).props.onClick();
    await Bun.sleep(0);
    expect(on.continued).toEqual(["b"]);
    expect(on.tabs).toEqual([]);
    // Turned off there since the list came: Settings again.
    const gone = cli([session("a")], [source()], [{ id: "claude-code", configured: false }]);
    gone.act(gone.items()[0]!).props.onClick();
    expect(gone.tabs).toEqual(["providers"]);
});

// ---- The card, the prefixes, the placeholder and the cards ------------------------------------------

test("a prefix goes in where the caret is, as typing would: an @ after a word gets a space first", () => {
    const events: string[] = [];
    const inserted: string[] = [];
    let exec = false;
    const doc = { execCommand: (_c: string, _u: boolean, t: string) => (exec && inserted.push(t), exec) };
    const typeIn = componentCode("typeInComposer", { document: doc, lazy: stub }, undefined, "Home") as (root: unknown, text: string) => void;
    const ta = { value: "fix the test", selectionStart: 3, selectionEnd: 3, focused: false, focus() { this.focused = true; }, setSelectionRange(a: number, b: number) { this.selectionStart = a; this.selectionEnd = b; }, dispatchEvent: (e: Event) => void events.push(e.type) };
    const root = { querySelector: (q: string) => (q === "textarea" ? ta : null) };
    typeIn(root, "@");
    expect(ta.value).toBe("fix @ the test");
    expect(ta.selectionStart).toBe(5);
    expect(ta.focused).toBe(true);
    expect(events).toEqual(["input"]);
    ta.value = "";
    ta.selectionStart = ta.selectionEnd = 0;
    typeIn(root, "/");
    expect(ta.value).toBe("/");
    // Where the browser can, it types it (the field's undo has it).
    exec = true;
    ta.value = "see";
    ta.selectionStart = ta.selectionEnd = 3;
    typeIn(root, "@");
    typeIn(root, "!");
    expect(inserted).toEqual([" @", "!"]);
    expect(events).toEqual(["input", "input"]);
});

function home(o: { cwd?: string; needsTrust?: string[]; askTrust?: boolean; models?: unknown[]; providers?: unknown[]; machine?: string; on?: string; none?: boolean; projectsLoaded?: boolean; sessionsLoaded?: boolean; setupOpen?: boolean } = {}) {
    const trusts: unknown[] = [];
    const tabs: string[] = [];
    const cliProps: Record<string, any>[] = [];
    // What the servers code was asked to draw, and where (Servers.tsx: here at once); `again` runs the effects once more,
    // as a place arriving does.
    const mounts: [string, unknown][] = [];
    const unmounted: string[] = [];
    const effects: (() => void)[] = [];
    const cleanups: (() => void)[] = [];
    const part = (name: string) => (el: unknown) => (mounts.push([name, el]), () => void unmounted.push(name));
    // Setting up (Setup.tsx): whether Home keeps it open, and its screen, here at once.
    const Home = componentCode("Home", {
        node, Show, For, createSignal, onCleanup: (f: () => void) => void cleanups.push(f), onMount: stub, React: { Fragment: "Fragment" },
        createResource: () => [() => ({ needsTrust: o.needsTrust ?? [], askTrust: o.askTrust, git: !o.none, branch: o.none ? undefined : "main" }), { refetch: stub }],
        ChevronDown: "ChevronDown", FolderGit2: "FolderGit2", FolderOpen: "FolderOpen", KeyRound: "KeyRound", Plug: "Plug", ShieldAlert: "ShieldAlert", Shield: "Shield", ShieldQuestion: "ShieldQuestion",
        app: { conn: "open", homeCwd: o.cwd === undefined ? "/work/cavvy" : o.cwd || undefined, providers: o.providers ?? [], projects: [], projectsLoaded: o.projectsLoaded ?? true, sessionsLoaded: o.sessionsLoaded ?? true, models: o.models ?? [{ models: [{}] }], modelsLoaded: true, modelsLoading: false },
        Dynamic: tagged("Dynamic"), setupOpen: () => o.setupOpen ?? false,
        setupUi: () => ({ then: (f: (m: { default: string }) => void) => f({ default: "Setup" }) }),
        compareOption, refreshProjects: stub, reportError: stub, rpc: {}, rpcFor: () => ({}), homeOn: () => o.on, homeKey: (path: string, on?: string) => `${on ?? ""}\n${path}`, rememberHomeInspection: stub, homeSettings: () => ({}), trustRequest: () => undefined, chooseProject: stub, homeProjects: () => [],
        noModel: () => (o.models ?? [{ models: [{}] }]).every((g: any) => !g.models.length),
        // No servers here: where a session runs isn't said (the servers code says it, when there are any).
        createEffect: (fn: () => void) => (effects.push(fn), fn()), isElectron: false, motionMs: () => 0, machine: o.machine,
        serversUi: async () => ({ mountWhere: part("mountWhere"), mountConnect: part("mountConnect") }),
        openProject: stub,
        trustAndContinue: async (...args: unknown[]) => void trusts.push(args),
        homeJumped: () => false, inspect: stub, inspectedBefore: () => undefined, forgetInspected: stub,
        requestComposerFocus: stub, setSettingsTab: (t: string) => void tabs.push(t), homeHeld: () => false, setHomeHeld: stub,
        ago: stub, basename: (p: string) => p.split("/").pop(), now: stub, isWindowShown: () => true,
        gitDialog: () => undefined, isNoProject: () => Boolean(o.none), projectLabel: (p: string) => (o.none ? "No project" : p.split("/").pop()), homeProject: () => (o.cwd === undefined ? "/work/cavvy" : o.cwd && projectFolder(o.cwd)), homeMenus: stub, lazy: () => tagged("ProjectMenu"), Suspense: tagged("Suspense"),
        document: { execCommand: () => false },
        CliSessions: (p: Record<string, any>) => (cliProps.push(p), { tag: "CliSessions", props: p, children: [] }),
        Composer: tagged("Composer"), ErrorCards: tagged("ErrorCards"), Menu: tagged("Menu"), ProviderIcon: tagged("ProviderIcon"), WorktreePicker: tagged("WorktreePicker"),
    }) as () => Element;
    const tree = Home();
    // Neither while setting up takes their place.
    const composer = elements(tree, "Composer")[0]!;
    const card = byClass(tree, "section", "home-card")[0]!;
    const again = () => void [...effects].forEach((f) => f());
    const leave = () => void cleanups.splice(0).forEach((f) => f());
    return { tree, card, composer, hints: composer?.props.under, lead: composer?.props.lead, trusts, tabs, cliProps, setup: elements(tree, "Dynamic")[0], mounts, unmounted, again, leave };
}

/** A row of the card: what it's of, and its choice. */
const row = (r: any) => `${text(byClass(r, "span", "home-label"))}: ${text(byClass(r, "button", "home-select"))}`;

test("Home is a card asking what to work on, with the project and its worktree, and the three prefixes under the composer", () => {
    const h = home();
    expect(text(elements(h.card, "h1"))).toBe("What should we work on?");
    expect(elements(h.tree, "Logo")).toHaveLength(0);
    expect(h.composer.props.placeholder).toBe("Describe a task or ask a question");
    expect(h.composer.props.variant).toBe("home");
    const rows = byClass(h.card, "div", "home-row");
    // No servers: where it runs isn't asked.
    expect(rows.map((r) => text(byClass(r, "span", "home-label")))).toEqual(["Project"]);
    const chip = byClass(h.card, "button", "home-select")[0]!;
    expect(text(chip)).toBe("cavvy");
    // The name alone: the whole path is in its tooltip.
    expect(row(rows[0])).toBe("Project: cavvy");
    expect(chip.props.title).toBe("/work/cavvy");
    expect(elements(h.card, "WorktreePicker")[0]!.props).toMatchObject({ cwd: "/work/cavvy", branch: "main" });
    const hints = elements(h.hints, "button");
    expect(hints.map((b) => [text(elements(b, "kbd")), text(b)])).toEqual([["/", "/commands"], ["@", "@files"], ["!", "!shell"]]);
    // Pressing one leaves the caret in the composer.
    let prevented = false;
    hints[0]!.props.onMouseDown({ preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
    // No cards when there's nothing to ask.
    expect(byClass(h.tree, "section", "home-trust")).toHaveLength(0);
    // Its terminal sessions: a row of the card.
    expect(elements(h.card, "CliSessions").map((c) => c.props.cwd)).toEqual(["/work/cavvy"]);
});

test("/ and ! type only into an empty composer, as it is when clicked, whatever filled or cleared it; @ goes anywhere", () => {
    const h = home();
    const ta = { value: "", selectionStart: 0, selectionEnd: 0, focused: 0, focus() { this.focused++; }, setSelectionRange(a: number, b: number) { this.selectionStart = a; this.selectionEnd = b; }, dispatchEvent: stub };
    byClass(byClass(h.tree, "div", "composer-wrap-home"), "div", "composer-col")[0]!.props.ref({ querySelector: (q: string) => (q === "textarea" ? ta : null) });
    const [slash, at, bang] = elements(h.hints, "button");
    // History recalled into the box, with no input event: / and ! only focus it.
    ta.value = "earlier message";
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    slash!.props.onClick();
    bang!.props.onClick();
    expect(ta.value).toBe("earlier message");
    expect(ta.focused).toBe(2);
    at!.props.onClick();
    expect(ta.value).toBe("earlier message @");
    // A send cleared it (no input event either): / types again.
    ta.value = "";
    ta.selectionStart = ta.selectionEnd = 0;
    slash!.props.onClick();
    expect(ta.value).toBe("/");
    // The dimmed state follows every change the composer makes to its text.
    expect(typeof h.composer.props.onText).toBe("function");
    const composer = readFileSync(new URL("../gui/src/components/Composer.tsx", import.meta.url), "utf8");
    expect(composer).toContain("createEffect(() => p.onText?.(text()));");
});

test("with no folder Home asks for one, with no folder or branch rows and no prefixes", () => {
    const h = home({ cwd: "", projectsLoaded: false });
    expect(text(elements(h.tree, "h1"))).toBe("Choose a project to start");
    expect(h.composer.props.placeholder).toBe("Choose a project folder to start");
    expect(text(byClass(h.card, "button", "home-select")[0]!)).toBe("Choose a project");
    expect(byClass(h.card, "div", "home-row")).toHaveLength(1);
    expect(elements(h.hints, "button")).toHaveLength(0);
    expect(elements(h.tree, "CliSessions")).toHaveLength(0);
});

test("with no project Home says so, never its folder: no branch, no terminal sessions, no trust, and no files to mention", () => {
    const h = home({ cwd: "/home/me/cavvy-chats", none: true });
    expect(text(elements(h.card, "h1"))).toBe("What should we work on?");
    const chip = byClass(h.card, "button", "home-select")[0]!;
    expect([text(chip), chip.props.title]).toEqual(["No project", undefined]);
    expect(byClass(h.card, "div", "home-row")).toHaveLength(1);
    for (const tag of ["WorktreePicker", "CliSessions"]) expect(elements(h.tree, tag)).toHaveLength(0);
    expect(byClass(h.tree, "section", "home-trust")).toHaveLength(0);
    expect(h.lead).toBeUndefined();
    expect(elements(h.hints, "button").map((b) => text(b))).toEqual(["/commands", "!shell"]);
    expect(h.composer.props.placeholder).toBe("Describe a task or ask a question");
    // Comparing makes worktrees: why it's off is true here too.
    expect(h.composer.props.compare).toEqual({ available: false, why: "Needs a Git repository" });
});

test("the trust card lists the folder's files and keeps both answers", async () => {
    const h = home({ needsTrust: [".mcp.json", ".claude/settings.json"] });
    const card = byClass(h.tree, "section", "home-trust")[0]!;
    expect(card.props.class).toBe("home-card card-surface card home-trust");
    expect(text(elements(card, "h2"))).toBe("Do you trust this folder?");
    expect(elements(card, "code").map(text)).toEqual([".mcp.json", ".claude/settings.json"]);
    // The answer that goes ahead first, filled; the way out after it.
    const [trust, skip] = elements(byClass(card, "div", "home-trust-actions"), "button");
    expect([text(trust), text(skip)]).toEqual(["Trust this folder", "Open without them"]);
    expect(skip!.props.class).toBe("btn");
    expect(trust!.props.class).toBe("btn btn-primary");
    await skip!.props.onClick();
    await trust!.props.onClick();
    expect(h.trusts).toEqual([["/work/cavvy", false], ["/work/cavvy", true]]);
});

test("on the user's own computer with no model, setting up takes the card's and the composer's place until the user goes on", () => {
    const h = home({ models: [{ models: [] }], providers: [{ id: "claude-code", name: "Claude Code", configured: false, agentCli: { installed: true, plan: "Claude subscription" } }] });
    expect(h.setup!.props.component).toBe("Setup");
    expect(h.card).toBeUndefined();
    expect(h.composer).toBeUndefined();
    // Kept open once it says so (Setup.tsx), with a model too: connecting the first doesn't take it away from a second.
    expect(home({ setupOpen: true }).setup).toBeDefined();
    // With a model and a folder, Home is the card.
    expect(home().setup).toBeUndefined();
});

test("with a model and no folder to start in, setting up takes their place; not before the lists have answered", () => {
    const h = home({ cwd: "", projectsLoaded: true });
    expect(h.setup!.props.component).toBe("Setup");
    expect(h.card).toBeUndefined();
    expect(home({ cwd: "", projectsLoaded: false }).setup).toBeUndefined();
    // Who has used Cavvy is known from both: it's not the first run's welcome for them.
    expect(home({ cwd: "", sessionsLoaded: false }).setup).toBeUndefined();
    expect(home({ models: [{ models: [] }], sessionsLoaded: false }).setup).toBeUndefined();
    // Another machine's folders are its own: Home there keeps its card, and where it runs.
    expect(home({ cwd: "", projectsLoaded: true, on: "box" }).setup).toBeUndefined();
    expect(home({ cwd: "", projectsLoaded: true, machine: "box" }).setup).toBeUndefined();
});

test("in a window on a server with no model the question asks for one, and the servers code puts the ways to connect in a row under it", async () => {
    const h = home({ machine: "box", models: [{ models: [] }] });
    expect(h.setup).toBeUndefined();
    expect(text(elements(h.tree, "h1"))).toBe("Connect a model to start");
    expect(h.composer.props.placeholder).toBe("Describe a task or ask a question");
    // A row in the card, not a card of its own.
    expect(byClass(h.tree, "section", "home-trust")).toHaveLength(0);
    const [row] = byClass(h.card, "div", "home-connect");
    expect(row!.props).toMatchObject({ role: "group", "aria-label": "Connect a model" });
    // Drawn into it once it's there, and taken away with it.
    expect(h.mounts).toEqual([]);
    const el = { row: true };
    row!.props.ref(el);
    await Bun.sleep(0);
    expect(h.mounts).toEqual([["mountConnect", el]]);
    h.leave();
    await Bun.sleep(0);
    expect(h.unmounted).toEqual(["mountConnect"]);
    // With a model, no row; nor on the user's own computer, where setting up is a screen.
    expect(byClass(home({ machine: "box" }).tree, "div", "home-connect")).toHaveLength(0);
    expect(byClass(home({ models: [{ models: [] }] }).tree, "div", "home-connect")).toHaveLength(0);
});

test("the row lists each coding agent there that isn't turned on, by its plan, and the way to a key", async () => {
    const connected: string[] = [];
    const tabs: string[] = [];
    const row = (providers: unknown[]) => {
        const ServerConnect = componentCode("ServerConnect", {
            node, For, createSignal, React: { Fragment: "Fragment" }, KeyRound: "KeyRound", ProviderIcon: tagged("ProviderIcon"), app: { providers },
            reportError: () => {}, windowProviders: {}, providerBusy: () => false,
            connectCli: async (_at: unknown, pr: { id: string }) => (connected.push(pr.id), true), setSettingsTab: (t: string) => void tabs.push(t),
        }) as () => unknown;
        return elements(ServerConnect(), "button");
    };
    const cli = (id: string, plan: string, o: { installed?: boolean; configured?: boolean } = {}) => ({ id, name: id, configured: o.configured ?? false, agentCli: { installed: o.installed ?? true, plan } });
    const [plan, key, ...more] = row([cli("claude-code", "Claude subscription"), cli("codex", "ChatGPT plan", { configured: true }), cli("grok", "Grok plan", { installed: false }), { id: "openai", name: "OpenAI", configured: false }]);
    expect(more).toEqual([]);
    expect(text(plan)).toBe("Claude");
    expect(plan!.props.title).toBe("Use your Claude subscription");
    expect(elements(plan, "ProviderIcon")[0]!.props.id).toBe("claude-code");
    expect(text(key)).toBe("API key");
    await plan!.props.onClick();
    key!.props.onClick();
    expect(connected).toEqual(["claude-code"]);
    expect(tabs).toEqual(["providers"]);
    // No CLI to use: the key is the way.
    expect(row([]).map((b) => text(b))).toEqual(["API key"]);
});

test("a folder with nothing to protect, not yet trusted, is asked about in a row at the top of the composer, by name: trusting it turns on checking edits", async () => {
    const bar = (h: ReturnType<typeof home>) => (h.lead ? byClass(h.lead, "div", "crow-trust")[0] ?? (String(h.lead.props?.class).includes("crow-trust") ? h.lead : undefined) : undefined);
    const h = home({ askTrust: true });
    expect(byClass(h.tree, "section", "home-trust")).toEqual([]);
    const row = bar(h)!;
    expect(row.props["aria-label"]).toBe("Trust this folder");
    expect(text(row)).toContain("Trust cavvy?");
    const [later, trust] = elements(row, "button");
    expect([text(later), text(trust)]).toEqual(["Not now", "Trust"]);
    // Not in the card, where the folder and its branch are.
    expect(text(h.card)).not.toContain("Trust");
    later!.props.onClick();
    trust!.props.onClick();
    expect(h.trusts).toEqual([["/work/cavvy", false], ["/work/cavvy", true]]);
    // Trusted, or never asked: nothing.
    expect(bar(home())).toBeUndefined();
    // No model yet: connecting one comes first.
    expect(bar(home({ machine: "box", askTrust: true, models: [{ models: [] }] }))).toBeUndefined();
    // Settings that can run commands are asked about by name, in the card: not in the composer as well.
    const settings = home({ askTrust: true, needsTrust: [".mcp.json"] });
    expect(byClass(settings.tree, "section", "home-trust").length).toBe(1);
    expect(bar(settings)).toBeUndefined();
});

test("Home shows the error cards over the composer, where a session has them", () => {
    const source = readFileSync(new URL("../gui/src/components/Home.tsx", import.meta.url), "utf8");
    const at = source.indexOf('<ErrorCards place="home" />');
    expect(at).toBeGreaterThan(source.indexOf('<div class="composer-wrap composer-wrap-home"'));
    expect(at).toBeLessThan(source.indexOf("<Composer"));
});

// ---- The worktree picker ----------------------------------------------------------------------------

function picker(cwd: string, listed: { path: string; on?: string; worktrees: unknown[] } | undefined, loading: boolean, on?: string, own: { offered?: boolean; chosen?: boolean; making?: boolean; base?: string; branch?: string; start?: string; unknown?: boolean } = {}) {
    const opened: string[] = [];
    const starts: unknown[] = [];
    const homeKey = (path: string, on?: string) => `${on ?? ""}\n${path}`;
    const WorktreePicker = componentCode("WorktreePicker", {
        node, Show, For, React: { Fragment: "Fragment" }, Suspense: tagged("Suspense"), createMemo: (f: (was: unknown) => unknown, was: unknown) => () => f(was),
        // Drawn as it is once its menu has been opened.
        createSignal: (v: unknown) => (v === false ? [() => true, stub] : createSignal(v)),
        createResource: () => [Object.assign(() => listed, { loading }), { refetch: stub }],
        ChevronDown: "ChevronDown", FolderGit2: "FolderGit2", GitBranch: "GitBranch",
        app: { conn: "open", sessions: [], archived: [] }, homeOn: () => on, rpcFor: () => ({}), openGit: stub, machine: undefined,
        homeKey, homeInspected: () => (own.unknown ? undefined : { key: homeKey(cwd, on) }), startPicked: () => own.start, pickStart: (...s: unknown[]) => void starts.push(s), branchName, usualStart, homeMaking: () => Boolean(own.making), homeOwnOffered: () => Boolean(own.offered), homeOwnWorktree: () => Boolean(own.offered && own.chosen), setHomeDirect: stub,
        openProject: async (path: string) => void opened.push(path),
        requestComposerFocus: stub, basename: (p: string) => p.split("/").pop(),
        // The dialogs and the menu are fetched when first wanted (lazy): each stands in as the name its loader picks.
        lazy: (load: () => Promise<unknown>) => tagged(/default: m\.(\w+)/.exec(String(load))?.[1] ?? "Lazy"),
    }) as (p: { cwd: string; branch?: string; base?: string }) => Element;
    const tree = WorktreePicker({ cwd, branch: "branch" in own ? own.branch : "main", base: "base" in own ? own.base : "" });
    return { tree, opened, starts, menu: elements(tree, "WorktreeMenu")[0]!.props, startMenu: elements(tree, "StartMenu")[0]!.props };
}

test("the worktree picker never offers another project's worktrees while this one's load", () => {
    const a = { path: "/work/a", worktrees: [{ path: "/work/a", branch: "main", main: true, current: true, exists: true }, { path: "/work/a-wt", branch: "fix", managed: true, exists: true }] };
    // Switched from A to B, B's listing not back yet: loading, nothing of A's to pick or branch from.
    expect(picker("/work/b", a, true).menu.worktrees).toBeUndefined();
    // This folder's own, kept while it lists them again: still there.
    expect(picker("/work/a", a, true).menu.worktrees).toEqual(a.worktrees);
    // Home moved to the same path on another machine, its listing not back yet: nothing of this computer's folder.
    expect(picker("/work/a", a, true, "box").menu.worktrees).toBeUndefined();
    expect(picker("/work/a", { ...a, on: "box" }, true, "box").menu.worktrees).toEqual(a.worktrees);
});

test("where its server offers it, the picker's default is a new branch in a worktree of its own; the folder itself is the other choice", () => {
    const listed = { path: "/work/a", worktrees: [{ path: "/work/a", branch: "main", main: true, current: true, exists: true }] };
    const choice = (o: Parameters<typeof picker>[4]) => {
        const { tree, menu } = picker("/work/a", listed, false, undefined, o);
        return { rows: byClass(tree, "div", "home-row").map(row), offered: menu.offered, own: menu.own };
    };
    expect(choice({ offered: true, chosen: true })).toEqual({ rows: ["Branch: Own worktree", "Starts from: main"], offered: true, own: true });
    expect(choice({ offered: true, chosen: true, making: true }).rows[0]).toBe("Branch: Making a worktree…");
    // Set to start from the remote's branch: that one, not the folder's.
    expect(choice({ offered: true, chosen: true, base: "origin/main" }).rows[1]).toBe("Starts from: origin/main");
    // On no branch: the commit it's at.
    const loose = { path: "/work/a", worktrees: [{ path: "/work/a", main: true, current: true, exists: true, head: "2d73c1abb" }] };
    expect(row(byClass(picker("/work/a", loose, false, undefined, { offered: true, chosen: true, branch: undefined }).tree, "div", "home-row")[1])).toBe("Starts from: 2d73c1a");
    // A server too old to say which, or to start from another: not offered.
    expect(choice({ offered: true, chosen: true, base: undefined }).rows).toEqual(["Branch: Own worktree"]);
    // The folder picked to work in as it is: nothing to start from.
    expect(choice({ offered: true })).toEqual({ rows: ["Branch: main"], offered: true, own: false });
    // An older server doesn't offer it: the folder, as before.
    expect(choice({})).toEqual({ rows: ["Branch: main"], offered: false, own: false });
    // Home just moved to this folder, its server not heard yet: no row comes and goes meanwhile.
    expect(choice({ offered: true, chosen: true, unknown: true }).own).toBe(false);
});

test("the branch a worktree of its own starts from is picked in the card, by its full name; the usual one is no pick at all", () => {
    const own = { offered: true, chosen: true };
    const p = picker("/work/a", undefined, false, undefined, { ...own, start: "refs/heads/release/2" });
    expect(byClass(p.tree, "div", "home-row").map(row)).toEqual(["Branch: Own worktree", "Starts from: release/2"]);
    expect(p.startMenu.value).toBe("refs/heads/release/2");
    expect(p.startMenu.usual).toEqual({ name: "main", note: "Current branch", is: "refs/heads/main" });
    p.startMenu.onPick("refs/remotes/origin/main");
    p.startMenu.onPick(undefined);
    expect(p.starts).toEqual([["/work/a", undefined, "refs/remotes/origin/main"], ["/work/a", undefined, undefined]]);
    expect(picker("/work/a", undefined, false, undefined, { ...own, base: "origin/main" }).startMenu.usual).toEqual({ name: "origin/main", note: "Default", is: "refs/remotes/origin/main" });
});

test("a detached checkout names the current worktree or shows its short commit", () => {
    const own = { offered: true, chosen: true, branch: undefined };
    const path = "/work/example";
    const checkout = { path, current: true, exists: true, head: "123abc456def" };
    for (const [main, name] of [[false, "example"], [true, "123abc4"]] as const) {
        const p = picker(path, { path, worktrees: [{ ...checkout, main }] }, false, undefined, own);
        expect(p.startMenu.usual).toEqual({ name, note: "Current commit" });
    }
    expect(usualStart()).toEqual({ name: "Current commit", note: "" });
    expect(usualStart("upstream/main", "local")).toEqual({ name: "upstream/main", note: "Default", is: "refs/remotes/upstream/main" });
});

// ---- The limit pill ---------------------------------------------------------------------------------

const limits = (windows: PlanLimits["windows"], o: Partial<PlanLimits> = {}): PlanLimits => ({ at: Date.now(), windows, ...o }) as PlanLimits;

test("the limit for Home's pill and the account's badge: the fullest window from 80%, or the reached one that lifts last", () => {
    const at = (l: PlanLimits) => nearLimit(meterOf(l, Date.now()));
    expect(nearLimit(undefined)).toBeUndefined();
    expect(at(limits([{ label: "5-hour", usedPercent: 79 }, { label: "Weekly", usedPercent: 40 }]))).toBeUndefined();
    expect(at(limits([{ label: "5-hour", usedPercent: 80 }]))).toEqual({ pct: 80, reached: false, window: "5-hour" });
    expect(at(limits([{ label: "5-hour", usedPercent: 62 }, { label: "Weekly", usedPercent: 94 }]))).toEqual({ pct: 94, reached: false, window: "weekly" });
    expect(at(limits([{ label: "GPT-5 5-hour", usedPercent: 91 }]))).toEqual({ pct: 91, reached: false, window: "GPT-5 5-hour" });
    expect(at(limits([{ label: "5-hour", usedPercent: 97 }, { label: "Weekly Opus", reached: true }]))).toEqual({ pct: 100, reached: true, window: "weekly Opus" });
    // At its limit at 97% (Claude Code said rejected): full, as the rail's card says, not 97%.
    expect(at(limits([{ label: "5-hour", usedPercent: 97, reached: true }]))).toEqual({ pct: 100, reached: true, window: "5-hour" });
    // Said to be allowed at 100% (allowed_warning): its share, not a reached limit, in the pill and the picker's badge.
    const allowed = at(limits([{ label: "5-hour", usedPercent: 100, reached: false }]))!;
    expect(allowed).toEqual({ pct: 100, reached: false, window: "5-hour" });
    expect([limitBadge(allowed, false), limitBadge(allowed, true)]).toEqual(["100%", "100% used"]);
    const rejected = at(limits([{ label: "5-hour", usedPercent: 97, reached: true }]))!;
    expect([limitBadge(rejected, false), limitBadge(rejected, true)]).toEqual(["limit", "Limit reached"]);
    expect(at(limits([], { reached: true }))).toEqual({ pct: 100, reached: true, window: undefined });
    // A plain rate-limit stop with no window reached is the plan's limit, not whichever window is fullest.
    expect(at(limits([{ label: "5-hour", usedPercent: 40 }], { reached: true }))).toStrictEqual({ pct: 100, reached: true });
    expect(at(limits([{ label: "5-hour" }, { label: "Weekly", usedPercent: 95 }], { reached: true }))).toStrictEqual({ pct: 100, reached: true });
    // A model's limit (Fable's) counts on Home only for a model it covers, reached or not; never for the account's badge.
    const fable = limits([{ label: "Weekly", usedPercent: 40 }, { label: "Weekly Fable", usedPercent: 100, reached: true, scope: "fable" } as any], { reached: false });
    // Reached for a Fable model: its limit, though not the plan's.
    expect(nearLimit(meterOf(fable, Date.now()), { id: "fable" })).toMatchObject({ pct: 100, reached: true, window: "weekly Fable", scope: "fable" });
    expect(nearLimit(meterOf(fable, Date.now()), { id: "opus" })).toBeUndefined();
    expect(nearLimit(meterOf(fable, Date.now()))).toBeUndefined();
    const near = limits([{ label: "Weekly", usedPercent: 40 }, { label: "Weekly Fable", usedPercent: 86, scope: "fable" } as any]);
    expect(nearLimit(meterOf(near, Date.now()), { id: "opus" })).toBeUndefined();
    expect(nearLimit(meterOf(near, Date.now()))).toBeUndefined();
    expect(nearLimit(meterOf(near, Date.now()), { id: "fable" })).toMatchObject({ pct: 86, window: "weekly Fable" });
    // The plan's limit reached comes first, with its own lift time, over Fable's earlier reset.
    const both = limits([{ label: "Weekly", usedPercent: 100, reached: true, resetsAt: Date.now() + 3 * 86_400_000 }, { label: "Weekly Fable", usedPercent: 100, reached: true, scope: "fable", resetsAt: Date.now() + 86_400_000 } as any], { reached: true, resetsAt: Date.now() + 3 * 86_400_000 });
    const m = meterOf(both, Date.now())!;
    expect(nearLimit(m, { id: "fable" })).toMatchObject({ pct: 100, reached: true, window: "weekly", resets: m.resets });
    // An alias the CLI hasn't served yet may be Fable: counted.
    expect(nearLimit(meterOf(near, Date.now()), { id: "default" })).toMatchObject({ pct: 86 });
    // A window that has reset since the report doesn't count, however full it was.
    const lapsed = limits([{ label: "5-hour", usedPercent: 95, resetsAt: Date.now() - 60_000 }, { label: "Weekly", usedPercent: 40 }]);
    expect(nearLimit(meterOf(lapsed, Date.now()))).toBeUndefined();
});

function meter(home: boolean, used?: number, sessionId?: string, o: { windows?: PlanLimits["windows"]; model?: { id: string; resolvedModel?: string; resolvedFor?: string }; served?: Record<string, string> } = {}) {
    const provider = "claude-code";
    // Noon today: a reset 106 minutes on is the same day whenever the test runs (late in the evening it wouldn't be).
    const noon = new Date().setHours(12, 0, 0, 0);
    const planLimitKey = (p: string, a = "default") => JSON.stringify([p, a]);
    const ComposerMeter = componentCode("ComposerMeter", {
        node, Show, For, createSignal, React: { Fragment: "Fragment" },
        createEffect: stub, createMemo: (f: () => unknown) => f, createUniqueId: () => "u", on: stub, onCleanup: stub,
        baseCli, planLimitKey,
        app: { providers: [{ id: provider, name: "Claude Code", agentCli: { plan: "Claude subscription" } }], limits: {}, settings: {} },
        handleFor: () => (sessionId ? { view: { state: { model: { provider }, cost: 0, tokensIn: 0, tokensOut: 0 } } } : undefined),
        awayMachine: () => undefined, reportError: stub, rpc: {}, rpcFor: () => ({}), toast: stub,
        providersFor: () => [{ id: provider, name: "Claude Code", agentCli: { plan: "Claude subscription" } }], limitsFor: () => (o.windows ? { [planLimitKey(provider)]: limits(o.windows) } : used === undefined ? {} : { [planLimitKey(provider)]: limits([{ label: "5-hour", usedPercent: used, resetsAt: noon + 106 * 60_000 }]) }),
        contextCardOpen: () => false, setContextCardOpen: stub, setSettingsTab: stub, usePane: () => ({ focused: () => true, parked: () => false, split: () => false, rightmost: () => true, share: () => 1, wasFocused: () => true }),
        now: () => noon, limitAlternatives, limitFor, limitName, meterOf, nearLimit, planTitle, windowLine, resolvedOn, servedFor: () => o.served ?? {},
        contextView: () => ({ pct: 0.3, line: "30k of 100k" }),
        cost: () => "$0", tokens: () => "0",
        Gauge: "Gauge", Shrink: "Shrink", Ring: "Ring", Popover: tagged("Popover"),
    }) as (p: { provider?: string; sessionId?: string; home?: boolean; model?: { id: string; resolvedModel?: string; resolvedFor?: string } }) => unknown;
    const tree = ComposerMeter({ provider, sessionId, home, model: o.model });
    return { tree, trigger: home ? elements(tree, "span").find((s) => String(s.props.class).startsWith("meter meter-static")) : elements(tree, "button")[0] };
}

test("Home shows only the limit pill, as status with no card; a session has its context in words", () => {
    // A new session has no context: below 80% Home shows nothing there.
    expect(meter(true, 60).trigger).toBeUndefined();
    const pill = meter(true, 94);
    expect(pill.trigger!.props.class).toStartWith("meter meter-static");
    expect(elements(pill.trigger, "Ring")).toHaveLength(0);
    // Words alone: no gauge.
    expect(elements(pill.trigger, "Gauge")).toHaveLength(0);
    expect(text(pill.trigger)).toBe("94% of 5-hour limit");
    expect(pill.trigger!.props["data-tone"]).toBe("red");
    // Its label says what the pill shows, no more.
    expect(pill.trigger!.props["aria-label"]).toMatch(/^Claude Code: 94% of 5-hour limit, resets /);
    // Home has no session: nothing to compact or switch, so no card to open; when it resets is the tooltip.
    expect(pill.trigger!.props.role).toBe("status");
    expect(pill.trigger!.props.title).toMatch(/^Resets \d{1,2}:\d\d [AP]M$/);
    expect(meter(true, 100).trigger!.props.title).toMatch(/^Resets \d{1,2}:\d\d [AP]M, in 1h 4[56]m$/);
    // At the limit, it names the limit that stops the chosen model.
    expect(text(meter(true, 100).trigger)).toBe("5-hour limit reached");
    expect(meter(true, 100).trigger!.props["aria-label"]).toMatch(/^Claude Code: 5-hour limit reached, resets /);
    expect(elements(pill.tree, "button")).toHaveLength(0);
    expect(elements(pill.tree, "Popover")).toHaveLength(0);
    // A session's composer: the context in words, at any plan usage (no ring, no pill).
    const words = meter(false, 94, "s1");
    expect(words.trigger!.props.class).toStartWith("meter");
    expect(elements(words.trigger, "Gauge")).toHaveLength(0);
    expect(text(words.trigger)).toMatch(/context$|^Context$/);
    expect(text(meter(false, 10, "s1").trigger)).toMatch(/context$|^Context$/);
});

test("Home's pill for the chosen model: a model's limit reached only for a model it covers, said as that limit", () => {
    const later = Date.now() + 2 * 86_400_000;
    const windows = [{ id: "seven_day", label: "Weekly", usedPercent: 40, resetsAt: later }, { id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 97, reached: true, scope: "fable", resetsAt: later }] as PlanLimits["windows"];
    const fable = meter(true, undefined, undefined, { windows, model: { id: "fable" } });
    expect(text(fable.trigger)).toBe("Fable limit reached");
    expect(fable.trigger!.props["aria-label"]).toMatch(/^Claude Code: Fable limit reached, resets /);
    const credited = windows.map((w) => ({ ...w, credits: true }));
    expect(text(meter(true, undefined, undefined, { windows: credited, model: { id: "fable" } }).trigger)).toBe("Using credits");
    expect(meter(true, undefined, undefined, { windows: credited, model: { id: "opus" } }).trigger).toBeUndefined();
    // Opus: Fable's says nothing; the week at 40% neither.
    expect(meter(true, undefined, undefined, { windows, model: { id: "opus" } }).trigger).toBeUndefined();
    // Said to be allowed at 100% (allowed_warning): a share, not a limit reached.
    const allowed = meter(true, undefined, undefined, { windows: [{ id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 100, reached: false, scope: "fable", resetsAt: later }] as PlanLimits["windows"], model: { id: "fable" } });
    expect(text(allowed.trigger)).toBe("100% of weekly Fable limit");
});

test("a configured model not in the list yet still counts for its model limits", () => {
    expect(refModel("claude-code:claude-fable-2")).toEqual({ id: "claude-fable-2" });
    expect(refModel("mock:a:b")).toEqual({ id: "a:b" });
    expect(refModel("nocolon")).toBeUndefined();
    expect(refModel(undefined)).toBeUndefined();
});

test("Home's pill for an alias: by what it's known to stand for on the account, never guessed", () => {
    const later = Date.now() + 2 * 86_400_000;
    const windows = [{ id: "seven_day", label: "Weekly", usedPercent: 40, resetsAt: later }, { id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 100, reached: true, scope: "fable", resetsAt: later }] as PlanLimits["windows"];
    // Default, listed by Claude Code as Opus for this account: Fable's limit isn't its.
    expect(meter(true, undefined, undefined, { windows, model: { id: "default", resolvedModel: "claude-opus-5-5", resolvedFor: "default" } }).trigger).toBeUndefined();
    // Or last served as Opus on this account.
    expect(meter(true, undefined, undefined, { windows, model: { id: "default" }, served: { [servedKey("claude-code", "default", "default")]: "claude-opus-5-5" } }).trigger).toBeUndefined();
    // Listed for another account only: not known for this one, so it may be Fable's: it warns.
    expect(text(meter(true, undefined, undefined, { windows, model: { id: "default", resolvedModel: "claude-opus-5-5", resolvedFor: "work" } }).trigger)).toBe("Fable limit reached");
    expect(text(meter(true, undefined, undefined, { windows, model: { id: "default" } }).trigger)).toBe("Fable limit reached");
    // Fable chosen: its limit.
    expect(text(meter(true, undefined, undefined, { windows, model: { id: "fable" } }).trigger)).toBe("Fable limit reached");
});

test("what an alias stands for: last served on the account first, else as listed for that account", () => {
    const m = { provider: "claude-code", id: "default", resolvedModel: "claude-opus-5-5", resolvedFor: "default" };
    expect(resolvedOn(m, "default", {})).toBe("claude-opus-5-5");
    expect(resolvedOn(m, "work", {})).toBeUndefined();
    expect(resolvedOn(m, "default", { [servedKey("claude-code", "default", "default")]: "claude-fable-1" })).toBe("claude-fable-1");
});
