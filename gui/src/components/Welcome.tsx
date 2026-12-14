// First local session. The model list and chosen folder decide which steps are still needed.
import { createSignal, For, onMount, Show } from "solid-js";
import { ArrowLeft, ArrowRight, ArrowUpLeft, Check, ExternalLink, FolderOpen, KeyRound } from "lucide-solid";
import type { ProviderInfo } from "@shared/protocol";
import { openExternal } from "../lib/platform";
import { chooseProject, connectCli, openProject } from "../state/actions";
import { app, noModel, refreshModels, refreshProviders, refreshSettings, reportError, rpc, toast } from "../state/app";
import { setHomeHeld, setSettingsTab, terminalActions } from "../state/ui";
import { ErrorCards } from "./ErrorCards";
import { Mark } from "./ui/bits";
import { ProviderIcon } from "./ui/ProviderIcon";
import { Select } from "./ui/Select";
import "../styles/welcome.css";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function KeyForm(p: { back: () => void }) {
    const [provider, setProvider] = createSignal("");
    const [key, setKey] = createSignal("");
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal("");
    const providers = () => app.providers.filter(pr => pr.requiresKey && !pr.search && !pr.agentCli && !pr.configured);
    const selected = () => providers().find(pr => pr.id === provider());
    let input: HTMLInputElement | undefined;
    const save = async () => {
        if (busy() || !key().trim() || !selected()) return;
        setBusy(true);
        setError("");
        try {
            const r = await rpc.call("providers.setKey", { provider: provider(), key: key().trim() });
            setKey("");
            setProvider("");
            toast("API key saved", "success");
            if (r.warning) toast(r.warning, "warn");
            await Promise.all([refreshProviders(), refreshSettings(), refreshModels()]);
            if (noModel()) setError("Key saved. Check available models in Providers.");
        } catch (e) {
            setError(message(e));
        } finally {
            setBusy(false);
            if (key()) input?.focus();
        }
    };
    return (
        <form class="welcome-key card-surface" onSubmit={e => { e.preventDefault(); void save(); }}
            onKeyDown={e => {
                if (e.key === "Escape" && !busy() && !e.defaultPrevented) {
                    e.stopPropagation();
                    p.back();
                }
            }}>
            <Select label="API provider" placeholder="Choose a provider" value={provider()} disabled={busy()}
                options={providers().map(pr => ({ value: pr.id, label: pr.name, icon: <ProviderIcon id={pr.id} name={pr.name} size={16} /> }))}
                onChange={id => { setError(""); setKey(""); setProvider(id); }} />
            <Show when={selected()?.keyUrl}>
                {url => <button type="button" class="link-btn" onClick={() => void openExternal(url()).catch(reportError)}>Get an API key <ExternalLink size={12} /></button>}
            </Show>
            <input ref={input} class="input mono" aria-label="API key" type="password" autocomplete="off" placeholder="Paste your API key"
                disabled={busy() || !selected()} value={key()} onInput={e => { setKey(e.currentTarget.value); setError(""); }} />
            <Show when={error()}><p class="welcome-error selectable" role="alert">{error()}</p></Show>
            <div class="welcome-actions">
                <button class="btn btn-ghost" type="button" disabled={busy()} onClick={p.back}><ArrowLeft size={14} /> Back</button>
                <button class="btn btn-primary" disabled={busy() || !key().trim() || !selected()}>{busy() ? "Saving…" : "Save key"}</button>
            </div>
        </form>
    );
}

function Plans(p: { addKey: () => void }) {
    const [busy, setBusy] = createSignal("");
    const [failure, setFailure] = createSignal<{ id: string; text: string; login: boolean }>();
    const plans = () => app.providers.filter(pr => pr.agentCli)
        .sort((a, b) => Number(b.agentCli!.installed) - Number(a.agentCli!.installed));
    const connect = async (pr: ProviderInfo) => {
        if (busy()) return;
        setBusy(pr.id);
        setFailure(undefined);
        try {
            const ok = await connectCli(pr, e => setFailure({
                id: pr.id, text: message(e), login: (e as { code?: string })?.code === "not_signed_in" && !!terminalActions.loginAccount,
            }));
            if (ok && noModel()) setFailure({ id: pr.id, text: "No models available. Check Providers or try again.", login: false });
        } finally {
            setBusy("");
        }
    };
    return (
        <div class="card-surface welcome-list">
            <For each={plans()}>{pr => {
                const cli = () => pr.agentCli!;
                const error = () => failure()?.id === pr.id ? failure() : undefined;
                const external = () => !cli().installable || !terminalActions.installCli;
                const install = () => {
                    if (!external()) terminalActions.installCli!(pr.id, `Install · ${pr.name}`);
                    else if (pr.keyUrl) void openExternal(pr.keyUrl).catch(reportError);
                    else setSettingsTab("providers");
                };
                return (
                    <div>
                        <div class="welcome-row">
                            <ProviderIcon id={pr.id} name={pr.name} size={22} />
                            <div class="welcome-name">{pr.name}
                                <span>{cli().plan === pr.name ? cli().installed ? "Installed" : "Not installed" : cli().plan}</span>
                            </div>
                            <Show when={cli().installed} fallback={
                                <button class="btn btn-sm" aria-label={`Install ${pr.name}`} disabled={cli().installing || !!busy()} onClick={install}>
                                    {cli().installing ? "Installing…" : "Install"} {external() && pr.keyUrl && <ExternalLink size={12} />}
                                </button>
                            }>
                                <button class="btn btn-sm" aria-label={`${error() ? "Check again" : "Connect"} · ${pr.name}`} disabled={!!busy()} onClick={() => void connect(pr)}>
                                    {busy() === pr.id ? "Checking…" : error() ? "Check again" : "Connect"}
                                </button>
                            </Show>
                        </div>
                        <Show when={error()}>{err =>
                            <div class="welcome-error selectable" role="alert">
                                <Show when={err().login} fallback={err().text}>
                                    Sign in to {pr.name} to continue.
                                    <button class="btn btn-sm" onClick={() => terminalActions.loginAccount?.(pr.id, "default", pr.name)}>Sign in</button>
                                </Show>
                            </div>
                        }</Show>
                    </div>
                );
            }}</For>
            <button class="welcome-row" disabled={!!busy()} onClick={p.addKey}>
                <KeyRound size={20} /><span class="welcome-name">Use an API key<span>Anthropic, OpenAI, Gemini and more</span></span><ArrowRight size={16} />
            </button>
        </div>
    );
}

export function Welcome(p: { skip: () => void }) {
    onMount(() => setHomeHeld(false));
    const [key, setKey] = createSignal(false);
    const available = () => app.models.filter(group => group.models.length);
    const pick = async () => {
        const path = await chooseProject(true);
        if (path) await openProject(path, true);
    };
    return (
        <div class="home">
            <div class="home-scroll">
                <section class="home-stack welcome" aria-label="Set up Cavvy">
                    <div class="welcome-actions">
                        <Mark size={32} />
                        <Show when={!app.homeCwd}>
                            <div class="welcome-progress">
                                <span aria-current={noModel() ? "step" : undefined}><b>{noModel() ? "1" : <Check size={12} />}</b> Model</span>
                                <span aria-current={!noModel() ? "step" : undefined}><b>2</b> Project</span>
                            </div>
                        </Show>
                    </div>
                    <h1>{!noModel() ? "Open your first project" : key() ? "Add an API key" : "Welcome to Cavvy"}</h1>
                    <Show when={noModel()} fallback={
                        <>
                            <p>Choose the folder where Cavvy should work.</p>
                            <div class="card-surface welcome-list">
                                <Show when={available().length === 1 && available()[0]}>
                                    {group => <div class="welcome-row">
                                        <ProviderIcon id={group().provider} name={group().providerName} size={22} />
                                        <span class="welcome-name">{group().providerName}</span>
                                        <span class="welcome-ready"><Check size={14} /> Models available</span>
                                    </div>}
                                </Show>
                                <button class="welcome-row" onClick={() => void pick().catch(reportError)}>
                                    <FolderOpen size={18} /><span class="welcome-name">Choose folder…</span><ArrowRight size={16} />
                                </button>
                            </div>
                        </>
                    }>
                        <Show when={!key()} fallback={<KeyForm back={() => setKey(false)} />}>
                            <p>Connect a coding agent or use an API key to get started.</p>
                            <Plans addKey={() => setKey(true)} />
                        </Show>
                    </Show>
                    <div class="welcome-actions">
                        <button class="link-btn" onClick={() => setSettingsTab("providers")}>Provider settings</button>
                        <button class="link-btn" onClick={p.skip}>Skip for now</button>
                    </div>
                    <ErrorCards place="home" />
                </section>
            </div>
        </div>
    );
}

export function Starters(p: { draft: (text: string) => void }) {
    return (
        <div class="card-surface welcome-list" role="group" aria-label="First message ideas">
            <For each={["Walk me through this project and its main files.", "How do I run and test this project?"]}>
                {text => <button class="welcome-row" onClick={() => p.draft(text)}>{text}<ArrowUpLeft size={14} /></button>}
            </For>
        </div>
    );
}
