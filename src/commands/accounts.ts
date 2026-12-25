// Signing in and out: API keys, CLI accounts, cloud and custom providers, and the secrets a session holds.

import { existsSync } from "fs";
import { getKey, removeKey, setKey, storageDescription } from "../auth/credentials";
import { detectKeyProvider, validateKey } from "../auth/detect";
import { type VertexCheck, checkVertex, enableVertexApi, gcloudAccounts, gcloudProjects } from "../auth/gcloud";
import { loginCommand as accountLoginCommand } from "../backends/account-login";
import { acpAgent } from "../backends/acp/agents";
import { findCli } from "../backends/cli";
import { agentCli, baseCli } from "../backends/defs";
import { type AgentCliStatus, checkAgentCli, vendorOf } from "../backends/index";
import { APP_TITLE, paths } from "../config/paths";
import { agentProjectConfig, trustFolder, trustedByUser } from "../config/trust";
import { account, accountSharingWarning, addAccount, holdLogin, listAccounts } from "../providers/accounts";
import { turnOffAgent } from "../providers/agent-env";
import { forgetRemovedProvider, resetNote } from "../providers/model-refs";
import { defaultModelFrom, forgetClient } from "../providers/models";
import { SEARCH_PROVIDERS, type VertexConfig, type WireKind, allProviders, getProvider, readAgentConfig, readProvidersFileForUpdate, readVertexConfig, removeVertexConfig, resolveBaseUrl, saveAgentConfig, saveVertexConfig, validVertexLocation, validVertexProject, writeProvidersFile } from "../providers/registry";
import { modelRef } from "../providers/types";
import { GcloudError } from "../providers/vertex";
import { planLimitKey } from "../server/protocol";
import { bold, padEnd, theme } from "../ui/ansi";
import type { App } from "../ui/app";
import type { SelectItem } from "../ui/components";
import { InputDialog, SelectDialog } from "../ui/dialogs";
import { maskKey, redact } from "../util/redact";
import { confirm, heading, withProgress } from "./shared";

/** Names only: the values never reach the screen. */
export function secretsCommand(app: App, args: string) {
    const store = app.toolState.secrets;
    const [verb, name, ...rest] = args.trim().split(/\s+/).filter(Boolean);
    if (verb === "forget") {
        if (!name || rest.length) return app.notice("Usage: /secrets forget NAME", "warn");
        if (!store?.forget(name)) return app.notice(`This session doesn't hold a secret named ${redact(name)}.`, "warn");
        return app.notice(`Forgot ${name}: new shell commands won't see it. Output that shows its value stays redacted.`);
    }
    if (verb) return app.notice("Usage: /secrets, or /secrets forget NAME", "warn");
    const names = store?.names() ?? [];
    if (!names.length) return app.notice("No secrets in this session. The agent can ask for one with RequestSecret.");
    app.print(() => ["", heading("Secrets"), ...names.map((n) => `  $${n}`), theme.muted("  Shell commands in this session see these. Forget one with /secrets forget NAME."), ""]);
}

export async function loginCommand(app: App, args: string) {
    const accountArgs = args.trim().split(/\s+/);
    if ((accountArgs[0] === "claude-code" || accountArgs[0] === "codex") && accountArgs.length > 1) {
        const provider = accountArgs[0];
        if (accountArgs[1] === "add" && accountArgs.length === 2) return addCliAccount(app, provider);
        if (accountArgs.length === 2) return signInCliAccount(app, provider, accountArgs[1]!);
        throw new Error(`Use /login ${provider} add or /login ${provider} <account-id>.`);
    }
    let providerId: string | undefined = args.trim().toLowerCase() || undefined;
    if (providerId === "custom") return addCustomProvider(app);
    if (providerId && getProvider(providerId)?.auth === "gcloud") return vertexLogin(app);
    if (providerId && getProvider(providerId)?.auth === "cli") return agentLogin(app, providerId);
    const known = (id: string) => getProvider(id) ?? SEARCH_PROVIDERS.find((s) => s.id === id);
    if (providerId && !known(providerId)) {
        app.notice(`Unknown provider "${providerId}". Known: ${[...allProviders().map((p) => p.id), ...SEARCH_PROVIDERS.map((s) => s.id)].join(", ")}, or "custom".`, "error");
        return;
    }
    const storage = await storageDescription();
    const target = providerId ? known(providerId)! : undefined;
    if (target && "local" in target && target.local && !target.requiresKey) {
        app.notice(`${target.name} runs locally and needs no key. Start it, then pick a model with /model.`);
        return;
    }
    const header = target
        ? [theme.muted(`Create one at ${(target as { keyUrl?: string }).keyUrl ?? "your provider's dashboard"}.`)]
        : [
              theme.muted("Paste a key from any supported provider; it's recognized automatically:"),
              theme.muted("  Anthropic · OpenAI · Google Gemini · OpenRouter · Groq · DeepSeek · xAI · Mistral"),
              theme.muted("  Together · Fireworks · Cerebras · Brave / Tavily (web search)"),
              theme.muted(`Gemini billed to Google Cloud (credits apply): ${bold("/login vertex")} · other OpenAI-compatible endpoints: ${bold("/login custom")}`),
              theme.muted(`A Claude or ChatGPT subscription, through your own installed CLI: ${bold("/login claude-code")} · ${bold("/login codex")}`),
          ];
    header.push("", theme.subtle(`Stored in ${storage}. Never written to transcripts, logs or settings, and only sent to its own provider.`));
    const key = await app.requests.showDialog(
        new InputDialog({
            title: target ? `${target.name} API key` : "Add an API key",
            header,
            secret: true,
            placeholder: "Paste the key (input is hidden)",
            validate: (v) => (v.trim() ? (/\s/.test(v.trim()) ? "That doesn't look like a single key (it contains spaces)." : undefined) : "Paste a key, or press esc to cancel."),
        }),
    );
    if (!key) return;
    const value = key.trim();

    if (!providerId) {
        const guesses = detectKeyProvider(value);
        if (guesses.length === 1) providerId = guesses[0]!.id;
        else {
            const ids = new Set(guesses.map((g) => g.id));
            const items: SelectItem<string>[] = [
                ...guesses.map((g) => ({ label: g.name, value: g.id, description: "matches this key's format" })),
                ...allProviders()
                    .filter((p) => p.requiresKey && !p.auth && !ids.has(p.id))
                    .map((p) => ({ label: p.name, value: p.id, description: p.custom ? "custom" : undefined })),
                ...SEARCH_PROVIDERS.filter((s) => !ids.has(s.id)).map((s) => ({ label: s.name, value: s.id, description: "web search" })),
            ];
            const pick = (await app.requests.showDialog(
                new SelectDialog<string>({ title: "Which provider is this key for?", header: [theme.muted(`Key: ${maskKey(value)}`)], items, searchable: true }),
            )) as string | undefined;
            if (!pick) return;
            providerId = pick;
        }
    }
    const def = getProvider(providerId);
    const name = def?.name ?? SEARCH_PROVIDERS.find((s) => s.id === providerId)?.name ?? providerId;

    if (def) {
        const res = await withProgress(app, [theme.permission(bold(`Checking the key with ${name}…`)), theme.muted(`GET ${resolveBaseUrl(def)} (model listing)`)], (signal) => validateKey(def, value, signal));
        if (!res) return;
        if (!res.ok) {
            if (res.definitive) {
                app.notice(`${name} rejected this key: ${redact(res.reason)}. Nothing was saved.`, "error");
                return;
            }
            const save = await confirm(app, "Couldn't verify the key", [theme.warning(redact(res.reason)), "", "Save it anyway?"], "Save anyway", "Cancel");
            if (!save) return;
        }
    }
    const source = await setKey(providerId, value);
    forgetClient(providerId);
    await app.keyChanged(providerId);
    app.print(["", `${theme.success("✔")} Saved ${bold(name)} key ${theme.muted(maskKey(value))} to ${source === "keychain" ? (await storageDescription()) : `${paths.credentialsFile()} (chmod 600)`}`]);
    const effective = await getKey(providerId);
    if (effective?.source === "env") app.notice(`Note: $${effective.envVar} is set in your environment and takes precedence over the saved key.`, "warn");
    if (!def) {
        app.notice(`${name} will be used by the WebSearch tool.`);
        return;
    }
    const listings = await withProgress(app, [theme.permission(bold(`Loading ${name} models…`))], () => app.refreshListings());
    const l = listings?.find((x) => x.provider.id === providerId);
    if (l?.error) app.notice(`Couldn't list ${name} models: ${l.error}`, "warn");
    else if (l && !l.models.length) app.notice(`${name} returned no models for this key. Check the key's permissions, then /model (ctrl+r refreshes).`, "warn");
    else if (l) app.notice(`${l.models.length} ${name} model${l.models.length === 1 ? " is" : "s are"} now in /model.`);
    if (!app.model) {
        const pick = defaultModelFrom(l ? [l] : []);
        if (pick) await app.setModel(modelRef(pick), { persist: true });
    }
}

/**
 * /login claude-code, /login codex: use the user's own installed CLI, signed
 * in to their own plan. Signing in happens in that CLI, through the vendor's
 * own flow; this only checks it's installed and signed in, and saves nothing
 * secret (just that it's turned on).
 */
export async function agentLogin(app: App, providerId: string) {
    const def = getProvider(providerId)!;
    const agent = agentCli(providerId)!;
    const cli = agent.cli;
    // How it's asked: its own status command, or (an ACP agent) whether it answers initialize.
    // An ACP agent with a status of its own (Grok: `grok models`) is asked that instead.
    const acpHow = agent.protocol === "acp" ? (acpAgent(providerId).status ? `${cli.command} models` : `${cli.command} ${(agent.acpArgs ?? []).join(" ")} · initialize`) : undefined;
    const how = acpHow ?? (baseCli(providerId) === "codex" ? "codex app-server · account/read" : "claude auth status");
    let st: AgentCliStatus | undefined;
    try {
        st = await withProgress(app, [theme.permission(bold(`Checking ${def.name}…`)), theme.muted(how)], (signal) => checkAgentCli(providerId, signal));
    } catch (e) {
        if ((e as Error).message !== "aborted") app.notice(`Couldn't check ${def.name}: ${redact((e as Error).message)}`, "error");
        return;
    }
    if (!st) return;
    if (st.plan) app.accountPlans.set(planLimitKey(providerId, "default"), st.plan);
    if (!st.installed) {
        app.notice(`${def.name} isn't installed (no \`${cli.command}\` on your PATH). ${st.installHint}, sign in with \`${st.signIn}\`, then /login ${providerId} again.`, "warn");
        return;
    }
    if (st.problem) {
        app.notice(st.problem, "warn");
        return;
    }
    if (!st.signedIn) {
        app.notice(`${def.name} isn't signed in. In a terminal, run \`${st.signIn}\` (${vendorOf(providerId)}'s own sign-in), then /login ${providerId} again.`, "warn");
        return;
    }
    try {
        saveAgentConfig(providerId);
    } catch (e) {
        app.notice(redact((e as Error).message), "error");
        return;
    }
    forgetClient(providerId);
    await app.keyChanged(providerId);
    app.print([
        "",
        `${theme.success("✔")} ${bold(def.name)} turned on: ${st.description} ${theme.muted(`(${st.path})`)}`,
        theme.muted(`  Each turn runs in your ${def.name}, with its own tools; ${APP_TITLE} shows it and asks you when it needs permission.`),
        theme.muted(`  Its sign-in stays in ${def.name}: ${APP_TITLE} never reads or stores it.`),
    ]);
    if (st.apiKey) app.notice(`${def.name} is signed in with an API key, so its usage is billed to that key, not a subscription. \`${st.signIn}\` switches it to your account.`, "warn");
    // It loads this folder's own configuration (hooks, skills, MCP servers) only if you trust the folder.
    const projectConfig = [...agentProjectConfig(app.cwd, providerId), ...(baseCli(providerId) === "claude-code" && existsSync(paths.projectMcp(app.cwd)) ? [".mcp.json"] : [])];
    if (projectConfig.length && !trustedByUser(app.cwd)) {
        const trust = await confirm(
            app,
            `Trust this folder's ${def.name} configuration?`,
            [
                bold(app.cwd),
                "",
                `${def.name} would load ${projectConfig.join(", ")} from this folder.`,
                theme.muted("Hooks, MCP servers and skills there can run commands on your machine; permission rules there can approve actions."),
                theme.muted(`Until you trust the folder, ${def.name} runs without them.`),
            ],
            "Yes, trust this folder",
            "No, run without them",
        );
        if (trust) {
            try {
                trustFolder(app.cwd);
            } catch (e) {
                app.notice(`Trusted for this session only. ${redact((e as Error).message)}`, "warn");
            }
        }
    }
    const listings = await withProgress(app, [theme.permission(bold(`Loading ${def.name} models…`))], () => app.refreshListings());
    const l = listings?.find((x) => x.provider.id === providerId);
    if (l?.error) app.notice(`Couldn't list ${def.name} models: ${l.error}`, "warn");
    else if (l) app.notice(`${l.models.length} ${def.name} model${l.models.length === 1 ? " is" : "s are"} now in /model.`);
    const pick = defaultModelFrom(l ? [l] : []);
    if (!pick) return;
    if (!app.model) await app.setModel(modelRef(pick), { persist: true });
    else if (app.model.provider !== providerId && (await confirm(app, `Switch to ${pick.name ?? pick.id} in ${def.name}?`, [theme.muted(`Now: ${app.model.name ?? app.model.id} (${app.model.provider})`)], "Switch", "Keep the current model"))) {
        await app.setModel(modelRef(pick), { persist: true });
    }
}

/** Launch only the vendor's own flow; credentials never pass through a Cavvy input dialog. */
export async function signInCliAccount(app: App, provider: string, id: string) {
    // Taken before the account is looked up: a removal in any Cavvy process then sees it and waits, or is seen
    // here (this stops), or has saved its change already (the lookup fails).
    const release = holdLogin(provider, id);
    let selected: ReturnType<typeof account>;
    try {
        selected = account(provider, id);
        const command = accountLoginCommand(provider, selected.id);
        // Not spawnSync: running turns and CLI children must keep going while the user signs in.
        await app.screen.suspend(async () => {
            await Bun.spawn(command.argv, { cwd: app.cwd, env: command.env, stdio: ["inherit", "inherit", "inherit"] }).exited;
        });
    } finally {
        release();
    }
    const status = await withProgress(app, [theme.muted("Checking sign-in…")], (signal) => checkAgentCli(provider, signal, selected.id));
    if (status?.plan) app.accountPlans.set(planLimitKey(provider, selected.id), status.plan);
    if (status) app.notice(`${getProvider(provider)!.name} · ${selected.name}: ${status.signedIn ? status.description : (status.problem ?? "not signed in")}`);
    await app.refreshListings();
}

export async function addCliAccount(app: App, provider: string) {
    const id = await app.requests.showDialog(new InputDialog({ title: "Account id", header: [theme.muted("A short id using letters, numbers, hyphens or underscores.")], placeholder: "personal" }));
    if (id === undefined) return;
    const name = await app.requests.showDialog(new InputDialog({ title: "Account name", placeholder: "Personal" }));
    if (name === undefined) return;
    const folder = await app.requests.showDialog(new InputDialog({ title: "Account folder (optional)", header: [theme.muted("Leave empty for a folder in Cavvy's accounts directory that shares Default's settings and history."), theme.muted("An existing folder is used as it is.")], placeholder: "/absolute/path" }));
    if (folder === undefined) return;
    // An account only selects a CLI's folder (#375): what's running goes on as it is.
    const selected = addAccount(provider, { id: id.trim(), name: name.trim(), ...(folder.trim() ? { folder: folder.trim() } : {}) }, [app.cwd]);
    app.notice(`Created ${selected.name}: ${selected.folder}`);
    const sharing = accountSharingWarning(provider, selected.id);
    if (sharing) app.notice(sharing, "warn");
    if (baseCli(provider) === "claude-code") app.notice("Claude Console sign-ins without an API key are stored outside the config folder and are not isolated per account.", "warn");
    await signInCliAccount(app, provider, selected.id);
}

export async function accountCommand(app: App, args: string) {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const providers = ["claude-code", "codex"];
    if (parts.length) {
        const provider = providers.includes(parts[0]!) ? parts.shift()! : baseCli(app.model?.provider);
        if (!provider || !providers.includes(provider) || parts.length > 1) throw new Error("Use /account [claude-code|codex] [account-id].");
        if (parts.length) return app.setAccount(provider, parts[0]!);
        return pickAccount(app, [provider]);
    }
    return pickAccount(app, providers);
}

export async function pickAccount(app: App, providers: string[]) {
    const items = providers.flatMap((provider) => listAccounts(provider).map((a) => ({
        label: a.name, value: `${provider}:${a.id}`, group: getProvider(provider)!.name,
        description: a.folder || "The CLI's normal configuration", detail: app.session.accountId(provider) === a.id ? "current" : undefined,
    })));
    const choice = await app.requests.showDialog(new SelectDialog<string>({ title: "Session account", items, searchable: true, footer: [theme.muted("Cavvy-made accounts share history: a switch among them and Default resumes the CLI session."), theme.muted("Another account starts a new CLI thread with this conversation as context."), theme.muted("Add one: /login claude-code add or /login codex add")] })) as string | undefined;
    if (choice) {
        const [provider, id] = choice.split(":");
        await app.setAccount(provider!, id!);
    }
}

/** A gcloud step behind a progress dialog: undefined when cancelled, or after showing its error. */
export async function gcloudStep<T>(app: App, lines: string[], fn: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    try {
        return await withProgress(app, lines, fn);
    } catch (e) {
        if ((e as Error).message !== "aborted") app.notice(redact((e as Error).message), e instanceof GcloudError && e.missing ? "warn" : "error");
        return undefined;
    }
}

/**
 * /login vertex: pick a Google account (from gcloud), a project and a
 * location, check it, and save the setup. Nothing secret is stored: every
 * request gets a fresh-enough token from gcloud for that account.
 */
export async function vertexLogin(app: App) {
    const def = getProvider("vertex")!;
    const current = readVertexConfig();
    const accounts = await gcloudStep(app, [theme.permission(bold("Checking gcloud…")), theme.muted("gcloud auth list")], (s) => gcloudAccounts(s));
    if (!accounts) return;
    if (!accounts.length) {
        app.notice("gcloud has no signed-in Google account. In a terminal, run gcloud auth login (with the account that has your Cloud billing or credits), then /login vertex again.", "warn");
        return;
    }
    let account = accounts[0]!.account;
    if (accounts.length > 1) {
        const initial = Math.max(0, accounts.findIndex((a) => a.account === (current?.account ?? accounts.find((x) => x.active)?.account)));
        const pick = (await app.requests.showDialog(
            new SelectDialog<string>({
                title: "Which Google account?",
                header: [theme.muted("Vertex AI usage is billed to a project this account can use.")],
                items: accounts.map((a) => ({ label: a.account, value: a.account, description: [a.account === current?.account ? "current setup" : "", a.active ? "gcloud's active account" : ""].filter(Boolean).join(" · ") || undefined })),
                initial,
                numbers: true,
            }),
        )) as string | undefined;
        if (!pick) return;
        account = pick;
    }

    const projects = await gcloudStep(app, [theme.permission(bold(`Listing projects for ${account}…`)), theme.muted("gcloud projects list, gcloud billing projects list")], (s) => gcloudProjects(account, s));
    if (!projects) return;
    projects.sort((a, b) => Number(b.billing === true) - Number(a.billing === true) || a.projectId.localeCompare(b.projectId));
    let project: string | undefined;
    if (projects.length) {
        const items: SelectItem<string>[] = projects.map((p) => ({
            label: p.projectId,
            value: p.projectId,
            description: p.name && p.name !== p.projectId ? p.name : undefined,
            detail: p.billing === true ? theme.success("billing on") : p.billing === false ? theme.warning("no billing") : undefined,
        }));
        items.push({ label: theme.muted("Enter a project ID…"), value: "" });
        const pick = (await app.requests.showDialog(
            new SelectDialog<string>({
                title: "Which project should be billed?",
                header: [theme.muted("Free-trial and other Cloud credits apply to the project's billing account.")],
                items,
                initial: Math.max(0, items.findIndex((i) => i.value === current?.project)),
                searchable: projects.length > 8,
            }),
        )) as string | undefined;
        if (pick === undefined) return;
        project = pick || undefined;
    }
    if (!project) {
        const typed = await app.requests.showDialog(new InputDialog({ title: "Google Cloud project ID", placeholder: "my-project-123", validate: (v) => (validVertexProject(v.trim()) ? undefined : "Project IDs are lowercase letters, digits and hyphens, like my-project-123.") }));
        if (!typed) return;
        project = typed.trim();
    }
    const billing = projects.find((p) => p.projectId === project)?.billing;
    if (billing === false) {
        const ok = await confirm(app, `${project} has no billing account`, [theme.warning("Vertex AI won't answer until the project is linked to one (Cloud console → Billing)."), "", "Use this project anyway?"], "Use it anyway", "Cancel");
        if (!ok) return;
    }

    const loc = (await app.requests.showDialog(
        new SelectDialog<string>({
            title: "Where should requests go?",
            items: [
                { label: "global", value: "global", description: "recommended: Google picks where each request runs" },
                { label: "A specific region…", value: "", description: "for data-residency needs, e.g. us-central1 or europe-west4" },
            ],
            initial: current && current.location !== "global" ? 1 : 0,
            numbers: true,
        }),
    )) as string | undefined;
    if (loc === undefined) return;
    let location = loc;
    if (!location) {
        const typed = await app.requests.showDialog(new InputDialog({ title: "Region", placeholder: current?.location !== "global" ? current?.location : "us-central1", validate: (v) => (validVertexLocation(v.trim()) ? undefined : "A region looks like us-central1 or europe-west4.") }));
        if (!typed) return;
        location = typed.trim();
    }

    const cfg: VertexConfig = { project, location, account };
    const check = (label: string) => gcloudStep(app, [theme.permission(bold(label)), theme.muted(`Model catalog for ${project} (nothing is billed)`)], (s): Promise<VertexCheck> => checkVertex(cfg, s));
    let res = await check(`Checking Vertex AI in ${project}…`);
    if (!res) return;
    if (!res.ok && res.apiDisabled) {
        const on = await confirm(
            app,
            `Turn on the Vertex AI API in ${project}?`,
            [theme.muted("It's off in this project. Turning it on is free; only model usage is billed."), theme.muted(`Runs: gcloud services enable aiplatform.googleapis.com --project=${project}`)],
            "Turn it on",
            "Cancel",
        );
        if (!on) return;
        const done = await gcloudStep(app, [theme.permission(bold("Turning on the Vertex AI API…")), theme.muted("This can take a minute.")], (s) => enableVertexApi(account, project!, s).then(() => true));
        if (!done) return;
        // Google says it can take a few minutes to take effect.
        res = await gcloudStep(app, [theme.permission(bold("Waiting for the Vertex AI API to come on…")), theme.muted("Google says this can take a few minutes.")], async (s) => {
            for (let i = 0; ; i++) {
                const r = await checkVertex(cfg, s);
                if (r.ok || !r.apiDisabled || i >= 11 || s.aborted) return r;
                await Bun.sleep(5000);
            }
        });
        if (!res) return;
        if (!res.ok && res.apiDisabled) res = { ok: false, reason: "The API is turned on, but Google hasn't finished switching it on yet.", definitive: false };
    }
    if (!res.ok) {
        if (res.definitive) {
            app.notice(`${redact(res.reason).replace(/[.\s]*$/, ".")} Nothing was saved.`, "error");
            return;
        }
        const save = await confirm(app, "Couldn't check the setup", [theme.warning(redact(res.reason)), "", "Save it anyway?"], "Save anyway", "Cancel");
        if (!save) return;
    }
    try {
        saveVertexConfig(cfg);
    } catch (e) {
        app.notice(redact((e as Error).message), "error");
        return;
    }
    forgetClient("vertex");
    await app.keyChanged("vertex");
    app.print([
        "",
        `${theme.success("✔")} ${bold(def.name)} set up: project ${bold(project)} (${location}), as ${account}`,
        theme.muted(`  Usage is billed to ${project}. Tokens come from gcloud as needed; nothing secret is saved.`),
    ]);
    const listings = await withProgress(app, [theme.permission(bold(`Loading ${def.name} models…`))], () => app.refreshListings());
    const l = listings?.find((x) => x.provider.id === "vertex");
    if (l?.error) app.notice(`Couldn't list ${def.name} models: ${l.error}`, "warn");
    else if (l) app.notice(`${l.models.length} ${def.name} model${l.models.length === 1 ? " is" : "s are"} now in /model.`);
    const pick = defaultModelFrom(l ? [l] : []);
    if (!pick) return;
    if (!app.model) await app.setModel(modelRef(pick), { persist: true });
    else if (app.model.provider !== "vertex" && (await confirm(app, `Switch to ${pick.id} on Vertex AI?`, [theme.muted(`Now: ${app.model.name ?? app.model.id} (${app.model.provider})`)], "Switch", "Keep the current model"))) {
        await app.setModel(modelRef(pick), { persist: true });
    }
}

export async function addCustomProvider(app: App) {
    const nameIn = await app.requests.showDialog(new InputDialog({ title: "Custom provider: name", header: [theme.muted("Any OpenAI-compatible (or Anthropic-compatible) API: vLLM, LiteLLM, Azure, a company gateway…")], placeholder: "e.g. My Gateway" }));
    if (!nameIn?.trim()) return;
    const id = nameIn.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!id || BUILTIN_PROVIDERS_IDS().has(id)) {
        app.notice(`"${id}" is reserved or invalid; choose another name.`, "error");
        return;
    }
    const baseUrl = await app.requests.showDialog(
        new InputDialog({
            title: `${nameIn.trim()}: base URL`,
            header: [theme.muted("The API root, e.g. https://llm.example.com/v1 (the part before /chat/completions).")],
            placeholder: "https://…/v1",
            validate: (v) => {
                try {
                    const u = new URL(v.trim());
                    if (u.protocol === "https:") return undefined;
                    if (u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return undefined;
                    return "Use https:// (plain http is only allowed for localhost, so keys aren't sent unencrypted).";
                } catch {
                    return "Not a valid URL.";
                }
            },
        }),
    );
    if (!baseUrl) return;
    const kind = (await app.requests.showDialog(
        new SelectDialog<WireKind>({
            title: "Which API format does it speak?",
            items: [
                { label: "OpenAI Chat Completions", value: "openai", description: "most providers and gateways" },
                { label: "OpenAI Responses API", value: "responses", description: "/v1/responses" },
                { label: "Anthropic Messages API", value: "anthropic", description: "/v1/messages" },
            ],
            numbers: true,
        }),
    )) as WireKind | undefined;
    if (!kind) return;
    const key = await app.requests.showDialog(new InputDialog({ title: `${nameIn.trim()}: API key`, header: [theme.muted("Leave empty if the endpoint needs no key.")], secret: true, placeholder: "(optional, input is hidden)" }));
    if (key === undefined) return;
    const models = await app.requests.showDialog(new InputDialog({ title: "Model ids (optional)", header: [theme.muted("Comma-separated. Only needed if the endpoint has no /models listing.")], placeholder: "model-a, model-b" }));
    if (models === undefined) return;
    const pf = readProvidersFileForUpdate();
    pf.custom = (pf.custom ?? []).filter((c) => c.id !== id);
    pf.custom.push({
        id,
        name: nameIn.trim(),
        baseUrl: baseUrl.trim().replace(/\/+$/, ""),
        kind,
        requiresKey: Boolean(key.trim()),
        models: models
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    });
    writeProvidersFile(pf);
    if (key.trim()) await setKey(id, key.trim());
    forgetClient(id);
    await app.keyChanged(id);
    app.print(["", `${theme.success("✔")} Added provider ${bold(nameIn.trim())} (${id}) → ${baseUrl.trim()}`]);
    const listings = await withProgress(app, [theme.permission(bold("Loading models…"))], () => app.refreshListings());
    const l = listings?.find((x) => x.provider.id === id);
    if (l?.models.length) app.notice(`${l.models.length} models found. Pick one with /model.`);
    else app.notice(`No models listed${l?.error ? ` (${l.error})` : ""}. Use /model ${id}:<model-id>.`, "warn");
}

export function BUILTIN_PROVIDERS_IDS(): Set<string> {
    return new Set([...allProviders().filter((p) => !p.custom).map((p) => p.id), ...SEARCH_PROVIDERS.map((s) => s.id), "custom"]);
}

export async function logoutCommand(app: App, args: string) {
    const rows: { id: string; name: string; source?: string; envVar?: string; description?: string }[] = [];
    for (const p of [...allProviders(), ...SEARCH_PROVIDERS.map((s) => ({ id: s.id, name: s.name, auth: undefined }))]) {
        if (p.auth === "gcloud") {
            const cfg = readVertexConfig();
            if (cfg) rows.push({ id: p.id, name: p.name, source: "gcloud", description: `project ${cfg.project} as ${cfg.account} (gcloud stays signed in)` });
            continue;
        }
        if (p.auth === "cli") {
            if (readAgentConfig(p.id)) rows.push({ id: p.id, name: p.name, source: "cli", description: `turn it off here (${p.name} stays signed in)` });
            continue;
        }
        const k = await getKey(p.id);
        if (k) rows.push({ id: p.id, name: p.name, source: k.source, envVar: k.envVar });
    }
    if (!rows.length) {
        app.notice("No API keys are configured.");
        return;
    }
    let id = args.trim().toLowerCase() || undefined;
    if (!id) {
        id = (await app.requests.showDialog(
            new SelectDialog<string>({
                title: "Remove which key?",
                items: rows.map((r) => ({ label: r.name, value: r.id, description: r.description ?? (r.source === "env" ? `from $${r.envVar} (unset it in your shell)` : `stored in ${r.source}`), disabled: r.source === "env" })),
                numbers: true,
            }),
        )) as string | undefined;
        if (!id) return;
    }
    const row = rows.find((r) => r.id === id);
    if (!row) {
        app.notice(`No key stored for "${id}".`, "error");
        return;
    }
    if (row.source === "env") {
        app.notice(`The ${row.name} key comes from $${row.envVar}. Unset it in your shell (and any .env loaded by ${APP_TITLE}) to remove it.`, "warn");
        return;
    }
    if (row.source === "gcloud" || row.source === "cli") {
        try {
            if (row.source === "gcloud") removeVertexConfig();
            else await turnOffAgent(id);
        } catch (e) {
            app.notice(redact((e as Error).message), "error");
            return;
        }
    } else await removeKey(id);
    forgetClient(id);
    const signOut = agentCli(id)?.cli.signOut ?? "";
    app.print([
        "",
        row.source === "gcloud"
            ? `${theme.success("✔")} Removed the ${bold(row.name)} setup ${theme.muted("(gcloud itself stays signed in; gcloud auth revoke signs it out)")}`
            : row.source === "cli"
              ? `${theme.success("✔")} Turned off ${bold(row.name)} ${theme.muted(`(it stays signed in; ${signOut} signs it out)`)}`
              : `${theme.success("✔")} Removed the ${bold(row.name)} key`,
    ]);
    const reset = await forgetRemovedProvider(app.cwd, id).catch(() => []);
    if (reset.length) {
        app.reloadSettings();
        app.print([theme.muted(resetNote(reset))]);
    }
    const current = app.model?.provider === id ? app.model.id : undefined;
    await app.keyChanged(id);
    if (current && !app.model) app.notice(`The current model (${current}) used ${row.source === "gcloud" || row.source === "cli" ? "this setup" : "this key"}; pick another with /model.`, "warn");
    void app.refreshListings();
}

export async function providersCommand(app: App) {
    const lines = ["", heading("Providers")];
    for (const p of allProviders()) {
        const l = app.listings.find((x) => x.provider.id === p.id);
        const count = l ? ` · ${l.status === "error" ? theme.error("error") : `${l.models.length} models`}` : "";
        if (p.auth === "gcloud") {
            const cfg = readVertexConfig();
            const status = cfg ? theme.success(`✔ gcloud${count}`) : theme.subtle("not set up (/login vertex)");
            lines.push(`  ${padEnd(bold(p.name), 22)}${padEnd(theme.muted(p.id), 14)}${padEnd(status, 34)}${theme.subtle(cfg ? `${cfg.project} (${cfg.location}) as ${cfg.account}` : resolveBaseUrl(p))}`);
            continue;
        }
        if (p.auth === "cli") {
            const on = readAgentConfig(p.id);
            const bin = findCli(p.id, agentCli(p.id)!.cli);
            const status = on ? theme.success(`✔ on${count}`) : theme.subtle(`off (/login ${p.id})`);
            lines.push(`  ${padEnd(bold(p.name), 22)}${padEnd(theme.muted(p.id), 14)}${padEnd(status, 34)}${theme.subtle(bin ? `your CLI: ${bin}` : "not installed")}`);
            continue;
        }
        const k = p.requiresKey ? await getKey(p.id) : undefined;
        const status = !p.requiresKey ? (l?.status === "offline" || !l ? theme.muted("local · not running") : theme.success(`local · ${l.models.length} models`)) : k ? theme.success(`✔ ${k.source === "env" ? `$${k.envVar}` : k.source}${count}`) : theme.subtle("no key");
        lines.push(`  ${padEnd(bold(p.name), 22)}${padEnd(theme.muted(p.id), 14)}${padEnd(status, 34)}${theme.subtle(resolveBaseUrl(p))}`);
    }
    lines.push("", heading("Web search"));
    for (const s of SEARCH_PROVIDERS) {
        const k = await getKey(s.id);
        lines.push(`  ${padEnd(bold(s.name), 22)}${padEnd(theme.muted(s.id), 14)}${k ? theme.success(`✔ ${k.source === "env" ? `$${k.envVar}` : k.source}`) : theme.subtle("no key")}`);
    }
    lines.push(`  ${padEnd(bold("DuckDuckGo"), 22)}${padEnd(theme.muted("duckduckgo"), 14)}${theme.muted("no key needed (fallback)")}`);
    lines.push("", theme.muted(`Add a key: /login · add any OpenAI-compatible endpoint: /login custom · keys live in ${await storageDescription()}`));
    lines.push(theme.muted(`Use a Claude or ChatGPT subscription through your own installed CLI: /login claude-code · /login codex`));
    app.print(lines);
}
