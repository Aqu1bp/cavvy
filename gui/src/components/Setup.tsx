// Setting up, where a new session's card and message box would be: while this computer has no model, the agents it
// could use (each CLI, asked whether it's signed in) with a sign-in or an install where one is missing, and an API key;
// then, with no project yet, the folders the user's Claude Code and Codex history names. The first time, with nothing of
// the user's in Cavvy, it's the whole window: a night sky (SetupSky.tsx) that each connected agent leaves its trail in,
// and the steps on a sheet over it. Loaded when it's first needed, not with the window.

import { createEffect, createResource, createSignal, For, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { ArrowRight, Check, ExternalLink, Folder, FolderDown, FolderOpen, KeyRound, SquarePen } from "lucide-solid";
import type { ProviderInfo } from "@shared/protocol";
import { app, noModel, reportError, rpc, serversUi } from "../state/app";
import { chooseProject, openProject } from "../state/actions";
import { homeMenus, openNoProject } from "./WorktreePicker";
import { activeTheme, prefs } from "../state/prefs";
import { setSettingsTab, setSetupOpen, setupOpen, setWelcome, terminalActions } from "../state/ui";
import { accountOf, setupKey, checkCli, cliProviders, clis, connectWanted, install, keepFirstFolder, loginEnded, ready, setWanted, signIn, signInAct, tilesUp, wanted } from "../state/setup";
import { ago, tildify } from "../lib/format";
import { isElectron, openExternal } from "../lib/platform";
import { now } from "../lib/clock";
import { ProviderIcon } from "./ui/ProviderIcon";
import { CopyButton } from "./ui/bits";
import { SetupSky, type SkyAgent } from "./SetupSky";
import "../styles/setup.css";

const planLabel = (plan?: string) => (plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : undefined);

/** Turned on already, and still signed in. */
const connected = (pr: ProviderInfo) => Boolean(pr.configured && accountOf(pr)?.signedIn !== false);
const installing = (pr: ProviderInfo) => !pr.agentCli!.installed && Boolean(pr.agentCli!.installing || clis[pr.id]?.busy === "install");
const signingIn = (pr: ProviderInfo) => {
    const s = clis[pr.id];
    return Boolean(s?.busy === "signin" || (s?.signIn && !s.signIn.ended && !s.signIn.expired));
};
/** Keys already saved. */
const keyed = () => app.providers.filter((pr) => !pr.agentCli && !pr.search && !pr.local && pr.requiresKey && pr.configured);

/** What the sky shows of each: its whole trail once it's to be used, the start of one while it's on its way. */
const skyAgents = (): SkyAgent[] => [
    ...cliProviders().map((pr) => ({ id: pr.id, name: pr.name, level: connected(pr) || wanted(pr) ? 1 : signingIn(pr) || installing(pr) ? 0.3 : 0 })),
    ...keyed().map((pr) => ({ id: pr.id, name: pr.name, level: 1 })),
];

/**
 * One way to get models: its mark, its name and how it stands, and at its corner what a click does. The whole tile is
 * the button (`press`); what's in `at` or `sub` that takes a click of its own lies over it.
 */
function Tile(p: { icon: JSX.Element; name: string; sub: JSX.Element; at?: JSX.Element; bad?: boolean; on?: boolean; label?: string; press?: () => void; disabled?: boolean; pressed?: boolean; children?: JSX.Element }) {
    return (
        <div class="setup-tile" role="group" aria-label={p.name} data-on={p.on ? "" : undefined} data-press={p.press ? "" : undefined}>
            <Show when={p.press}>
                <button type="button" class="setup-tile-hit" aria-label={p.label} aria-pressed={p.pressed} disabled={p.disabled} onClick={() => p.press!()} />
            </Show>
            <div class="setup-tile-top">
                {p.icon}
                <span class="setup-tile-at">{p.at}</span>
            </div>
            <Show
                when={p.children}
                fallback={
                    <>
                        <span class="setup-tile-name">{p.name}</span>
                        <span class="setup-tile-sub" classList={{ "setup-bad": p.bad, selectable: p.bad }} role={p.bad ? "alert" : undefined}>
                            {p.sub}
                        </span>
                    </>
                }
            >
                {p.children}
            </Show>
        </div>
    );
}

const Tick = (p: { on: boolean }) => (
    <span class="setup-tick" data-on={p.on ? "" : undefined} aria-hidden="true">
        <Show when={p.on}>
            <Check size={12} stroke-width={3} />
        </Show>
    </span>
);

function CliTile(p: { pr: ProviderInfo; busy: boolean }) {
    const st = () => clis[p.pr.id] ?? {};
    const cli = () => p.pr.agentCli!;
    const view = () => st().signIn;
    const icon = <ProviderIcon id={p.pr.id} name={p.pr.name} size={26} class="setup-tile-icon" />;
    const who = () => {
        const a = accountOf(p.pr);
        return a?.free ? "Free models" : a?.apiKey ? "Billed to an API key" : [planLabel(a?.plan), a?.email].filter(Boolean).join(" · ") || "Signed in";
    };
    const act = (action: "later" | "retry") => void signInAct(p.pr.id, { action });
    const open = () => view()?.url && void openExternal(view()!.url!);
    const [code, setCode] = createSignal("");
    const cancel = (
        <button type="button" class="btn btn-sm btn-ghost" onClick={() => act("later")}>
            Cancel
        </button>
    );
    const page = (text: string) => (
        <button type="button" class="setup-page" onClick={open}>
            {text} <ExternalLink size={11} />
        </button>
    );
    const installError = () => st().error ?? cli().installError;
    /** A tile with one thing to do: what it is stands at its corner. */
    const todo = (o: { word: string; label: string; sub: JSX.Element; bad?: boolean; run: () => void }) => (
        <Tile icon={icon} name={p.pr.name} sub={o.sub} bad={o.bad} label={o.label} press={o.run} disabled={p.busy} at={<span class="setup-do">{o.word}</span>} />
    );
    return (
        <Switch>
            {/* The sign-in command gave up: the CLI's own words, and starting over. */}
            <Match when={view()?.ended || view()?.expired}>
                {todo({ word: view()?.expired ? "New code" : "Try again", label: `Sign in to ${p.pr.name} again`, sub: view()?.expired ? "That code expired" : view()?.error, bad: true, run: () => act("retry") })}
            </Match>
            <Match when={view()?.step === "code"}>
                <Tile
                    icon={icon}
                    name={p.pr.name}
                    at={cancel}
                    sub={
                        <span class="setup-code">
                            <code class="mono selectable">{view()!.code}</code>
                            <CopyButton text={() => view()?.code ?? ""} label="Copy code" class="icon-btn-sm" />
                            {page("Open page")}
                        </span>
                    }
                />
            </Match>
            <Match when={view()?.step === "paste"}>
                <Tile icon={icon} name={p.pr.name} sub="" at={<>{page("Open page")}{cancel}</>}>
                    <form
                        class="setup-field"
                        onSubmit={(e) => {
                            e.preventDefault();
                            if (code().trim()) void signInAct(p.pr.id, { action: "submit", value: code().trim() }).then(() => setCode(""));
                        }}
                    >
                        <input class="input mono" ref={(el) => queueMicrotask(() => el.focus())} aria-label={`Code from the ${p.pr.name} page`} placeholder="Paste the code" autocomplete="off" spellcheck={false} disabled={view()!.busy} value={code()} onInput={(e) => setCode(e.currentTarget.value)} />
                        <button type="submit" class="btn btn-primary setup-go" aria-label="Submit the code" disabled={!code().trim() || view()!.busy}>
                            <ArrowRight size={14} />
                        </button>
                    </form>
                    <Show when={view()!.error}>
                        <span class="setup-tile-sub setup-bad selectable" role="alert">{view()!.error}</span>
                    </Show>
                </Tile>
            </Match>
            {/* Its page is open in the browser (or about to be): the tile waits, and turns on by itself once it's signed in. */}
            <Match when={view()}>
                <Tile icon={icon} name={p.pr.name} at={cancel} sub={<Show when={view()!.url && !view()!.busy} fallback="Opening your browser…">{page("Finish in your browser")}</Show>} />
            </Match>
            <Match when={st().busy === "signin"}>
                <Tile icon={icon} name={p.pr.name} sub="Opening your browser…" />
            </Match>
            <Match when={installing(p.pr)}>
                <Tile icon={icon} name={p.pr.name} sub="Installing…" />
            </Match>
            <Match when={!cli().installed}>
                <Show
                    when={cli().installable}
                    fallback={<Show when={p.pr.keyUrl} fallback={<Tile icon={icon} name={p.pr.name} sub="Not installed" />}>{(url) => todo({ word: "Get it", label: `Get ${p.pr.name}: opens its page`, sub: "Not installed", run: () => void openExternal(url()) })}</Show>}
                >
                    {todo({ word: installError() ? "Try again" : "Install", label: `Install ${p.pr.name}`, sub: installError() ?? "Not installed", bad: Boolean(installError()), run: () => void install(p.pr) })}
                </Show>
            </Match>
            <Match when={st().checking && !st().account && !p.pr.configured}>
                <Tile icon={icon} name={p.pr.name} sub="Checking…" />
            </Match>
            <Match when={connected(p.pr) || ready(p.pr)}>
                <Tile
                    icon={icon}
                    name={p.pr.name}
                    sub={st().error ?? <span title={who()}>{who()}</span>}
                    bad={Boolean(st().error)}
                    on={connected(p.pr) || wanted(p.pr)}
                    pressed={connected(p.pr) || wanted(p.pr)}
                    label={`Use ${p.pr.name}`}
                    disabled={p.busy}
                    // Turning off one that's on deletes its settings with it: that's done in Settings.
                    press={connected(p.pr) ? undefined : () => setWanted(p.pr.id, !wanted(p.pr))}
                    at={
                        <>
                            <Show when={accountOf(p.pr)?.free}>
                                <button type="button" class="btn btn-sm btn-ghost" disabled={p.busy} aria-label={`Sign in to ${p.pr.name}`} onClick={() => void signIn(p.pr)}>
                                    Sign in
                                </button>
                            </Show>
                            <Tick on={connected(p.pr) || wanted(p.pr)} />
                        </>
                    }
                />
            </Match>
            <Match when={true}>{todo({ word: st().error ? "Try again" : "Sign in", label: `Sign in to ${p.pr.name}`, sub: st().error ?? "Not signed in", bad: Boolean(st().error), run: () => void signIn(p.pr) })}</Match>
        </Switch>
    );
}

/** A pasted API key: its provider is told from the key itself. */
function KeyTile() {
    const [open, setOpen] = createSignal(false);
    const [error, setError] = createSignal<string>();
    /** The key doesn't say whose it is: that's chosen in Settings, where each provider has a field of its own. */
    const [whose, setWhose] = createSignal(false);
    const clear = () => { setError(undefined); setWhose(false); };
    const { value: key, edit: setKey, busy, save: submit } = setupKey(
        () => { clear(); setOpen(false); },
        (e) => {
            setWhose((e as { code?: string }).code === "ambiguous");
            setError(whose() ? "Couldn't tell whose key this is." : e instanceof Error ? e.message : String(e));
        },
    );
    const save = () => { clear(); return submit(); };
    const close = () => {
        if (busy()) return;
        setOpen(false);
        setKey("");
        clear();
    };
    const icon = <KeyRound size={22} class="setup-tile-icon setup-tile-key" />;
    return (
        <Show when={open()} fallback={<Tile icon={icon} name="API key" sub="Anthropic, OpenAI, Gemini…" label="Add an API key" press={() => setOpen(true)} at={<span class="setup-do">Add</span>} />}>
            <Tile icon={icon} name="API key" sub="" at={<button type="button" class="btn btn-sm btn-ghost" disabled={busy()} onClick={close}>Cancel</button>}>
                <form
                    class="setup-field"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void save();
                    }}
                    onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), close())}
                >
                    <input class="input mono" type="password" ref={(el) => queueMicrotask(() => el.focus())} aria-label="API key" placeholder="Paste a key" autocomplete="off" readOnly={busy()} value={key()} onInput={(e) => (setKey(e.currentTarget.value), clear())} />
                    <button type="submit" class="btn btn-primary setup-go" aria-label="Add the key" disabled={!key().trim() || busy()}>
                        <ArrowRight size={14} />
                    </button>
                </form>
                <Show when={error()}>
                    <span class="setup-tile-sub setup-bad selectable" role="alert">
                        {error()}{" "}
                        <Show when={whose()}>
                            <button type="button" class="setup-page" onClick={() => setSettingsTab("providers")}>
                                Choose its provider
                            </button>
                        </Show>
                    </span>
                </Show>
            </Tile>
        </Show>
    );
}

/** Working on a server needs nothing set up here: the machines, and adding one, as Home's card has them. */
const OnServer = () => (
    <Show when={isElectron || app.hello?.servers}>
        <button
            type="button"
            class="setup-quiet"
            aria-haspopup="menu"
            onClick={(e) => {
                const at = e.currentTarget;
                void serversUi().then((m) => m.openMachines(at), reportError);
            }}
        >
            Use a server
        </button>
    </Show>
);

function Models(p: { first: boolean; onDone: () => void }) {
    // Shown until the user goes on, not until the first model is connected: there may be a second to connect.
    setSetupOpen(true);
    // Each installed CLI is asked once how it stands; one installed from here, as it lands.
    const asked = new Set<string>();
    createEffect(() => {
        for (const pr of cliProviders()) {
            if (!pr.agentCli!.installed || asked.has(pr.id)) continue;
            asked.add(pr.id);
            void checkCli(pr.id);
        }
    });
    terminalActions.loginEnded = loginEnded;
    onCleanup(() => delete terminalActions.loginEnded);
    onCleanup(tilesUp());
    const [busy, setBusy] = createSignal(false);
    const [problem, setProblem] = createSignal<string>();
    const canContinue = () => !noModel() || cliProviders().some(wanted);
    const go = async () => {
        if (busy() || !canContinue()) return;
        setBusy(true);
        setProblem(undefined);
        try {
            const ok = await connectWanted();
            // One that failed says why on its tile, and is no longer wanted: going on again goes on without it.
            if (!ok) return;
            if (!noModel()) p.onDone();
            else setProblem("Connected, but it listed no models.");
        } finally {
            setBusy(false);
        }
    };
    let next: HTMLButtonElement | undefined;
    // Enter goes on, while the keyboard is nowhere (not in the key's field or on a button) and this is what's on
    // screen (not under Settings or a dialog).
    onMount(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "Enter" || document.activeElement !== document.body || !next) return;
            const at = next.getBoundingClientRect();
            if (next.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2))) void go();
        };
        document.addEventListener("keydown", onKey);
        onCleanup(() => document.removeEventListener("keydown", onKey));
    });
    return (
        <div class="setup-col">
            <header class="setup-head">
                <h1 class="setup-title">{p.first ? "Welcome to Cavvy" : "Connect a model"}</h1>
                <p class="setup-lede">Use the plans you already have.</p>
            </header>
            <section class="setup-body setup-tiles" aria-label="Agents">
                <For each={cliProviders().map((pr) => pr.id)}>{(id) => <Show when={app.providers.find((pr) => pr.id === id)}>{(pr) => <CliTile pr={pr()} busy={busy() || clis[id]?.busy === "connect"} />}</Show>}</For>
                <For each={keyed()}>
                    {(pr) => <Tile icon={<ProviderIcon id={pr.id} name={pr.name} size={26} class="setup-tile-icon" />} name={pr.name} sub={<span class="mono">{pr.masked ?? pr.source}</span>} on at={<Tick on />} />}
                </For>
                <KeyTile />
            </section>
            <footer class="setup-foot">
                <button type="button" class="setup-quiet" onClick={() => setSettingsTab("providers")}>
                    More providers
                </button>
                <OnServer />
                <Show when={problem()}>
                    <span class="setup-problem setup-bad selectable" role="alert">{problem()}</span>
                </Show>
                <button type="button" class="btn btn-primary setup-next" ref={next} disabled={!canContinue() || busy()} onClick={() => void go()}>
                    {busy() ? "Connecting…" : "Continue"}
                </button>
            </footer>
        </div>
    );
}

/** The window goes from setting up to work in one crossfade, where motion's wanted. */
function crossfade(change: () => Promise<void>): Promise<void> {
    const still = prefs.motion === "instant" || document.hidden || typeof document.startViewTransition !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (still) return change();
    const root = document.documentElement;
    root.dataset.setupDone = "";
    const t = document.startViewTransition(change);
    t.ready.catch(() => undefined);
    void t.finished.catch(() => undefined).finally(() => delete root.dataset.setupDone);
    return t.updateCallbackDone;
}

function Project(p: { first: boolean }) {
    // As many as fit a 1280×800 window with the rows under them.
    const [list] = createResource(() => rpc.call("projects.suggested", {}).then((all) => all.slice(0, 4), () => []));
    const [opening, setOpening] = createSignal(false);
    const go = async (home: () => Promise<void>) => {
        if (opening()) return;
        setOpening(true);
        try {
            await (p.first ? crossfade(home) : home());
            keepFirstFolder();
        } finally {
            setOpening(false);
        }
    };
    const open = (path: string) => go(() => openProject(path, true));
    const without = () => void go(openNoProject);
    const pick = async () => {
        const path = await chooseProject(true).catch((e) => void reportError(e));
        if (path) await open(path);
    };
    const clone = () => void homeMenus().then((m) => m.openClone(open), reportError);
    let first: HTMLButtonElement | undefined;
    let none: HTMLButtonElement | undefined;
    // The likeliest answer takes the keyboard: Enter goes on with it.
    createEffect(() => list.state === "ready" && queueMicrotask(() => (first ?? none)?.focus({ preventScroll: true })));
    const some = () => Boolean(list()?.length);
    /** The CLIs whose history has them. */
    const whose = () => ["claude-code", "codex"].filter((id) => list()?.some((pr) => pr.from.includes(id))).map((id) => (id === "codex" ? "Codex" : "Claude Code")).join(" and ");
    return (
        // Drawn once the folders are known: nothing moves as they arrive.
        <Show when={list.state === "ready"}>
            <div class="setup-col">
                <header class="setup-head">
                    <h1 class="setup-title">Choose where to start</h1>
                    <p class="setup-lede">{some() ? `Recent in ${whose()}.` : "You can open a project later."}</p>
                </header>
                <section class="setup-body" aria-label="Folders">
                    <Show
                        when={some()}
                        fallback={
                            <div class="setup-picks">
                                <button type="button" ref={none} class="setup-pick" disabled={opening()} onClick={without}>
                                    <SquarePen size={24} stroke-width={1.6} />
                                    Start without a project
                                </button>
                                <button type="button" class="setup-pick" disabled={opening()} onClick={() => void pick()}>
                                    <FolderOpen size={24} stroke-width={1.6} />
                                    Choose a folder…
                                </button>
                                <button type="button" class="setup-pick" disabled={opening()} onClick={clone}>
                                    <FolderDown size={24} stroke-width={1.6} />
                                    Clone from a Git URL…
                                </button>
                            </div>
                        }
                    >
                        <div class="setup-folders">
                            <For each={list()}>
                                {(pr, i) => (
                                    <button type="button" class="setup-folder" ref={(el) => i() === 0 && (first = el)} disabled={opening()} onClick={() => void open(pr.path)}>
                                        <Folder size={18} class="setup-folder-icon" />
                                        <span class="setup-folder-name">{pr.name}</span>
                                        <span class="setup-folder-path mono" title={pr.path}>{tildify(pr.path, app.hello?.homeDir)}</span>
                                        <span class="setup-folder-from">
                                            <For each={pr.from}>{(id) => <ProviderIcon id={id} size={14} />}</For>
                                        </span>
                                        <span class="setup-folder-ago">{(now(), ago(pr.at))}</span>
                                    </button>
                                )}
                            </For>
                            <button type="button" class="setup-folder setup-other" disabled={opening()} onClick={() => void pick()}>
                                <FolderOpen size={18} class="setup-folder-icon" />
                                <span class="setup-folder-name">Choose another folder…</span>
                            </button>
                            <button type="button" class="setup-folder setup-other" disabled={opening()} onClick={clone}>
                                <FolderDown size={18} class="setup-folder-icon" />
                                <span class="setup-folder-name">Clone from a Git URL…</span>
                            </button>
                            <button type="button" class="setup-folder setup-other" disabled={opening()} onClick={without}>
                                <SquarePen size={18} class="setup-folder-icon" />
                                <span class="setup-folder-name">Start without a project</span>
                            </button>
                        </div>
                    </Show>
                </section>
                <footer class="setup-foot">
                    <button type="button" class="setup-quiet" onClick={() => setSetupOpen(true)}>
                        Back
                    </button>
                    <OnServer />
                </footer>
            </div>
        </Show>
    );
}

let skyDrawn: () => void;
/** The first run's sky is on its canvas (state/app.ts brings the window up on it). */
export const drawn = new Promise<void>((done) => (skyDrawn = done));

/**
 * The step that's up: the ways to connect a model while there's none, and (setupOpen) until the user goes on from
 * them; then the folders. A model list that takes its time is not waited for: what's connected says which it is.
 */
const step = () => {
    if (setupOpen() || noModel()) return "models";
    if (app.modelsLoaded) return "project";
    if (!app.providers.length) return undefined;
    return app.providers.some((pr) => pr.configured && !pr.search && !pr.local) ? "project" : "models";
};

export default function Setup(p: { instant?: boolean }) {
    let sheet: HTMLDivElement | undefined;
    // Nothing of the user's is in Cavvy yet: this is the first thing they see of it.
    const first = !app.sessions.length && !app.archived.length && !app.projects.length;
    if (first) {
        setWelcome(true);
        onCleanup(() => setWelcome(false));
    } else skyDrawn();
    // Each step is read from its top.
    createEffect(() => {
        void step();
        if (sheet) sheet.scrollTop = 0;
    });
    return (
        <div class="setup" classList={{ instant: p.instant }} data-first={first ? "" : undefined}>
            <Show when={first}>
                <SetupSky agents={skyAgents()} later={step() === "project"} light={activeTheme() === "light"} onDrawn={skyDrawn} />
            </Show>
            <div class="setup-sheet" ref={sheet}>
                <Switch>
                    <Match when={step() === "models"}>
                        <Models first={first} onDone={() => setSetupOpen(false)} />
                    </Match>
                    <Match when={step() === "project"}>
                        <Project first={first} />
                    </Match>
                </Switch>
            </div>
        </div>
    );
}

// For state/app.ts: how a sign-in started here goes, heard through the window's events, and the folder to start in.
export { firstFolder, onCliSignIn } from "../state/setup";
