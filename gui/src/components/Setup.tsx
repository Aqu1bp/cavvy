// Setting up, where a new session's card and message box would be: while this computer has no model, the plans
// found on it (each agent CLI, asked whether it's signed in) with a sign-in or an install where one is missing, and
// a field for an API key; then, with no project yet, the folders the user's Claude Code and Codex history names.
// Loaded when it's first needed, not with the window.

import { createEffect, createResource, createSignal, For, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { Check, ExternalLink, Folder, FolderOpen, KeyRound } from "lucide-solid";
import type { ProviderInfo } from "@shared/protocol";
import { app, noModel, reportError, rpc } from "../state/app";
import { chooseProject, openProject } from "../state/actions";
import { setSettingsTab, setSetupOpen } from "../state/ui";
import { addKey, checkCli, cliProviders, clis, connectWanted, install, ready, setWanted, signIn, signInAct, wanted } from "../state/setup";
import { ago, tildify } from "../lib/format";
import { openExternal } from "../lib/platform";
import { now } from "../lib/clock";
import { ProviderIcon } from "./ui/ProviderIcon";
import { CopyButton, Logo, Spinner, Toggle } from "./ui/bits";
import "../styles/setup.css";

const planLabel = (plan?: string) => (plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : undefined);

/** The models step was shown in this window: the project step after it is the second of two. */
let sawModels = false;

/** Where this step is among those this window shows; nothing for a step alone. */
function Steps(p: { at: number; of: number }) {
    return (
        <Show when={p.of > 1}>
            <div class="setup-steps" role="img" aria-label={`Step ${p.at} of ${p.of}`}>
                <For each={Array.from({ length: p.of })}>{(_, i) => <i data-on={i() + 1 === p.at ? "" : undefined} />}</For>
            </div>
        </Show>
    );
}

/** A sign-in Cavvy runs for a CLI, on its row: what it waits for, and what's left to do here. */
function SignInLine(p: { pr: ProviderInfo }) {
    const view = () => clis[p.pr.id]!.signIn!;
    const act = (action: "later" | "retry") => void signInAct(p.pr.id, { action });
    const open = () => view().url && void openExternal(view().url!);
    const [code, setCode] = createSignal("");
    const cancel = (
        <button type="button" class="btn btn-sm btn-ghost" onClick={() => act("later")}>
            Cancel
        </button>
    );
    return (
        <Switch>
            {/* The sign-in command gave up: the CLI's own words, and starting over. */}
            <Match when={view().ended || view().expired}>
                <span class="setup-sub setup-bad selectable" role="alert">{view().expired ? "That code expired" : view().error}</span>
                <span class="setup-acts">
                    {cancel}
                    <button type="button" class="btn btn-sm" onClick={() => act("retry")}>
                        {view().expired ? "New code" : "Try again"}
                    </button>
                </span>
            </Match>
            <Match when={view().step === "code"}>
                <span class="setup-sub setup-code">
                    <code class="mono selectable">{view().code}</code>
                    <CopyButton text={() => view().code ?? ""} label="Copy code" class="icon-btn-sm" />
                </span>
                <span class="setup-acts">
                    {cancel}
                    <button type="button" class="btn btn-sm" onClick={open}>
                        Open page <ExternalLink size={11} />
                    </button>
                </span>
            </Match>
            <Match when={view().step === "paste"}>
                <form
                    class="setup-paste"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (code().trim()) void signInAct(p.pr.id, { action: "submit", value: code().trim() }).then(() => setCode(""));
                    }}
                >
                    <button type="button" class="btn btn-sm" onClick={open}>
                        Open page <ExternalLink size={11} />
                    </button>
                    <input class="input input-sm mono" aria-label={`Code from the ${p.pr.name} page`} placeholder="Paste the code" autocomplete="off" spellcheck={false} disabled={view().busy} value={code()} onInput={(e) => setCode(e.currentTarget.value)} />
                    <button type="submit" class="btn btn-sm btn-primary" disabled={!code().trim() || view().busy}>
                        {view().busy ? "Checking…" : "Submit"}
                    </button>
                    {cancel}
                </form>
                <Show when={view().error}>
                    <span class="setup-sub setup-bad setup-wide selectable" role="alert">{view().error}</span>
                </Show>
            </Match>
            {/* Its page is open in the browser (or about to be): the row waits, and closes by itself once it's signed in. */}
            <Match when={true}>
                <span class="setup-sub setup-wait" role="status">
                    <Spinner size={12} />
                    {view().busy ? "Opening your browser…" : "Finish in your browser"}
                </span>
                <span class="setup-acts">
                    {cancel}
                    <Show when={view().url && !view().busy}>
                        <button type="button" class="btn btn-sm" onClick={open}>
                            {view().open ? "Open page" : "Open again"}
                        </button>
                    </Show>
                </span>
            </Match>
        </Switch>
    );
}

function CliRow(p: { pr: ProviderInfo; busy: boolean }) {
    const st = () => clis[p.pr.id] ?? {};
    const cli = () => p.pr.agentCli!;
    /** Its starting account: as the CLI just said, else as the providers have it. */
    const account = () => st().account ?? cli().accounts?.find((a) => a.id === (cli().defaultAccount ?? "default"));
    const who = () => [planLabel(account()?.plan), account()?.email].filter(Boolean).join(" · ");
    const installing = () => cli().installing || st().busy === "install";
    const installError = () => st().error ?? cli().installError;
    const signInButton = (ghost?: boolean) => (
        <button type="button" class={`btn btn-sm ${ghost ? "btn-ghost" : ""}`} disabled={p.busy} aria-label={`Sign in to ${p.pr.name}`} onClick={() => void signIn(p.pr)}>
            Sign in
        </button>
    );
    const line = (text: JSX.Element, o: { bad?: boolean; dot?: boolean; wait?: boolean } = {}) => (
        <span class="setup-sub" classList={{ "setup-bad": o.bad, "setup-wait": o.wait, selectable: o.bad }} role={o.bad ? "alert" : undefined}>
            <Show when={o.wait}>
                <Spinner size={12} />
            </Show>
            <Show when={o.dot}>
                <span class="dot" data-tone="green" aria-hidden="true" />
            </Show>
            {text}
        </span>
    );
    return (
        <div class="setup-row" role="group" aria-label={p.pr.name}>
            <ProviderIcon id={p.pr.id} name={p.pr.name} size={20} class="setup-icon" />
            <span class="setup-name">{p.pr.name}</span>
            <Switch>
                <Match when={st().signIn}>
                    <SignInLine pr={p.pr} />
                </Match>
                <Match when={st().busy === "signin"}>{line("Opening your browser…", { wait: true })}</Match>
                <Match when={!cli().installed && installing()}>{line("Installing…", { wait: true })}</Match>
                <Match when={!cli().installed}>
                    {line(installError() ?? "Not installed", { bad: Boolean(installError()) })}
                    <span class="setup-acts">
                        <Show
                            when={cli().installable}
                            fallback={
                                <Show when={p.pr.keyUrl}>
                                    {(url) => (
                                        <button type="button" class="btn btn-sm" aria-label={`Get ${p.pr.name}: opens its page`} onClick={() => void openExternal(url())}>
                                            Get it <ExternalLink size={11} />
                                        </button>
                                    )}
                                </Show>
                            }
                        >
                            <button type="button" class="btn btn-sm" disabled={p.busy} aria-label={`Install ${p.pr.name}`} onClick={() => void install(p.pr)}>
                                {installError() ? "Try again" : "Install"}
                            </button>
                        </Show>
                    </span>
                </Match>
                {/* On already (signed in from here, or turned on before): nothing left to do on its row. */}
                <Match when={p.pr.configured && account()?.signedIn !== false}>
                    {line(account()?.free ? "Free models" : who() || "Signed in", { dot: !account()?.free })}
                    <span class="setup-acts">
                        <Show when={account()?.free}>{signInButton(true)}</Show>
                        <span class="setup-on" role="img" aria-label="On">
                            <Check size={14} stroke-width={2.5} />
                        </span>
                    </span>
                </Match>
                <Match when={st().checking && !st().account}>{line("Checking…", { wait: true })}</Match>
                <Match when={ready(p.pr)}>
                    <Show when={!st().error} fallback={line(st().error, { bad: true })}>
                        {line(account()?.free ? "Free models" : who() || "Signed in", { dot: !account()?.free })}
                    </Show>
                    <span class="setup-acts">
                        <Show when={account()?.free}>{signInButton(true)}</Show>
                        <Show when={st().busy !== "connect"} fallback={<Spinner size={13} />}>
                            <Toggle checked={wanted(p.pr)} disabled={p.busy} label={`Use ${p.pr.name}`} onChange={(on) => setWanted(p.pr.id, on)} />
                        </Show>
                    </span>
                </Match>
                <Match when={true}>
                    {line(st().error ?? "Not signed in", { bad: Boolean(st().error) })}
                    <span class="setup-acts">{signInButton()}</span>
                </Match>
            </Switch>
        </div>
    );
}

/** A pasted API key: its provider is told from the key itself. */
function KeyRow() {
    const [key, setKey] = createSignal("");
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal<string>();
    const save = async () => {
        if (!key().trim() || busy()) return;
        setBusy(true);
        setError(undefined);
        try {
            await addKey(key());
            setKey("");
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };
    return (
        <form
            class="setup-row setup-key"
            onSubmit={(e) => {
                e.preventDefault();
                void save();
            }}
        >
            <KeyRound size={18} class="setup-icon setup-key-icon" />
            <input class="setup-key-input mono" type="password" aria-label="API key" placeholder="Paste an API key" autocomplete="off" value={key()} onInput={(e) => (setKey(e.currentTarget.value), setError(undefined))} />
            <Show when={key().trim()}>
                <button type="submit" class="btn btn-sm" disabled={busy()}>
                    {busy() ? "Adding…" : "Add"}
                </button>
            </Show>
            <Show when={error()}>
                <span class="setup-sub setup-bad setup-wide selectable" role="alert">{error()}</span>
            </Show>
        </form>
    );
}

function Models(p: { onDone: () => void }) {
    sawModels = true;
    // Shown until the user goes on, not until the first model is connected: there may be a second to connect.
    setSetupOpen(true);
    // Nothing of the user's is in Cavvy yet: this is the first thing they see of it.
    const first = !app.sessions.length && !app.archived.length && !app.projects.length;
    // Each installed CLI is asked once how it stands; one installed from here, as it lands.
    const asked = new Set<string>();
    createEffect(() => {
        for (const pr of cliProviders()) {
            if (!pr.agentCli!.installed || asked.has(pr.id)) continue;
            asked.add(pr.id);
            void checkCli(pr.id);
        }
    });
    /** Keys already saved (one just pasted): shown, so the field's answer is on screen. */
    const keys = () => app.providers.filter((pr) => !pr.agentCli && !pr.search && !pr.local && pr.requiresKey && pr.configured);
    const [busy, setBusy] = createSignal(false);
    const [problem, setProblem] = createSignal<string>();
    const canContinue = () => !noModel() || cliProviders().some(wanted);
    const go = async () => {
        if (busy() || !canContinue()) return;
        setBusy(true);
        setProblem(undefined);
        try {
            const ok = await connectWanted();
            if (!noModel()) p.onDone();
            // Each one that failed says why on its row.
            else if (ok) setProblem("Connected, but it listed no models.");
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
                <Show when={first}>
                    <Logo size={40} />
                </Show>
                <h1 class="setup-title">{first ? "Welcome to Cavvy" : "Connect a model"}</h1>
                <p class="setup-lede">Use a plan you already have, or an API key.</p>
            </header>
            <section class="setup-card card-surface card" aria-label="Models">
                <div class="setup-rows">
                    <For each={cliProviders()}>{(pr) => <CliRow pr={pr} busy={busy()} />}</For>
                    <For each={keys()}>
                        {(pr) => (
                            <div class="setup-row" role="group" aria-label={pr.name}>
                                <ProviderIcon id={pr.id} name={pr.name} size={20} class="setup-icon" />
                                <span class="setup-name">{pr.name}</span>
                                <span class="setup-sub mono">{pr.masked ?? pr.source}</span>
                                <span class="setup-acts">
                                    <span class="setup-on" role="img" aria-label="On">
                                        <Check size={14} stroke-width={2.5} />
                                    </span>
                                </span>
                            </div>
                        )}
                    </For>
                    <KeyRow />
                </div>
            </section>
            <footer class="setup-foot">
                <button type="button" class="link-btn" onClick={() => setSettingsTab("providers")}>
                    More providers
                </button>
                <Steps at={1} of={app.homeCwd ? 1 : 2} />
                <button type="button" class="btn btn-primary" ref={next} disabled={!canContinue() || busy()} onClick={() => void go()}>
                    {busy() ? "Connecting…" : "Continue"}
                </button>
            </footer>
            <Show when={problem()}>
                <p class="setup-sub setup-bad setup-problem selectable" role="alert">{problem()}</p>
            </Show>
        </div>
    );
}

function Project() {
    const [list] = createResource(() => rpc.call("projects.suggested", {}).catch(() => []));
    const [opening, setOpening] = createSignal<string>();
    const open = async (path: string) => {
        if (opening()) return;
        setOpening(path);
        try {
            await openProject(path, true);
        } finally {
            setOpening(undefined);
        }
    };
    const pick = async () => {
        const path = await chooseProject(true).catch((e) => void reportError(e));
        if (path) await open(path);
    };
    let first: HTMLButtonElement | undefined;
    let other: HTMLButtonElement | undefined;
    // The likeliest answer takes the keyboard: Enter opens it.
    createEffect(() => list.state === "ready" && queueMicrotask(() => (first ?? other)?.focus()));
    return (
        // Drawn once the folders are known: nothing moves as they arrive.
        <Show when={list.state === "ready"}>
            <div class="setup-col">
                <header class="setup-head">
                    <h1 class="setup-title">Open a project</h1>
                    <Show when={list()?.length}>
                        <p class="setup-lede">Folders you've used with Claude Code or Codex.</p>
                    </Show>
                </header>
                <section class="setup-card card-surface card" aria-label="Folders">
                    <div class="setup-rows">
                        <For each={list()}>
                            {(pr, i) => (
                                <button type="button" class="setup-row setup-folder" ref={(el) => i() === 0 && (first = el)} disabled={Boolean(opening())} onClick={() => void open(pr.path)}>
                                    <Folder size={18} class="setup-icon setup-key-icon" />
                                    <span class="setup-name">{pr.name}</span>
                                    <span class="setup-sub mono" title={pr.path}>{tildify(pr.path, app.hello?.homeDir)}</span>
                                    <span class="setup-acts">
                                        <Show when={opening() !== pr.path} fallback={<Spinner size={13} />}>
                                            <span class="setup-from">
                                                <For each={pr.from}>{(id) => <ProviderIcon id={id} size={13} />}</For>
                                            </span>
                                            <span class="setup-ago">{(now(), ago(pr.at))}</span>
                                        </Show>
                                    </span>
                                </button>
                            )}
                        </For>
                        {/* Any other folder: the card's last row, as the key field is the models'. */}
                        <button type="button" ref={other} class="setup-row setup-folder setup-pick" disabled={Boolean(opening())} onClick={() => void pick()}>
                            <FolderOpen size={18} class="setup-icon setup-key-icon" />
                            <span class="setup-name">{list()?.length ? "Choose another folder…" : "Choose a folder…"}</span>
                        </button>
                    </div>
                </section>
                <Show when={sawModels}>
                    <footer class="setup-foot">
                        <Steps at={2} of={2} />
                    </footer>
                </Show>
            </div>
        </Show>
    );
}

export default function Setup(p: { mode: "models" | "project"; onModels: () => void; instant?: boolean }) {
    let root: HTMLDivElement | undefined;
    // A screen the user reads top to bottom: it starts at its top whichever step it shows.
    onMount(() => root?.scrollTo(0, 0));
    return (
        <div class="setup" classList={{ instant: p.instant }} ref={root}>
            <Show when={p.mode === "models"} fallback={<Project />}>
                <Models onDone={p.onModels} />
            </Show>
        </div>
    );
}

// What a sign-in started here says of how it goes reaches its row through the window's events (state/app.ts).
export { onCliSignIn } from "../state/setup";
